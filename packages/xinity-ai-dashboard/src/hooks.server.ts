import "zod/compile";

import { redirect } from "@sveltejs/kit";
import { ORPCError } from "@orpc/server";
import { sequence, type Handle, type HandleServerError } from "@sveltejs/kit/hooks";
import { rootLogger } from "$lib/server/logging";
import { httpMetrics } from "$lib/server/metrics";
import { auth } from "$lib/server/auth-server";
import { svelteKitHandler } from "better-auth/svelte-kit";
import { building } from "$app/env";
import { startDeploymentSyncService } from "$lib/server/lib/deployments/orchestration";
import { startNotificationScheduler } from "$lib/server/notifications/scheduler";
import { config, configStore } from "$lib/server/config";
import { checkMigrationState, exitWhenMigrationsSettle, isMigrationOk } from "$lib/server/lib/instance/migration-check";
import { DYNAMIC_CONFIG_CHANNEL, defaultDisplaySettings, logMigrationFailureFatal, readDynamicConfig } from "common-db";
import { createDbConfigFeed, createSecretUnsealer } from "common-env";
import { getDB, subscribe } from "$lib/server/db";
import { loadDeploymentId } from "$lib/server/lib/instance/deployment-id";
import { createClientAddressResolver, stampClientAddress } from "$lib/server/lib/auth/client-address";
import { flushAuditEvents } from "$lib/server/audit/audit-forwarder";
import { onShutdown, installShutdownHandlers } from "$lib/server/shutdown";
import { startHealthProbe } from "$lib/server/lib/instance/health";
import { resealUnderCurrentKey } from "$lib/server/lib/instance/secret-rotation";

const log = rootLogger.child({ name: "hooks" });
const resolveClientAddress = createClientAddressResolver(config.proxy);

const migrationState = await checkMigrationState();

if (migrationState.status === "unreachable") {
  logMigrationFailureFatal(migrationState, log, "dashboard");
  process.exit(1);
}

if (!isMigrationOk()) {
  exitWhenMigrationsSettle();
}

/**
 * Warm the deployment instance ID cache so the license module can verify
 * the optional instanceId claim synchronously. Only when migrations are ok -
 * the table won't exist otherwise.
 */
if (isMigrationOk()) {
  try {
    await loadDeploymentId();
  } catch (err) {
    log.error({ err }, "Failed to load deployment instance ID; instance binding will be skipped");
  }
}

if (isMigrationOk() && !building) {
  void resealUnderCurrentKey();
}

const MIGRATION_ERROR_ALLOWED_PATH_PREFIXES = [
  "/migration-error",
  "/api/",
  "/rpc/",
  "/metrics",
  "/health",
  "/log",
  "/_app/",
];

/**
 * Redirects all page requests to /migration-error/ when migrations are outdated.
 * API, RPC, metrics, health, and static asset paths are allowed through.
 */
const migrationGuard: Handle = ({ event, resolve }) => {
  if (!isMigrationOk()) {
    const path = event.url.pathname;
    const allowed = MIGRATION_ERROR_ALLOWED_PATH_PREFIXES.some((prefix) =>
      path.startsWith(prefix),
    );

    if (!allowed) {
      redirect(302, "/migration-error/");
    }
  }
  return resolve(event);
};

/**
 * Populates shared locals for downstream server code.
 */
const fillLocals: Handle = ({ event, resolve }) => {
  event.locals.request = event.request;
  let socketAddress: string | undefined;
  try {
    socketAddress = event.getClientAddress();
  } catch {
    // getClientAddress throws when the address is unavailable
  }
  const clientAddress = resolveClientAddress(event.request, socketAddress);
  event.locals.clientAddress = clientAddress;
  stampClientAddress(event.request, clientAddress);
  const incoming = event.request.headers.get("x-trace-id");
  const sanitized = incoming?.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 300);
  const traceId = sanitized || `trc_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  event.locals.traceId = traceId;
  return resolve(event);
};
/**
 * Delegates auth session handling to Better Auth's SvelteKit integration.
 */
const handleAuth: Handle = ({ event, resolve }) => {
  return svelteKitHandler({ event, resolve, auth, building });
};

/** `route.id`, not `url.pathname`: an unbounded label mints a series per stray URL. */
const recordRequestMetric: Handle = ({ event, resolve }) => {
  const labels = { method: event.request.method, route: event.route.id ?? "<unmatched>" };
  return httpMetrics.track(labels, () => resolve(event), (res) => res.status);
};

const applyTheme: Handle = ({ event, resolve }) => {
  return resolve(event, {
    transformPageChunk: ({ html }) => html.replace("%xinity.theme%", event.locals.theme ?? defaultDisplaySettings.theme),
  });
};

/**
 * Combined handler chain.
 */
export const handle: Handle = sequence(migrationGuard, fillLocals, handleAuth, recordRequestMetric, applyTheme);

/**
 * Catch unexpected errors so they don't crash the process.
 */
export const handleError: HandleServerError = ({ kind, error, event }) => {
  if (kind === "app" || kind === "validation") {
    return;
  }
  const traceId = event.locals.traceId;
  const isPermissionDenied = error instanceof ORPCError && error.code === "FORBIDDEN";
  if (isPermissionDenied) {
    return { status: 403, message: error.message, traceId };
  }
  const status = kind === "framework" ? error.status : 500;
  log.error({ err: error, path: event?.url?.pathname, status, traceId }, "Unhandled server error");
  return { message: kind === "framework" ? error.message : "Internal error", traceId };
};

/**
 * Start the deployment sync service when the server boots.
 * Gated by COMPUTE_MANAGEMENT_ENABLED; skip when running without local inference nodes.
 */
if (isMigrationOk() && config.compute.managementEnabled) {
  void startDeploymentSyncService();
}

// Every delegated setting already holds its configured fallback, so a failed subscription
// costs dashboard control of them, not a working dashboard.
if (isMigrationOk()) {
  configStore
    .start(createDbConfigFeed({
      channel: DYNAMIC_CONFIG_CHANNEL,
      read: () => readDynamicConfig(getDB()),
      subscribe,
      log: rootLogger,
    }), {
      unseal: createSecretUnsealer(
        { current: config.secretKey, previous: config.previousSecretKey },
        rootLogger,
      ),
    })
    .catch((err: unknown) => log.error({ err }, "Dynamic configuration unavailable, keeping the values this process booted with"));
}

/**
 * Start the notification scheduler (deployment status, node health, capacity, weekly reports).
 */
let stopNotifications: (() => void) | null = null;
configStore.watch(
  (value) => value.notificationsEnabled(),
  (enabled) => {
    stopNotifications?.();
    stopNotifications = enabled && isMigrationOk() ? startNotificationScheduler() : null;
  },
);

/**
 * Every shutdown action belongs here. Registering a signal listener elsewhere would
 * suppress the default termination and leave the process running after a stop.
 */
onShutdown("notifications", () => stopNotifications?.());
if (!building) {
  onShutdown("health-probe", startHealthProbe());
}
onShutdown("dynamic-config", () => configStore.stop());
onShutdown("audit-forwarder", flushAuditEvents);
installShutdownHandlers();

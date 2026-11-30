import postgres from "postgres";
import { expectedMigrationCount } from "common-db";
import { z } from "zod";
import { groupMemberHealthSchema, interconnectPortSchema, meshHealthSchema, MESH_TRAFFIC_WARNING, parseMetricsAuth, reachableLocalHost, tetherConnectionSchema, type DeprecationReport, type GroupMemberHealth, type InterconnectPort, type MeshHealth, type TetherConnection } from "common-env";
import { type Component, DAEMON_DEFAULT_PORT, DASHBOARD_DEFAULT_PORT, GATEWAY_DEFAULT_PORT, INFOSERVER_DEFAULT_PORT, TETHER_DEFAULT_PORT } from "../core/component-meta.ts";
import type { Host } from "../core/host.ts";
import { serviceManagerOf, serviceStatusOn } from "../up/service-manager.ts";
import { defaultPortForProtocol } from "../remote/remote-host.ts";

export type CheckStatus = "pass" | "warn" | "fail" | "skip";

export type CheckResult = {
  label: string;
  status: CheckStatus;
  message: string;
  detail?: string;
}

export async function probeMigrationState(sql: postgres.Sql): Promise<CheckResult> {
  const expected = expectedMigrationCount;
  try {
    const rows = await sql`SELECT count(*)::int AS count FROM "drizzle"."__drizzle_migrations"`;
    const applied = rows[0]?.count ?? 0;

    if (applied === expected) {
      return { label: "DB Migrations", status: "pass", message: `All ${expected} migrations applied` };
    }
    if (applied < expected) {
      return {
        label: "DB Migrations", status: "fail",
        message: `${applied} of ${expected} applied, ${expected - applied} pending`,
        detail: `Run "xinity up db" to apply pending migrations`,
      };
    }
    return {
      label: "DB Migrations", status: "warn",
      message: `${applied} applied but only ${expected} expected, CLI may be outdated`,
    };
  } catch (err) {
    const msg = String(err);
    if (msg.includes("does not exist")) {
      return {
        label: "DB Migrations", status: "fail",
        message: "Migrations table not found, database not initialized",
        detail: `Run "xinity up db" to initialize the database`,
      };
    }
    return { label: "DB Migrations", status: "fail", message: "Could not check migration state", detail: msg };
  }
}

export async function checkPostgresAndMigrations(url: string, host: Host): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const tunnel = await host.openTunnel(url);
  if (!tunnel.ok) {
    results.push({ label: "PostgreSQL", status: "fail", message: "Could not open tunnel", detail: tunnel.error });
    return results;
  }
  let sql: postgres.Sql | undefined;
  try {
    sql = postgres(tunnel.localUrl, { max: 1, connect_timeout: 5 });
    await sql`SELECT 1`;
    results.push({ label: "PostgreSQL", status: "pass", message: "Connection successful" });
    results.push(await probeMigrationState(sql));
  } catch (err) {
    results.push({ label: "PostgreSQL", status: "fail", message: "Connection failed", detail: String(err) });
  } finally {
    if (sql) await sql.end().catch(() => {});
    await tunnel.close();
  }
  return results;
}

export async function checkRedis(url: string, host: Host): Promise<CheckResult> {
  const tunnel = await host.openTunnel(url);
  if (!tunnel.ok) {
    return { label: "Redis", status: "fail", message: "Could not open tunnel", detail: tunnel.error };
  }
  let client: import("bun").RedisClient | undefined;
  try {
    client = new Bun.RedisClient(tunnel.localUrl);
    await client.ping();
    return { label: "Redis", status: "pass", message: "PING/PONG successful" };
  } catch (err) {
    return {
      label: "Redis",
      status: "fail",
      message: "Connection failed",
      detail: String(err),
    };
  } finally {
    client?.close();
    await tunnel.close();
  }
}

export async function checkServiceHealth(
  host: Host,
  label: string,
  url: string,
  curlArgs: readonly string[] = [],
): Promise<CheckResult> {
  const res = await curlStatus(host, url, curlArgs);
  return statusCodeCheck(label, res.statusCode, res.rawOutput);
}

const PREDATES_HEALTH = `The service predates /health. Please update it.`;

export async function checkHealthEndpoint(
  host: Host,
  label: string,
  baseUrl: string,
  curlArgs: readonly string[] = [],
): Promise<CheckResult> {
  const res = await curlStatus(host, `${baseUrl}/health`, curlArgs);
  return statusCodeCheck(label, res.statusCode, res.rawOutput, PREDATES_HEALTH);
}

type CurlResponse = {
  statusCode: number;
  body: string;
  rawOutput: string;
  exitCode: number;
};

const CURL_STATUS_MARKER = "\n__STATUS__";

async function curlStatus(
  host: Host,
  url: string,
  curlArgs: readonly string[],
  options: { includeBody?: boolean } = {},
): Promise<CurlResponse> {
  const outputArgs = options.includeBody
    ? ["-w", "\n__STATUS__%{http_code}"]
    : ["-o", "/dev/null", "-w", "\n__STATUS__%{http_code}"];
  const result = await host.run([
    "curl", "-s", ...outputArgs,
    "--connect-timeout", "5", "--max-time", "5",
    ...curlArgs,
    url,
  ]);
  const markerIdx = result.output.lastIndexOf(CURL_STATUS_MARKER);
  if (markerIdx !== -1) {
    const body = options.includeBody ? result.output.slice(0, markerIdx) : "";
    const afterMarker = result.output.slice(markerIdx + CURL_STATUS_MARKER.length);
    const statusText = afterMarker.split(/\r?\n/, 1)[0]!.trim();
    return {
      statusCode: parseInt(afterMarker, 10),
      body,
      rawOutput: statusText,
      exitCode: result.exitCode,
    };
  }
  if (result.output.startsWith("__STATUS__")) {
    const afterMarker = result.output.slice("__STATUS__".length);
    const statusText = afterMarker.split(/\r?\n/, 1)[0]!.trim();
    return {
      statusCode: parseInt(afterMarker, 10),
      body: "",
      rawOutput: statusText,
      exitCode: result.exitCode,
    };
  }
  return {
    statusCode: parseInt(result.output.trim(), 10),
    body: "",
    rawOutput: result.output,
    exitCode: result.exitCode,
  };
}

function statusCodeCheck(
  label: string,
  statusCode: number,
  curlOutput: string,
  notFoundDetail?: string,
  unreachableDetail?: string,
): CheckResult {
  if (isNaN(statusCode) || statusCode === 0) {
    return {
      label,
      status: "fail",
      message: "Unreachable",
      detail: unreachableDetail || curlOutput || "curl failed",
    };
  }
  if (statusCode >= 200 && statusCode < 300) {
    return { label, status: "pass", message: `Reachable (${statusCode})` };
  }
  const failed: CheckResult = { label, status: "fail", message: `Returned ${statusCode}` };
  return statusCode === 404 && notFoundDetail ? { ...failed, detail: notFoundDetail } : failed;
}

export type DaemonCoupling = { interconnect: InterconnectPort[]; groupMembers: GroupMemberHealth[] };

export const NO_COUPLING: DaemonCoupling = { interconnect: [], groupMembers: [] };

const LISTEN_PORTS: Record<Component, { key: string; fallback: string }> = {
  gateway: { key: "PORT", fallback: GATEWAY_DEFAULT_PORT },
  dashboard: { key: "HTTP_PORT", fallback: DASHBOARD_DEFAULT_PORT },
  daemon: { key: "PORT", fallback: DAEMON_DEFAULT_PORT },
  infoserver: { key: "PORT", fallback: INFOSERVER_DEFAULT_PORT },
  tether: { key: "PORT", fallback: TETHER_DEFAULT_PORT },
};

/** Where the service answers on its own host, or null when it listens on a unix socket, which no tunnel reaches. */
export function serviceBaseUrl(component: Component, values: Record<string, string>): string | null {
  if (values.UNIX_SOCKET) {
    return null;
  }
  const scheme = values.XINITY_TLS_CERT || values.XINITY_TLS_CERT_FILE ? "https" : "http";
  const { key, fallback } = LISTEN_PORTS[component];
  return `${scheme}://${reachableLocalHost(values.HOST)}:${values[key] || fallback}`;
}

export type HealthDetail =
  | { kind: "unreachable"; check: CheckResult }
  | { kind: "answered"; status: number; body: Record<string, unknown> | undefined };

// Fetched through a tunnel rather than curl on the host, so the credential never reaches a command line.
export async function fetchHealthDetail(host: Host, baseUrl: string, metricsAuth: string | undefined): Promise<HealthDetail> {
  const tunnel = await host.openTunnel(baseUrl);
  if (!tunnel.ok) {
    return { kind: "unreachable", check: { label: "Health endpoint", status: "fail", message: "Could not open tunnel", detail: tunnel.error } };
  }
  const [credential] = parseMetricsAuth(metricsAuth);
  try {
    const response = await fetch(new URL("/health", tunnel.localUrl), {
      headers: credential ? { authorization: `Basic ${btoa(`${credential.user}:${credential.pass}`)}` } : {},
      // The service serves its own certificate, so there is nothing to verify it against.
      tls: baseUrl.startsWith("https:") ? { rejectUnauthorized: false } : undefined,
      signal: AbortSignal.timeout(5_000),
    });
    return { kind: "answered", status: response.status, body: parseJson(await response.text()) };
  } catch (err) {
    return { kind: "unreachable", check: { label: "Health endpoint", status: "fail", message: "Unreachable", detail: String(err) } };
  } finally {
    await tunnel.close();
  }
}

const deprecationReportSchema = z.object({ id: z.string(), removedIn: z.string(), message: z.string() });

export type DeprecationRead =
  | { kind: "reported"; reports: DeprecationReport[] }
  | { kind: "unchecked"; reason: string };

export async function readServiceDeprecations(host: Host, component: Component, values: Record<string, string>): Promise<DeprecationRead> {
  const baseUrl = serviceBaseUrl(component, values);
  if (!baseUrl) {
    return { kind: "unchecked", reason: "it listens on a unix socket" };
  }
  if (!values.METRICS_AUTH) {
    return { kind: "unchecked", reason: "it has no METRICS_AUTH to read its details with" };
  }
  const detail = await fetchHealthDetail(host, baseUrl, values.METRICS_AUTH);
  if (detail.kind === "unreachable") {
    return { kind: "unchecked", reason: detail.check.detail ?? detail.check.message };
  }
  const reports = deprecationReportSchema.array().safeParse(detail.body?.deprecations).data;
  return reports ? { kind: "reported", reports } : { kind: "unchecked", reason: "it predates deprecation reports" };
}

// Without a credential, or from a daemon that predates a field, there is no check or coupling for it.
export async function probeDaemonHealth(
  host: Host,
  baseUrl: string,
  metricsAuth: string | undefined,
): Promise<{ checks: CheckResult[]; coupling: DaemonCoupling }> {
  const detail = await fetchHealthDetail(host, baseUrl, metricsAuth);
  if (detail.kind === "unreachable") {
    return { checks: [detail.check], coupling: NO_COUPLING };
  }
  const health = statusCodeCheck("Health endpoint", detail.status, "", PREDATES_HEALTH);
  if (health.status !== "pass") {
    return { checks: [health], coupling: NO_COUPLING };
  }
  const body = detail.body;
  const tether = tetherConnectionSchema.safeParse(body?.tether).data;
  const mesh = meshHealthSchema.safeParse(body?.mesh).data;
  const checks = [health];
  if(tether)
    checks.push(tetherConnectionCheck(tether));
  if(mesh)
    checks.push(meshCheck(mesh));
  return {
    checks,
    coupling: {
      interconnect: interconnectPortSchema.array().safeParse(body?.interconnect).data ?? [],
      groupMembers: groupMemberHealthSchema.array().safeParse(body?.groupMembers).data ?? [],
    },
  };
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const TETHER_CONNECTION_CHECKS: Record<TetherConnection["state"], { status: CheckStatus; message: string; detail?: string }> = {
  connected: { status: "pass", message: "Connected" },
  connecting: { status: "warn", message: "Connecting" },
  refused: { status: "fail", message: "Refused", detail: "The daemon logs carry the tether's full refusal." },
  unreachable: { status: "fail", message: "Unreachable", detail: "The daemon logs carry the connection error." },
};

function tetherConnectionCheck(connection: TetherConnection): CheckResult {
  const { status, message, detail } = TETHER_CONNECTION_CHECKS[connection.state];
  const reason = connection.reason ? ` (${connection.reason})` : "";
  return { label: "Tether connection", status, message: `${message}${reason} since ${connection.since}`, detail };
}

function meshCheck({ network, address }: MeshHealth): CheckResult {
  if (!address) {
    return {
      label: "Mesh network", status: "fail",
      message: `No IPv4 address on ${network}`,
      detail: "The node takes no part in the mesh until it has one. Check that the network is up on this host.",
    };
  }
  return { label: "Mesh network", status: "warn", message: `${address} on ${network}`, detail: MESH_TRAFFIC_WARNING };
}

export function isLocalUrl(url: string, expectedPort: string): boolean {
  try {
    const parsed = new URL(url);
    const localHosts = ["localhost", "127.0.0.1", "::1"];
    const urlPort =
      parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return localHosts.includes(parsed.hostname) && urlPort === expectedPort;
  } catch {
    return false;
  }
}

export async function checkSmtp(url: string, host: Host): Promise<CheckResult> {
  const tunnel = await host.openTunnel(url);
  if (!tunnel.ok) {
    return { label: "SMTP", status: "warn", message: "Could not open tunnel", detail: tunnel.error };
  }
  try {
    const parsed = new URL(tunnel.localUrl);
    const implicitTls = parsed.protocol === "smtps:";
    return await new Promise<CheckResult>((resolve) => {
      let settled = false;
      const done = (result: Omit<CheckResult, "label">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ label: "SMTP", ...result });
      };
      const timer = setTimeout(() => done({ status: "warn", message: "Connection timed out" }), 5000);
      const fail = (error: unknown) => done({ status: "warn", message: "Connection failed", detail: String(error) });

      Bun.connect({
        hostname: parsed.hostname,
        port: parseInt(parsed.port || defaultPortForProtocol(parsed.protocol) || "587", 10),
        tls: implicitTls ? { serverName: new URL(url).hostname } : false,
        socket: {
          data(socket, data) {
            const response = new TextDecoder().decode(data);
            socket.end();
            done(response.startsWith("220")
              ? { status: "pass", message: "SMTP server reachable" }
              : { status: "warn", message: "Unexpected SMTP response", detail: response.trim() });
          },
          error(socket, error) {
            socket.end();
            fail(error);
          },
          connectError(_socket, error) {
            fail(error);
          },
          // A failed TLS handshake does not always reach error().
          handshake(socket, success, authorizationError) {
            if (!success) {
              socket.end();
              fail(authorizationError ?? "TLS handshake failed");
            }
          },
        },
      }).catch(fail);
    });
  } catch (err) {
    return {
      label: "SMTP",
      status: "warn",
      message: "Invalid SMTP URL",
      detail: String(err),
    };
  } finally {
    await tunnel.close();
  }
}

export async function probeInfoserverVersion(host: Host, baseUrl: string, label: string): Promise<CheckResult> {
  const result = await host.run([
    "curl", "-sf", "--connect-timeout", "5", "--max-time", "5", `${baseUrl}/version.json`,
  ]);
  if (!result.ok) {
    return { label, status: "warn", message: "Could not fetch version" };
  }
  try {
    const data = JSON.parse(result.output) as { version?: string };
    return { label, status: "pass", message: data.version ?? "unknown" };
  } catch {
    return { label, status: "warn", message: "Could not parse version response" };
  }
}

const GATEWAY_OPENAPI_TITLE = "Xinity AI Gateway";
const TLS_CERT_HINT = "TLS certificate verification failed; ensure the gateway uses a trusted certificate";

export async function checkGatewayUrl(
  host: Host,
  baseUrl: string,
  label = "Gateway",
): Promise<CheckResult> {
  const url = baseUrl.replace(/\/+$/, "");
  const res = await curlStatus(host, `${url}/openapi.json`, [], { includeBody: true });
  const certFailed = res.exitCode === 60;
  const check = statusCodeCheck(
    label,
    res.statusCode,
    res.rawOutput,
    `Endpoint /openapi.json not found at ${url}; check that the URL points to a Xinity gateway`,
    certFailed ? TLS_CERT_HINT : undefined,
  );
  if (check.status !== "pass") {
    return check;
  }

  const spec = parseJson(res.body);
  const info = spec?.info && typeof spec.info === "object" ? spec.info as Record<string, unknown> : undefined;
  if (info?.title !== GATEWAY_OPENAPI_TITLE) {
    return {
      label,
      status: "fail",
      message: "Not a Xinity gateway",
      detail: `Expected "${GATEWAY_OPENAPI_TITLE}" OpenAPI spec from ${url}/openapi.json`,
    };
  }

  const version = typeof info.version === "string" && info.version ? `v${info.version}` : String(res.statusCode);
  return { label, status: "pass", message: `Reachable (${version})` };
}

export async function checkInfoserverUrl(
  url: string,
  host: Host,
  labelSuffix?: string,
): Promise<CheckResult[]> {
  const suffix = labelSuffix ? ` (${labelSuffix})` : "";
  return [
    await checkHealthEndpoint(host, `Health${suffix}`, url),
    await probeInfoserverVersion(host, url, `Version${suffix}`),
    await checkServiceHealth(host, `Model catalog${suffix}`, `${url}/models/v2.json`),
  ];
}

export async function fileExistsCheck(
  host: Host,
  label: string,
  path: string,
  presentMessage: string = path,
  missingMessage: string = `Not found at ${path}`,
): Promise<CheckResult> {
  return (await host.fileExists(path))
    ? { label, status: "pass", message: presentMessage }
    : { label, status: "fail", message: missingMessage };
}

export async function serviceActiveCheck(host: Host, component: Component, hasServiceManager: boolean): Promise<CheckResult> {
  if (!hasServiceManager) {
    return { label: "Service", status: "skip", message: `${serviceManagerOf(host).name} not available` };
  }
  const { active, state } = await serviceStatusOn(host, component);
  return { label: "Service", status: active ? "pass" : "fail", message: state };
}

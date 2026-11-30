import type { Server } from "bun";
import { createHealthHandler, parseMetricsAuth, withoutConnectionTimeout } from "common-env";

import { config } from "../../config";
import { rootLogger } from "../../logger";
import { createProxySocketHandler, handleProxyRequest, handleProxyUpgrade, type ProxySocketData } from "./proxy";
import { handleDaemonMetrics, httpMetrics } from "./metrics";
import { tetherConnection } from "../tether-client";
import { lastInterconnectCheck } from "../statekeeper";
import { groupMembersHealth } from "../model-installation/vllm";
import { meshHealth } from "../mesh-network";

// No readiness checks intentionally: a broken tether must not make a serving node look down.
const handleHealth = createHealthHandler({
  readiness: {},
  details: () => ({ tether: tetherConnection(), interconnect: lastInterconnectCheck(), groupMembers: groupMembersHealth(), mesh: meshHealth() }),
  credentials: parseMetricsAuth(config.metrics.auth),
});

export function startServer() {
  const tls = config.tls && { cert: config.tls.cert, key: config.tls.key };
  const serveOptions = {
    tls,
    idleTimeout: config.server.idleTimeout,
    routes: {
      "/health": httpMetrics.route("/health", handleHealth),
    },
    websocket: createProxySocketHandler(),
    async fetch(req: Request, server: Server<ProxySocketData>) {
      // Without a Host header Bun leaves req.url relative.
      const url = URL.parse(req.url);
      if (!url) {
        return new Response("Bad Request", { status: 400 });
      }
      if (url.pathname === "/metrics") {
        return handleDaemonMetrics(req);
      }
      if (url.pathname.startsWith("/proxy/") && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return handleProxyUpgrade(req, url, server);
      }
      // The proxy path carries a model name, so it is labelled by pattern.
      if (url.pathname.startsWith("/proxy/")) {
        return withoutConnectionTimeout(httpMetrics.route("/proxy/*", (r) => handleProxyRequest(r, url)))(req, server);
      }

      return httpMetrics.route("<unmatched>", () => new Response("Not found", { status: 404 }))(req);
    },
  } as const;

  const proto = tls ? "https" : "http";
  const serveTarget = config.server.unixSocket
    ? { unix: config.server.unixSocket, idleTimeout: undefined }
    : { port: config.server.port, hostname: config.server.host };
  Bun.serve({ ...serveOptions, ...serveTarget });
  rootLogger.info({ ...serveTarget, tls: !!tls }, `Daemon server started (${proto})`);
}

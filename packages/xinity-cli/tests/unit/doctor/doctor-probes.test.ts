import { describe, expect, test } from "bun:test";
import { checkGatewayUrl, checkHealthEndpoint, checkSmtp, probeDaemonHealth, readServiceDeprecations } from "../../../src/lib/doctor/doctor-probes.ts";
import type { RunResult } from "../../../src/lib/core/host.ts";
import { FakeHost } from "../../helpers/fake-host.ts";

const SINCE = "2026-10-05T10:00:00.000Z";
const METRICS_AUTH = "ops:secret,reader:other";

type Seen = { path: string; authorization: string | null };

async function withDaemon(
  body: unknown,
  run: (baseUrl: string, seen: Seen[]) => Promise<void>,
  status = 200,
): Promise<void> {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen.push({ path: new URL(req.url).pathname, authorization: req.headers.get("authorization") });
      return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}`, seen);
  } finally {
    server.stop(true);
  }
}

describe("probeDaemonHealth", () => {
  test("passes a daemon connected to its tether", async () => {
    await withDaemon({ ok: true, tether: { state: "connected", since: SINCE } }, async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);

      expect(checks.map((c) => [c.label, c.status])).toEqual([
        ["Health endpoint", "pass"],
        ["Tether connection", "pass"],
      ]);
    });
  });

  test("asks /health with the first METRICS_AUTH pair", async () => {
    await withDaemon({ ok: true }, async (baseUrl, seen) => {
      await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);

      expect(seen).toEqual([{ path: "/health", authorization: `Basic ${btoa("ops:secret")}` }]);
    });
  });

  test("sends no credential when none is configured", async () => {
    await withDaemon({ ok: true }, async (baseUrl, seen) => {
      await probeDaemonHealth(new FakeHost(), baseUrl, undefined);

      expect(seen[0]?.authorization).toBeNull();
    });
  });

  test("fails a daemon the tether refuses and names the category", async () => {
    await withDaemon({ ok: true, tether: { state: "refused", reason: "identity_mismatch", since: SINCE } }, async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);

      expect(checks[1]).toMatchObject({ status: "fail", message: `Refused (identity_mismatch) since ${SINCE}` });
      expect(checks[1]!.detail).toContain("daemon logs");
    });
  });

  test("checks only the status code when the answer carries no details", async () => {
    await withDaemon({ ok: true }, async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, undefined);

      expect(checks).toEqual([{ label: "Health endpoint", status: "pass", message: "Reachable (200)" }]);
    });
  });

  test("reports no tether state for a failing health endpoint", async () => {
    await withDaemon("Internal Server Error", async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);

      expect(checks).toEqual([{ label: "Health endpoint", status: "fail", message: "Returned 500" }]);
    }, 500);
  });

  test("tells a daemon that predates /health apart from a broken one", async () => {
    await withDaemon("Not found", async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);

      expect(checks[0]).toMatchObject({ status: "fail", message: "Returned 404" });
      expect(checks[0]!.detail).toContain("predates /health");
    }, 404);
  });

  test("reads the coupling from the same answer, and none from a daemon without it", async () => {
    const groupMember = {
      specifier: "qwen3.8-27b", stage: "running" as const, stageGeneration: 1,
      group: { id: "00000000-0000-4000-8000-000000000001", rank: 1, size: 2, parallelism: "tensor" as const, rendezvousPort: 29500, generation: 1, addresses: [{ subnet: "192.168.100.0/24", address: "192.168.100.253" }], masterAddress: "192.168.100.254", masterHost: { machineName: "spark-0", address: null } },
    };
    await withDaemon({ ok: true, interconnect: [], groupMembers: [groupMember] }, async (baseUrl) => {
      const { coupling } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);
      expect(coupling.groupMembers).toEqual([groupMember]);
    });
    await withDaemon({ ok: true }, async (baseUrl) => {
      expect((await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH)).coupling).toEqual({ interconnect: [], groupMembers: [] });
    });
  });

  test("warns about a mesh member's open traffic, and fails one without an address on its network", async () => {
    await withDaemon({ ok: true, mesh: { network: "tailscale0", address: "100.64.0.7" } }, async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);
      expect(checks[1]).toMatchObject({ label: "Mesh network", status: "warn", message: "100.64.0.7 on tailscale0" });
    });
    await withDaemon({ ok: true, mesh: { network: "100.64.0.0/10", address: null } }, async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);
      expect(checks[1]).toMatchObject({ label: "Mesh network", status: "fail" });
    });
    await withDaemon({ ok: true }, async (baseUrl) => {
      const { checks } = await probeDaemonHealth(new FakeHost(), baseUrl, METRICS_AUTH);
      expect(checks.map((c) => c.label)).toEqual(["Health endpoint"]);
    });
  });

  test("reports an unreachable daemon", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = closed.port;
    await closed.stop(true);
    const { checks } = await probeDaemonHealth(new FakeHost(), `http://127.0.0.1:${port}`, METRICS_AUTH);

    expect(checks[0]).toMatchObject({ status: "fail", message: "Unreachable" });
  });
});

describe("checkHealthEndpoint", () => {
  test("adds the update hint to a 404 only", async () => {
    const answering = (code: string) => new FakeHost({ run: () => ({ ok: true, output: code }) });

    expect((await checkHealthEndpoint(answering("404"), "Health endpoint", "http://localhost:4121")).detail).toContain("predates /health");
    expect((await checkHealthEndpoint(answering("503"), "Health endpoint", "http://localhost:4121")).detail).toBeUndefined();
  });
});


describe("checkSmtp", () => {
  async function withPlaintextGreeter(run: (port: number) => Promise<void>): Promise<void> {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          socket.write("220 mail.example ESMTP\r\n");
        },
        data() {},
      },
    });
    try {
      await run(server.port);
    } finally {
      server.stop(true);
    }
  }

  test("reads the greeting of an smtp:// server in plaintext", async () => {
    await withPlaintextGreeter(async (port) => {
      const check = await checkSmtp(`smtp://127.0.0.1:${port}`, new FakeHost());

      expect(check).toMatchObject({ status: "pass", message: "SMTP server reachable" });
    });
  });

  test("speaks TLS first to an smtps:// server", async () => {
    await withPlaintextGreeter(async (port) => {
      const check = await checkSmtp(`smtps://127.0.0.1:${port}`, new FakeHost());

      expect(check.status).toBe("warn");
    });
  });
});

describe("readServiceDeprecations", () => {
  const read = (baseUrl: string) => {
    const { hostname, port } = new URL(baseUrl);
    return readServiceDeprecations(new FakeHost(), "gateway", { HOST: hostname, PORT: port, METRICS_AUTH });
  };

  test("tells a service with nothing deprecated apart from one that does not report", async () => {
    await withDaemon({ ok: true, deprecations: [] }, async (baseUrl) => {
      expect(await read(baseUrl)).toEqual({ kind: "reported", reports: [] });
    });
    await withDaemon({ ok: true }, async (baseUrl) => {
      expect(await read(baseUrl)).toEqual({ kind: "unchecked", reason: "it predates deprecation reports" });
    });
  });
});


describe("checkGatewayUrl", () => {
  class CurlFakeHost extends FakeHost {
    override async run(args: string[]): Promise<RunResult> {
      this.calls.push(args.join(" "));
      if (args[0] !== "curl") return { ok: false, output: "", exitCode: 1 };
      const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
      const [stdout, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      return { ok: exitCode === 0, output: stdout, exitCode };
    }
  }

  function realCurlHost() {
    return new CurlFakeHost();
  }

  test("passes when /openapi.json serves the Xinity AI Gateway spec", async () => {
    const seenPaths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenPaths.push(new URL(req.url).pathname);
        if (new URL(req.url).pathname === "/openapi.json") {
          return Response.json({ openapi: "3.1.0", info: { title: "Xinity AI Gateway", version: "0.27.2" } });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    try {
      const host = realCurlHost();
      const result = await checkGatewayUrl(host, `http://127.0.0.1:${server.port}/`);

      expect(seenPaths).toEqual(["/openapi.json"]);
      expect(result).toEqual({ label: "Gateway", status: "pass", message: "Reachable (v0.27.2)" });
      expect(host.calls[0]).not.toContain(" -k ");
    } finally {
      server.stop(true);
    }
  });

  test("does not pass -k to curl for https URLs and hints at certificate failure", async () => {
    const host = new FakeHost({
      run: () => ({
        ok: false,
        exitCode: 60,
        output: "\n__STATUS__000",
      }),
    });

    const result = await checkGatewayUrl(host, "https://gateway.internal:4010");

    expect(result.status).toBe("fail");
    expect(result.message).toBe("Unreachable");
    expect(result.detail).toContain("certificate");
    expect(host.calls[0]).not.toContain(" -k ");
    expect(host.calls[0]).toContain("https://gateway.internal:4010/openapi.json");
  });

  test("ignores trailing stderr after the __STATUS__ marker when parsing status and body", async () => {
    const body = JSON.stringify({ openapi: "3.1.0", info: { title: "Xinity AI Gateway", version: "0.27.2" } });
    const gatewayHost = new FakeHost({
      run: () => ({
        ok: true,
        exitCode: 0,
        output: `${body}\n__STATUS__200\nWarning: Permanently added 'gateway.internal' to the list of known hosts.\n`,
      }),
    });
    const healthHost = new FakeHost({
      run: () => ({
        ok: true,
        exitCode: 0,
        output: "\n__STATUS__200\nWelcome to Ubuntu 24.04 LTS\n",
      }),
    });

    const gatewayResult = await checkGatewayUrl(gatewayHost, "http://gateway.internal:4010");
    const healthResult = await checkHealthEndpoint(healthHost, "Health endpoint", "http://gateway.internal:4121");

    expect(gatewayResult).toEqual({ label: "Gateway", status: "pass", message: "Reachable (v0.27.2)" });
    expect(healthResult).toEqual({ label: "Health endpoint", status: "pass", message: "Reachable (200)" });
  });

  test("fails when /openapi.json belongs to a non-gateway service", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/health") return Response.json({ ok: true });
        if (path === "/openapi.json") return Response.json({ info: { title: "Some Other API", version: "1.0.0" } });
        return new Response("Not found", { status: 404 });
      },
    });
    try {
      const result = await checkGatewayUrl(realCurlHost(), `http://127.0.0.1:${server.port}`);

      expect(result.status).toBe("fail");
      expect(result.message).toBe("Not a Xinity gateway");
      expect(result.detail).toContain("Xinity AI Gateway");
    } finally {
      server.stop(true);
    }
  });

  test("fails with a clear hint when /openapi.json returns 404 (e.g. pointing at infoserver)", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/health") return Response.json({ ok: true });
        return new Response("Not found", { status: 404 });
      },
    });
    try {
      const result = await checkGatewayUrl(realCurlHost(), `http://127.0.0.1:${server.port}`);

      expect(result.status).toBe("fail");
      expect(result.message).toBe("Returned 404");
      expect(result.detail).toContain("/openapi.json");
    } finally {
      server.stop(true);
    }
  });

  test("fails when the gateway address is unreachable", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = closed.port;
    await closed.stop(true);

    const result = await checkGatewayUrl(realCurlHost(), `http://127.0.0.1:${port}`);

    expect(result).toMatchObject({ label: "Gateway", status: "fail", message: "Unreachable" });
  });
});

import { describe, expect, test } from "bun:test";
import { runDoctor } from "../../../src/lib/doctor/doctor.ts";
import type { RunResult } from "../../../src/lib/core/host.ts";
import { FakeHost } from "../../helpers/fake-host.ts";

const MANIFEST = JSON.stringify({
  components: {
    dashboard: {
      version: "0.27.2",
      installedAt: "2026-12-01T00:00:00.000Z",
      binaryPath: "/opt/xinity/bin/xinity-ai-dashboard",
      unitName: "xinity-ai-dashboard.service",
    },
  },
});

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

function hostWithDashboardEnv(dashboardEnv: string) {
  return new CurlFakeHost({
    files: {
      "/opt/xinity/manifest.json": MANIFEST,
      "/etc/xinity-ai/dashboard.env": dashboardEnv,
    },
  });
}

describe("runDoctor dashboard gateway check", () => {
  test("defaults to http://localhost:4010 when neither GATEWAY_URL_INTERNAL nor GATEWAY_URL is set", async () => {
    const host = new FakeHost({
      files: {
        "/opt/xinity/manifest.json": MANIFEST,
        "/etc/xinity-ai/dashboard.env": "ORIGIN=http://localhost:4030\n",
      },
      run: (args) => {
        if (args[0] === "curl" && args.at(-1) === "http://localhost:4010/openapi.json") {
          return {
            ok: true,
            exitCode: 0,
            output: `${JSON.stringify({ openapi: "3.1.0", info: { title: "Xinity AI Gateway", version: "0.27.2" } })}\n__STATUS__200`,
          };
        }
        return { ok: false, output: "", exitCode: 1 };
      },
    });

    const report = await runDoctor({ host, interactive: false });
    const dashboard = report.components.find((c) => c.component === "dashboard");
    const gatewayCheck = dashboard?.checks.find((c) => c.label === "Gateway");

    expect(gatewayCheck).toEqual({ label: "Gateway", status: "pass", message: "Reachable (v0.27.2)" });
    expect(host.calls.some((c) => c.includes("http://localhost:4010/openapi.json"))).toBe(true);
  });

  test("prefers GATEWAY_URL_INTERNAL over GATEWAY_URL", async () => {
    const publicHits: string[] = [];
    const internalHits: string[] = [];

    const publicServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        publicHits.push(new URL(req.url).pathname);
        return new Response("Not found", { status: 404 });
      },
    });
    const internalServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        internalHits.push(new URL(req.url).pathname);
        return Response.json({ openapi: "3.1.0", info: { title: "Xinity AI Gateway", version: "0.27.2" } });
      },
    });

    try {
      const host = hostWithDashboardEnv(
        [
          `ORIGIN=http://localhost:4030`,
          `GATEWAY_URL=http://127.0.0.1:${publicServer.port}`,
          `GATEWAY_URL_INTERNAL=http://127.0.0.1:${internalServer.port}`,
        ].join("\n"),
      );

      const report = await runDoctor({ host, interactive: false });
      const dashboard = report.components.find((c) => c.component === "dashboard");
      const gatewayCheck = dashboard?.checks.find((c) => c.label === "Gateway");

      expect(gatewayCheck).toEqual({ label: "Gateway", status: "pass", message: "Reachable (v0.27.2)" });
      expect(internalHits).toEqual(["/openapi.json"]);
      expect(publicHits).toEqual([]);
    } finally {
      publicServer.stop(true);
      internalServer.stop(true);
    }
  });

  test("falls back to GATEWAY_URL when GATEWAY_URL_INTERNAL is not set", async () => {
    const gatewayServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ openapi: "3.1.0", info: { title: "Xinity AI Gateway", version: "0.27.2" } });
      },
    });

    try {
      const host = hostWithDashboardEnv(
        [
          `ORIGIN=http://localhost:4030`,
          `GATEWAY_URL=http://127.0.0.1:${gatewayServer.port}`,
        ].join("\n"),
      );

      const report = await runDoctor({ host, interactive: false });
      const dashboard = report.components.find((c) => c.component === "dashboard");
      const gatewayCheck = dashboard?.checks.find((c) => c.label === "Gateway");

      expect(gatewayCheck).toEqual({ label: "Gateway", status: "pass", message: "Reachable (v0.27.2)" });
    } finally {
      gatewayServer.stop(true);
    }
  });

  test("fails when GATEWAY_URL points to another Xinity service such as infoserver", async () => {
    const infoserverLike = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/health") return Response.json({ ok: true });
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const host = hostWithDashboardEnv(
        [
          `ORIGIN=http://localhost:4030`,
          `GATEWAY_URL=http://127.0.0.1:${infoserverLike.port}`,
        ].join("\n"),
      );

      const report = await runDoctor({ host, interactive: false });
      const dashboard = report.components.find((c) => c.component === "dashboard");
      const gatewayCheck = dashboard?.checks.find((c) => c.label === "Gateway");

      expect(gatewayCheck?.status).toBe("fail");
      expect(gatewayCheck?.message).toBe("Returned 404");
    } finally {
      infoserverLike.stop(true);
    }
  });

  test("probes once per runDoctor invocation and refreshes on subsequent runs", async () => {
    let requests = 0;
    const gatewayServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return Response.json({ openapi: "3.1.0", info: { title: "Xinity AI Gateway", version: "0.27.2" } });
      },
    });

    try {
      const host = hostWithDashboardEnv(
        [
          `ORIGIN=http://localhost:4030`,
          `GATEWAY_URL=http://127.0.0.1:${gatewayServer.port}`,
        ].join("\n"),
      );

      await runDoctor({ host, interactive: false });
      expect(requests).toBe(1);

      await runDoctor({ host, interactive: false });
      expect(requests).toBe(2);
    } finally {
      gatewayServer.stop(true);
    }
  });
});

describe("runDoctor vLLM driver checks", () => {
  const DAEMON_MANIFEST = JSON.stringify({
    components: {
      daemon: {
        version: "0.27.2",
        installedAt: "2026-12-01T00:00:00.000Z",
        binaryPath: "/opt/xinity/bin/xinity-ai-daemon",
        unitName: "xinity-ai-daemon.service",
      },
    },
  });

  async function vllmCheckLabels(daemonEnv: string) {
    const host = new FakeHost({
      files: {
        "/opt/xinity/manifest.json": DAEMON_MANIFEST,
        "/etc/xinity-ai/daemon.env": daemonEnv,
      },
    });
    const report = await runDoctor({ host, interactive: false });
    const daemon = report.components.find((c) => c.component === "daemon");
    return daemon?.checks.map((c) => c.label).filter((label) => label === "vLLM binary" || label === "Docker");
  }

  test("checks Docker, not a host binary, when VLLM_BACKEND is left at its docker default", async () => {
    expect(await vllmCheckLabels("VLLM_DOCKER_IMAGE=vllm/vllm-openai:latest\nVLLM_PATH=/usr/bin/vllm\n")).toEqual(["Docker"]);
  });

  test("checks the host binary, not Docker, with VLLM_BACKEND=systemd", async () => {
    expect(await vllmCheckLabels("VLLM_BACKEND=systemd\nVLLM_DOCKER_IMAGE=vllm/vllm-openai:latest\nVLLM_PATH=/usr/bin/vllm\n")).toEqual(["vLLM binary"]);
  });
});

import { describe, expect, test } from "bun:test";
import { FakeHost, RUN_OK } from "../../helpers/fake-host.ts";
import { applyComponentAction } from "../../../src/lib/up/installer.ts";
import type { ComponentAction } from "../../../src/lib/up/up-plan.ts";
import { createSilentProgress } from "../../../src/lib/term/step-runner.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN_PATH = "/opt/xinity/bin/xinity-ai-gateway";
const LOCAL_ARCHIVE = join(mkdtempSync(join(tmpdir(), "xinity-installer-test-")), "gateway.tar.gz");
writeFileSync(LOCAL_ARCHIVE, "archive");

function runningServiceHost(args: string[]) {
  if (args[0] === "mktemp") {
    return { ...RUN_OK, output: "/tmp/tmp.staging\n" };
  }
  return args[1] === "is-active" ? RUN_OK : undefined;
}

function updateAction(): ComponentAction {
  return {
    component: "gateway",
    kind: "update",
    installedVersion: "v1.0.0",
    toVersion: "v1.1.0",
    localArchivePath: LOCAL_ARCHIVE,
    env: { config: {}, secrets: {} },
    envChanges: [],
    secretFiles: { remove: [], keptForOtherComponents: [] },
    hardReset: true,
    serviceRunning: true,
    hostOs: "linux",
  };
}

describe("applyComponentAction on an update", () => {
  test("leaves the binary and service alone when the artifact cannot be obtained", async () => {
    const host = new FakeHost({ run: runningServiceHost });
    host.uploadFile = async () => { throw new Error("connection reset"); };

    const result = await applyComponentAction(updateAction(), host, createSilentProgress());

    expect(result.success).toBe(false);
    expect(host.calls.some((c) => c.includes(`${BIN_PATH}.bak`))).toBe(false);
    expect(host.calls.some((c) => c.includes("systemctl stop") || c.includes("systemctl clean"))).toBe(false);
  });

  test("restores the backed-up binary and restarts the hard-reset service when installing fails", async () => {
    const host = new FakeHost({
      run: runningServiceHost,
      withElevation: (cmd) => (cmd.includes(`chmod +x ${BIN_PATH}`) ? { success: false, output: "no space left" } : undefined),
    });

    const result = await applyComponentAction(updateAction(), host, createSilentProgress());

    expect(result.success).toBe(false);
    const backup = host.calls.findIndex((c) => c.includes(`cp -a ${BIN_PATH} ${BIN_PATH}.bak`));
    const stop = host.calls.findIndex((c) => c.includes("systemctl stop"));
    const restore = host.calls.findIndex((c) => c.includes(`cp -a ${BIN_PATH}.bak ${BIN_PATH}`));
    const start = host.calls.findIndex((c) => c.includes("systemctl enable --now"));
    expect(backup).toBeGreaterThanOrEqual(0);
    expect(stop).toBeGreaterThan(backup);
    expect(restore).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(restore);
  });

  test("keeps the backup of a launchd job out of the directory launchd loads", async () => {
    const host = new FakeHost({ os: "darwin", run: (args) => (args[1] === "print" ? { ...RUN_OK, output: "\tstate = running" } : undefined) });

    await applyComponentAction({ ...updateAction(), kind: "reconfigure", hostOs: "darwin" }, host, createSilentProgress());

    const backup = host.calls.find((c) => c.startsWith("rm -rf") && c.includes(".bak"))!;
    expect(backup).toContain("cp -a /Library/LaunchDaemons/ai.xinity.gateway.plist /etc/xinity-ai/ai.xinity.gateway.plist.bak");
    expect(backup).not.toContain("/Library/LaunchDaemons/ai.xinity.gateway.plist.bak");
  });
});

describe("applyComponentAction staging", () => {
  test("root checks the uploaded archive's hash on its own copy before installing it", async () => {
    const host = new FakeHost({ run: runningServiceHost });

    await applyComponentAction(updateAction(), host, createSilentProgress());

    const install = host.calls.find((c) => c.includes(`mv -f ${BIN_PATH}.new ${BIN_PATH}`))!;
    const archiveHash = new Bun.CryptoHasher("sha256").update("archive").digest("hex");
    expect(install).toContain(`cp /tmp/tmp.staging/gateway.tar.gz "$xinity_install_dir"/gateway.tar.gz`);
    expect(install.indexOf(archiveHash)).toBeGreaterThan(install.indexOf("cp /tmp/tmp.staging"));
    expect(install).toContain(`tar -xzf "$xinity_install_dir"/gateway.tar.gz`);
    expect(host.calls).toContain("rm -rf /tmp/tmp.staging");
  });
});

describe("applyComponentAction vLLM driver setup", () => {
  async function installsVllmTemplate(config: Record<string, string>) {
    const host = new FakeHost({ run: (args) => (args[1] === "is-active" ? RUN_OK : undefined) });
    const action: ComponentAction = { ...updateAction(), component: "daemon", kind: "reconfigure", env: { config, secrets: {} } };

    await applyComponentAction(action, host, createSilentProgress());

    return host.calls.some((c) => c.includes("vllm-driver@.service"));
  }

  test("leaves the systemd template alone when VLLM_BACKEND is left at its docker default", async () => {
    expect(await installsVllmTemplate({ VLLM_DOCKER_IMAGE: "vllm/vllm-openai:latest", VLLM_PATH: "/usr/bin/vllm" })).toBe(false);
  });

  test("installs the systemd template with VLLM_BACKEND=systemd", async () => {
    expect(await installsVllmTemplate({ VLLM_BACKEND: "systemd", VLLM_PATH: "/usr/bin/vllm" })).toBe(true);
  });
});

import { resolve, join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { $ } from "bun";
import { binaryBaseName, type Component } from "../core/component-meta.ts";
import { isDirectory } from "../core/fs.ts";
import type { StepEvent } from "../term/step-event.ts";
import type { HostArch, HostOs } from "../core/platform.ts";

const BUILDABLE_COMPONENTS = ["daemon", "gateway", "dashboard", "infoserver", "tether"] as const;
type BuildableComponent = (typeof BUILDABLE_COMPONENTS)[number];

function isBuildable(component: Component): component is BuildableComponent {
  return (BUILDABLE_COMPONENTS as readonly string[]).includes(component);
}

const PACKAGE_DIRS: Record<BuildableComponent, string> = {
  daemon: "packages/xinity-ai-daemon",
  gateway: "packages/xinity-ai-gateway",
  dashboard: "packages/xinity-ai-dashboard",
  infoserver: "packages/xinity-infoserver",
  tether: "packages/xinity-tether",
};

const BUN_BUILD_ENTRYPOINTS: Record<Exclude<BuildableComponent, "dashboard">, string> = {
  daemon: "./src/index.ts",
  gateway: "./src/gatewayServer.ts",
  infoserver: "./server.ts",
  tether: "./src/index.ts",
};

function buildCommand(component: BuildableComponent, os: HostOs, arch: HostArch): string[] {
  const target = `bun-${os}-${arch}`;
  const binName = binaryBaseName(component);

  if (component === "dashboard") {
    return ["bun", "run", "build.ts", "--target", target, "--outfile", binName];
  }
  return ["bun", "build", "--compile", "--minify", `--target=${target}`, BUN_BUILD_ENTRYPOINTS[component], "--outfile", binName];
}

async function readVersion(repoPath: string): Promise<string> {
  try {
    const pkgJson = await Bun.file(join(repoPath, "package.json")).json();
    if (typeof pkgJson.version === "string") {
      return pkgJson.version;
    }
  } catch {
    // fall through
  }
  try {
    const result = await $`git -C ${repoPath} rev-parse --short HEAD`.quiet();
    if (result.exitCode === 0) {
      return result.stdout.toString().trim();
    }
  } catch {
    // fall through
  }
  return "local";
}

export async function localVersionString(repoPath: string): Promise<string> {
  return `local-${await readVersion(repoPath)}`;
}

export async function* buildLocalArtifact(
  component: Component,
  repoPath: string,
  targetOs: HostOs,
  targetArch: HostArch,
): AsyncGenerator<StepEvent, { archivePath: string; version: string; sha256: string } | null> {
  if (!isBuildable(component)) {
    yield { type: "fail", label: "Local build", detail: `${component} does not support local builds (only: ${BUILDABLE_COMPONENTS.join(", ")})` };
    return null;
  }

  const absRepoPath = resolve(repoPath);
  if (!(await isDirectory(absRepoPath))) {
    yield { type: "fail", label: "Local build", detail: `Directory not found: ${absRepoPath}` };
    return null;
  }

  const pkgDir = join(absRepoPath, PACKAGE_DIRS[component]);
  if (!(await isDirectory(pkgDir))) {
    yield { type: "fail", label: "Local build", detail: `Package directory not found: ${pkgDir}` };
    return null;
  }

  const cmd = buildCommand(component, targetOs, targetArch);
  const binName = binaryBaseName(component);
  const binPath = join(pkgDir, binName);

  yield { type: "spinner", id: "build", message: `Building ${component} for ${targetOs}/${targetArch}...` };

  const result = await $`${cmd}`.cwd(pkgDir).nothrow().quiet();
  if (result.exitCode !== 0) {
    yield { type: "spinner", id: "build", message: "Build failed", done: true };
    const stderr = result.stderr.toString().trim();
    if (stderr) {
      yield { type: "fail", label: "Build", detail: stderr };
    }
    return null;
  }

  if (!(await Bun.file(binPath).exists())) {
    yield { type: "spinner", id: "build", message: "Build failed", done: true };
    yield { type: "fail", label: "Local build", detail: `Expected binary not found after build: ${binPath}` };
    return null;
  }

  yield { type: "spinner", id: "build", message: `Built ${binName}`, done: true };

  const tmpArchive = join(await mkdtemp(join(tmpdir(), `xinity-local-${component}-`)), "archive.tar.gz");
  yield { type: "spinner", id: "package", message: "Packaging..." };

  const tarResult = await $`tar -czf ${tmpArchive} -C ${dirname(binPath)} ${basename(binPath)}`.nothrow().quiet();
  if (tarResult.exitCode !== 0) {
    yield { type: "spinner", id: "package", message: "Packaging failed", done: true };
    yield { type: "fail", label: "Tar", detail: tarResult.stderr.toString().trim() };
    return null;
  }
  yield { type: "spinner", id: "package", message: "Packaged", done: true };

  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(tmpArchive).stream()) {
    hasher.update(chunk);
  }
  const sha256 = hasher.digest("hex");

  const versionString = await localVersionString(absRepoPath);

  yield { type: "pass", label: "Local build", detail: `${component} ${versionString} (${targetArch})` };
  return { archivePath: tmpArchive, version: versionString, sha256 };
}

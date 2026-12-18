import { fetchChecksums, verifySha256, resolveDirectUrl, downloadAsset, type Release, type ReleaseChecksums } from "./github.ts";
import { type Component, BIN_DIR, DASHBOARD_DIR, binaryBaseName } from "../core/component-meta.ts";
import type { Host } from "../core/host.ts";
import type { StepEvent } from "../term/step-event.ts";
import { basename } from "node:path";

function findReleaseAsset(release: Release, assetName: string): Release["assets"][number] | null {
  return release.assets.find((a) => a.name === assetName) ?? null;
}

export function assetSizeMb(asset: { size: number }): string {
  return (asset.size / 1024 / 1024).toFixed(1);
}

const SIGNATURE_NOTES: Record<ReleaseChecksums["signature"], { success: string; warning: string | null }> = {
  online: { success: "Checksum and signature verified", warning: null },
  cache: {
    success: "Checksum and signature verified",
    warning: "Could not update Sigstore trust data, verified against the cached copy",
  },
  embedded: {
    success: "Checksum and signature verified",
    warning: "Could not update Sigstore trust data, verified against the copy built into this CLI",
  },
  unsigned: {
    success: "Checksum verified",
    warning: "This release predates signed releases, its checksums are not signature-verified",
  },
};

async function* verifyReleaseChecksum(
  release: Release,
  assetName: string,
  filePath: string,
  verify: (path: string, expected: string) => Promise<boolean>,
): AsyncGenerator<StepEvent, { sha256: string | null } | null> {
  yield { type: "spinner", id: "checksum", message: "Verifying checksum…" };
  let checksums: ReleaseChecksums | null;
  try {
    checksums = await fetchChecksums(release);
  } catch (err) {
    yield { type: "spinner", id: "checksum", message: "Verification failed", done: true };
    yield { type: "fail", label: "Checksum", detail: (err as Error).message };
    return null;
  }
  if (!checksums) {
    yield { type: "spinner", id: "checksum", message: "No checksums available", done: true };
    yield { type: "warn", label: "Checksum", detail: "No SHASUMS256.txt found in release, skipping verification" };
    return { sha256: null };
  }
  const expected = checksums.hashes.get(assetName);
  if (!expected) {
    yield { type: "spinner", id: "checksum", message: "Verification failed", done: true };
    yield { type: "fail", label: "Checksum", detail: `No checksum entry for ${assetName} in SHASUMS256.txt` };
    return null;
  }
  const valid = await verify(filePath, expected);
  if (!valid) {
    yield { type: "spinner", id: "checksum", message: "Verification failed", done: true };
    yield { type: "fail", label: "Checksum", detail: "SHA256 mismatch, the download may be corrupted" };
    return null;
  }
  const note = SIGNATURE_NOTES[checksums.signature];
  yield { type: "spinner", id: "checksum", message: note.success, done: true };
  if (note.warning) {
    yield { type: "warn", label: "Signature", detail: note.warning };
  }
  return { sha256: expected };
}

export type StagedArchive = { dir: string; path: string; sha256: string | null };

export async function createStagingDir(host: Host): Promise<string> {
  const result = await host.run(["mktemp", "-d"]);
  const dir = result.output.trim();
  if (!result.ok || !dir) {
    throw new Error(`Could not create a staging directory: ${result.output}`);
  }
  return dir;
}

/**
 * Download a release asset to a local directory using fetch().
 * Used for CLI-machine operations (self-update, migration archive extraction)
 * that always run on the machine where the CLI process lives.
 */
export async function* downloadAndVerify(
  release: Release,
  assetName: string,
  destDir: string,
): AsyncGenerator<StepEvent, string | null> {
  const asset = findReleaseAsset(release, assetName);
  if (!asset) {
    yield { type: "fail", label: "Download", detail: `Asset ${assetName} not found in release ${release.tagName}` };
    return null;
  }

  yield { type: "spinner", id: "download", message: `Downloading ${assetName} (${assetSizeMb(asset)} MB)…` };

  let filePath: string;
  try {
    filePath = await downloadAsset(asset, destDir);
  } catch (err) {
    yield { type: "spinner", id: "download", message: "Download failed", done: true };
    yield { type: "fail", label: "Download", detail: (err as Error).message };
    return null;
  }
  yield { type: "spinner", id: "download", message: "Downloaded", done: true };

  const verified = yield* verifyReleaseChecksum(release, assetName, filePath, verifySha256);
  return verified ? filePath : null;
}

export async function* downloadAndVerifyOnHost(
  release: Release,
  assetName: string,
  host: Host,
): AsyncGenerator<StepEvent, StagedArchive | null> {
  const asset = findReleaseAsset(release, assetName);
  if (!asset) {
    yield { type: "fail", label: "Download", detail: `Asset ${assetName} not found in release ${release.tagName}` };
    return null;
  }

  yield { type: "spinner", id: "url-resolve", message: "Resolving download URL…" };
  let directUrl: string;
  try {
    directUrl = await resolveDirectUrl(asset);
  } catch (err) {
    yield { type: "spinner", id: "url-resolve", message: "URL resolution failed", done: true };
    yield { type: "fail", label: "Download", detail: (err as Error).message };
    return null;
  }
  yield { type: "spinner", id: "url-resolve", message: "URL resolved", done: true };

  yield { type: "spinner", id: "download", message: `Downloading ${assetName} (${assetSizeMb(asset)} MB)…` };
  let dir: string | null = null;
  let destPath: string;
  try {
    dir = await createStagingDir(host);
    destPath = `${dir}/${assetName}`;
    await host.downloadFile(directUrl, destPath);
  } catch (err) {
    yield { type: "spinner", id: "download", message: "Download failed", done: true };
    yield { type: "fail", label: "Download", detail: (err as Error).message };
    if (dir) {
      await host.run(["rm", "-rf", dir]);
    }
    return null;
  }
  yield { type: "spinner", id: "download", message: "Downloaded", done: true };

  const verified = yield* verifyReleaseChecksum(
    release, assetName, destPath,
    (path, expected) => host.verifySha256(path, expected),
  );
  if (!verified) {
    await host.run(["rm", "-rf", dir]);
    return null;
  }
  return { dir, path: destPath, sha256: verified.sha256 };
}

export function extractCommandArgv(archivePath: string, destDir: string): string[] {
  if (archivePath.endsWith(".tar.gz")) {
    return ["tar", "-xzf", archivePath, "-C", destDir];
  }
  if (archivePath.endsWith(".zip")) {
    return ["unzip", "-o", archivePath, "-d", destDir];
  }
  throw new Error(`Unsupported archive format: ${archivePath}`);
}

function extractCommand(archivePath: string, destDir: string): string {
  return extractCommandArgv(archivePath, destDir).join(" ");
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256CheckCommand(filePath: string, expected: string): string {
  if (!SHA256_HEX.test(expected)) {
    throw new Error(`Not a SHA-256 hex digest: ${expected}`);
  }
  const actual = `$({ sha256sum ${filePath} 2>/dev/null || shasum -a 256 ${filePath}; } | cut -d' ' -f1)`;
  return `{ [ "${actual}" = ${expected} ] || { echo "SHA256 mismatch for ${basename(filePath)}" >&2; false; }; }`;
}

/**
 * The exact root shell command that extracts an archive and installs the
 * component binary. Shared with the review phase's script dump. Root checks
 * and extracts its own copy, so whoever owns the staged archive cannot swap
 * it after the check.
 */
export function buildInstallBinaryCommand(component: Component, archivePath: string, sha256: string | null): string {
  const binName = binaryBaseName(component);
  const workDir = `"$xinity_install_dir"`;
  const archive = `${workDir}/${basename(archivePath)}`;
  const extractDir = `${workDir}/extract`;
  return [
    "xinity_install_dir=$(mktemp -d)",
    `cp ${archivePath} ${archive}`,
    ...(sha256 ? [sha256CheckCommand(archive, sha256)] : []),
    `mkdir -p ${extractDir}`,
    extractCommand(archive, extractDir),
    `mkdir -p ${BIN_DIR}`,
    `cp ${extractDir}/${binName} ${BIN_DIR}/${binName}.new`,
    `chmod +x ${BIN_DIR}/${binName}.new`,
    `mv -f ${BIN_DIR}/${binName}.new ${BIN_DIR}/${binName}`,
    `rm -rf ${workDir}`,
  ].join(" && ");
}

export async function* installBinary(
  component: Component,
  archive: StagedArchive,
  host: Host,
): AsyncGenerator<StepEvent, boolean> {
  const binName = binaryBaseName(component);

  const result = await host.withElevation(
    buildInstallBinaryCommand(component, archive.path, archive.sha256),
    `Install ${binName} binary`,
  );
  if (!result.success) {
    yield { type: "fail", label: "Install", detail: result.output };
    return false;
  }

  if (component === "dashboard") {
    await host.withElevation(
      `rm -rf ${DASHBOARD_DIR} 2>/dev/null || true`,
      "Remove legacy dashboard directory",
    );
  }

  yield { type: "pass", label: "Install", detail: "Installed" };
  return true;
}

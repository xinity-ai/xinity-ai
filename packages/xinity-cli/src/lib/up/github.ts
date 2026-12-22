/**
 * GitHub Releases API integration: version checking, asset downloading, and checksum verification.
 *
 * Supports private repos via a configurable token (githubToken in CLI config).
 * Falls back to `gh auth token` if the GitHub CLI is authenticated.
 */
import { join } from "node:path";
import { loadConfig } from "../config/config.ts";
import { localRun } from "../core/host.ts";
import { cliAssetSuffix, localArch, platformLabel, type HostArch, type HostOs } from "../core/platform.ts";
import { trustedRoot, verifyChecksumSignature, type TrustSource } from "./release-signature.ts";

const DEFAULT_PROJECT_URL = "https://github.com/xinity-ai/xinity-ai";

export type ReleaseAsset = {
  name: string;
  /** API URL for downloading (works with auth for private repos). */
  apiUrl: string;
  /** Browser URL (only works for public repos). */
  browserDownloadUrl: string;
  size: number;
}

export type Release = {
  tagName: string;
  name: string;
  assets: ReleaseAsset[];
}

/** Resolve the configured GitHub project URL, falling back to the default. */
export function getProjectUrl(): string {
  return loadConfig().githubProjectUrl ?? DEFAULT_PROJECT_URL;
}

/** Extract "owner/repo" from the configured GitHub project URL. */
function getProjectSlug(): string {
  const url = getProjectUrl();
  const match = url.match(/github\.com\/([^/]+\/[^/]+)/);
  if (!match) throw new Error(`Invalid GitHub project URL: ${url}`);
  return match[1]!;
}

function getApiBase(): string {
  return `https://api.github.com/repos/${getProjectSlug()}`;
}

async function discoverToken(): Promise<string | undefined> {
  const config = loadConfig();
  if (config.githubToken) return config.githubToken;
  try {
    const result = await localRun(["gh", "auth", "token"]);
    if (result.ok && result.output) return result.output;
  } catch { /* gh not installed or not authenticated */ }
  return undefined;
}

let tokenPromise: Promise<string | undefined> | undefined;

/**
 * Resolve a GitHub token for API authentication.
 * Priority: config > `gh auth token` > none.
 * Memoized for the lifetime of the process so `gh auth token` is only spawned once.
 */
async function resolveToken(): Promise<string | undefined> {
  return tokenPromise ??= discoverToken();
}

/** Build common headers for GitHub API requests. */
async function apiHeaders(accept = "application/vnd.github+json"): Promise<Record<string, string>> {
  const headers: Record<string, string> = { Accept: accept };
  const token = await resolveToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

const releaseCache = new Map<string, Promise<Release>>();

/**
 * Fetch a release by version tag (or "latest"). One API call per version
 * per run: `up all` resolves the same release for every component, and
 * unauthenticated GitHub rate limits are tight.
 */
export function fetchRelease(version: string): Promise<Release> {
  const cached = releaseCache.get(version);
  if (cached) return cached;
  const pending = fetchReleaseFromApi(version);
  releaseCache.set(version, pending);
  pending
    // "latest" and its concrete tag are the same release; share the fetch.
    .then((release) => releaseCache.set(release.tagName, pending))
    .catch(() => releaseCache.delete(version));
  return pending;
}

export type ReleaseListEntry = {
  tagName: string;
  prerelease: boolean;
}

/** List recent release tags, newest first. */
export async function listReleases(limit = 20): Promise<ReleaseListEntry[]> {
  const res = await fetch(`${getApiBase()}/releases?per_page=${limit}`, { headers: await apiHeaders() });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${res.statusText}`);
  }
  const data = (await res.json()) as { tag_name: string; prerelease: boolean; draft: boolean }[];
  return data.filter((r) => !r.draft).map((r) => ({ tagName: r.tag_name, prerelease: r.prerelease }));
}

async function fetchReleaseFromApi(version: string): Promise<Release> {
  const base = getApiBase();
  const url =
    version === "latest"
      ? `${base}/releases/latest`
      : `${base}/releases/tags/${version}`;

  const res = await fetch(url, { headers: await apiHeaders() });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (res.status === 404) {
      throw new Error(
        `Release not found. If this is a private repo, set a token via: xinity configure githubToken`,
      );
    }
    throw new Error(
      `GitHub API ${res.status}: ${res.statusText}${body ? `: ${body}` : ""}`,
    );
  }

  const data = (await res.json()) as {
    tag_name: string;
    name: string;
    assets: { name: string; url: string; browser_download_url: string; size: number }[];
  };

  const release: Release = {
    tagName: data.tag_name,
    name: data.name,
    assets: data.assets.map((a) => ({
      name: a.name,
      apiUrl: a.url,
      browserDownloadUrl: a.browser_download_url,
      size: a.size,
    })),
  };
  if (version === "latest" && !isSignedRelease(release)) {
    throw new Error(
      `The latest release is ${release.tagName}, which is older than the first signed release (v${FIRST_SIGNED_RELEASE}). ` +
      "Name the version to install it anyway.",
    );
  }
  return release;
}

/**
 * Download a release asset to `destDir`, returning the full file path.
 *
 * For private repos the browser_download_url returns 404, so we use the
 * API URL with `Accept: application/octet-stream` which triggers a redirect
 * to a pre-signed S3 URL.
 */
export async function downloadAsset(
  asset: ReleaseAsset,
  destDir: string,
): Promise<string> {
  // Use the API URL with octet-stream accept (works for both public and private repos)
  const headers = await apiHeaders("application/octet-stream");
  const res = await fetch(asset.apiUrl, { headers });

  if (!res.ok) {
    throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  }

  const destPath = join(destDir, asset.name);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await Bun.write(destPath, bytes);
  return destPath;
}

const CHECKSUMS_ASSET = "SHASUMS256.txt";
const CHECKSUMS_SIGNATURE_ASSET = "SHASUMS256.txt.sigstore.json";
const FIRST_SIGNED_RELEASE = "0.26.4";

export type ReleaseChecksums = {
  hashes: Map<string, string>;
  signature: TrustSource | "unsigned";
};

function isSignedRelease(release: Release): boolean {
  return Bun.semver.order(release.tagName.replace(/^v/, ""), FIRST_SIGNED_RELEASE) >= 0;
}

async function fetchAssetBytes(release: Release, name: string): Promise<Buffer> {
  const asset = release.assets.find((a) => a.name === name);
  if (!asset) {
    throw new Error(`Release ${release.tagName} has no ${name}`);
  }
  const headers = await apiHeaders("application/octet-stream");
  const res = await fetch(asset.apiUrl, { headers });
  if (!res.ok) {
    throw new Error(`Fetching ${name} failed: ${res.status} ${res.statusText}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function parseChecksums(text: string): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [, hash, name] = line.match(/^([a-f0-9]{64})\s+(.+)$/) ?? [];
    if (hash && name) {
      hashes.set(name.trim(), hash);
    }
  }
  return hashes;
}

/** Fetch SHASUMS256.txt, verifying its signature on signed releases. Null only for an older release without checksums. */
export async function fetchChecksums(release: Release): Promise<ReleaseChecksums | null> {
  const signed = isSignedRelease(release);
  if (!signed && !release.assets.some((a) => a.name === CHECKSUMS_ASSET)) {
    return null;
  }

  const checksums = await fetchAssetBytes(release, CHECKSUMS_ASSET);
  const hashes = parseChecksums(checksums.toString("utf8"));
  if (!signed) {
    return { hashes, signature: "unsigned" };
  }

  const bundle = JSON.parse((await fetchAssetBytes(release, CHECKSUMS_SIGNATURE_ASSET)).toString("utf8"));
  const { root, source } = await trustedRoot();
  try {
    verifyChecksumSignature(checksums, bundle, getProjectSlug(), root);
  } catch (err) {
    throw new Error(`Signature of ${CHECKSUMS_ASSET} is invalid: ${(err as Error).message}`, { cause: err });
  }
  return { hashes, signature: source };
}

export async function fileSha256(filePath: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(filePath).stream()) {
    hasher.update(chunk);
  }
  return hasher.digest("hex");
}

/** Verify a file's SHA256 hash. Returns true if it matches. */
export async function verifySha256(
  filePath: string,
  expectedHash: string,
): Promise<boolean> {
  return (await fileSha256(filePath)) === expectedHash;
}

/**
 * Resolve the direct download URL for a release asset.
 *
 * For private repos, the GitHub API URL redirects to a pre-signed S3 URL.
 * This function resolves that redirect locally (where the auth token is
 * available) and returns a URL that works without authentication, suitable
 * for passing to curl on a remote machine.
 */
export async function resolveDirectUrl(asset: ReleaseAsset): Promise<string> {
  const headers = await apiHeaders("application/octet-stream");
  const res = await fetch(asset.apiUrl, { headers, redirect: "manual" });

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    if (location) return location;
  }

  // Public repo served the content directly, use the browser URL instead
  if (res.ok) {
    return asset.browserDownloadUrl;
  }

  throw new Error(`Failed to resolve download URL: ${res.status} ${res.statusText}`);
}

function productSlug(component: string): string {
  if (component === "cli" || component === "infoserver" || component === "tether") return `xinity-${component}`;
  return `xinity-ai-${component}`;
}

export function assetPrefix(component: string, arch?: HostArch, os: HostOs = "linux"): string {
  if (component === "cli") {
    return `${productSlug(component)}-${cliAssetSuffix()}`;
  }
  return `${productSlug(component)}-${os}-${arch ?? localArch()}`;
}

export function pickReleaseAsset(release: Release, component: string, arch?: HostArch, os?: HostOs): string {
  if (component === "db") {
    return "db-migrations.tar.gz";
  }

  const prefix = assetPrefix(component, arch, os);
  const tarName = `${prefix}.tar.gz`;
  const zipName = `${prefix}.zip`;
  const names = new Set(release.assets.map((a) => a.name));
  if (names.has(tarName)) return tarName;
  if (names.has(zipName)) return zipName;
  if (component === "cli" && process.platform !== "linux" && names.has("xinity-cli-linux-x64.tar.gz")) {
    throw new Error(
      `Release ${release.tagName} has Linux builds only. ` +
      `${platformLabel()} builds are present in newer releases only.`,
    );
  }
  throw new Error(
    `Neither ${tarName} nor ${zipName} found in release ${release.tagName}`,
  );
}

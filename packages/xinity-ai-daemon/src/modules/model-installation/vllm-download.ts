import { config } from "../../config";
import { rootLogger } from "../../logger";
import { mkdir, open, readdir, readFile, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { buildRules, selectFiles } from "./file-filter";
import { ensureCacheSpace, getDirSize } from "./cache-eviction";

const log = rootLogger.child({ name: "vllm-download" });

export function hfUrl(pathname: string): string {
  return `${config.hfEndpoint.replace(/\/+$/, "")}${pathname}`;
}

type HfFileEntry = {
  path: string;
  size: number;
  lfs: { size: number; oid?: string } | null;
}

function authHeaders(): Record<string, string> {
  const hfToken = config.vllm.hfToken();
  return hfToken ? { Authorization: `Bearer ${hfToken}` } : {};
}

function cleanEtag(raw: string): string {
  return raw.replace(/^W\//, "").replace(/"/g, "");
}

function fileSize(f: HfFileEntry): number {
  return f.lfs?.size ?? f.size;
}

function sumFileSizes(files: readonly HfFileEntry[]): number {
  return files.reduce((sum, f) => sum + fileSize(f), 0);
}

async function hfFetch(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, headers: { ...authHeaders(), ...init?.headers } });
  if (!res.ok && res.status !== 206 && res.status !== 416) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}. ${body}. URL: ${url}`);
  }
  return res;
}

async function hfFetchJson<T>(url: string, stallMs: number): Promise<T> {
  return withinStall(stallMs, async (signal) => (await hfFetch(url, { signal })).json() as Promise<T>);
}

const DEFAULT_STALL_MS = 60_000;

/**
 * Downloads model files into the HuggingFace cache directory, writing the
 * standard blob/snapshot/ref layout that vllm reads on startup. Supports
 * resuming partial downloads via Range headers and .incomplete files.
 */
export async function downloadModel(
  model: string,
  onProgress: (progress: number) => Promise<void>,
  userPatterns: readonly string[] = [],
  { stallMs = DEFAULT_STALL_MS, source, revision }: { stallMs?: number; source?: FileSource; revision?: string } = {},
): Promise<void> {
  const repoDir = cachedRepoDir(model);
  const blobsDir = path.join(repoDir, "blobs");

  await mkdir(blobsDir, { recursive: true });

  const { files: allFiles, commitHash } = await listRepoFiles(model, stallMs, revision);
  const { rules, mode } = buildRules(allFiles, userPatterns);
  const files = selectFiles(allFiles, rules);
  const totalBytes = sumFileSizes(files);
  const droppedFiles = allFiles.length - files.length;
  const droppedBytes = sumFileSizes(allFiles) - totalBytes;
  log.info(
    { model, fileCount: files.length, totalBytes, commitHash, mode, droppedFiles, droppedBytes },
    "Starting model download",
  );

  if (totalBytes === 0) {
    await onProgress(1);
    return;
  }

  const alreadyCachedBytes = await getDirSize(repoDir);
  const requiredBytes = Math.max(0, totalBytes - alreadyCachedBytes);
  const eviction = await ensureCacheSpace({ requiredBytes, reservedModel: model });
  if (eviction.evicted.length > 0) {
    log.info(
      { model, evicted: eviction.evicted, freeBefore: eviction.freeBefore, freeAfter: eviction.freeAfter },
      "Evicted stale cache to make room for download",
    );
  }

  const snapshotDir = path.join(repoDir, "snapshots", commitHash);
  await mkdir(snapshotDir, { recursive: true });

  let completedBytes = 0;

  for (const file of files) {
    let streamedBytes = 0;
    const etag = await downloadFileToCache(model, file.path, blobsDir, commitHash, fileSize(file), { stallMs, source, sha256: file.lfs?.oid }, (bytes) => {
      streamedBytes += bytes;
      return onProgress((completedBytes + streamedBytes) / totalBytes);
    });

    await linkSnapshot(snapshotDir, file.path, path.join(blobsDir, etag));

    completedBytes += fileSize(file);
    await onProgress(completedBytes / totalBytes);
  }

  if (revision === undefined) {
    const refsDir = path.join(repoDir, "refs");
    await mkdir(refsDir, { recursive: true });
    await writeFile(path.join(refsDir, "main"), commitHash);
  }
  log.info({ model }, "Model download complete");
}

export function cachedRepoDir(model: string): string {
  return path.join(config.vllm.hfCacheDir, "hub", `models--${model.replace("/", "--")}`);
}

const WEIGHT_FILE = /\.(safetensors|bin|pth?)$/;

export async function largestWeightFileBytes(model: string, revision?: string): Promise<number> {
  const listed = await listRepoFiles(model, DEFAULT_STALL_MS, revision).then(({ files }) => files, () => undefined);
  if (listed) {
    return Math.max(0, ...listed.filter((file) => WEIGHT_FILE.test(file.path)).map(fileSize));
  }
  const repoDir = cachedRepoDir(model);
  const commitHash = revision ?? await readFile(path.join(repoDir, "refs", "main"), "utf8").catch(() => "");
  const snapshotDir = path.join(repoDir, "snapshots", commitHash.trim());
  const files = commitHash ? await readdir(snapshotDir, { recursive: true }).catch(() => []) : [];
  const sizes = await Promise.all(files.filter((file) => WEIGHT_FILE.test(file)).map((file) => getFileSize(path.join(snapshotDir, file))));
  return Math.max(0, ...sizes);
}

async function linkSnapshot(snapshotDir: string, filePath: string, blobPath: string): Promise<void> {
  const snapshotPath = path.join(snapshotDir, filePath);
  const parentDir = path.dirname(snapshotPath);
  await mkdir(parentDir, { recursive: true });
  await unlink(snapshotPath).catch(() => { /* no existing link */ });
  await symlink(path.relative(parentDir, blobPath), snapshotPath);
}

async function listRepoFiles(model: string, stallMs: number, revision?: string): Promise<{ files: HfFileEntry[]; commitHash: string }> {
  const commitHash = revision ?? (await hfFetchJson<{ sha: string }>(hfUrl(`/api/models/${model}`), stallMs)).sha;

  const entries = await hfFetchJson<Array<{ type: string; path: string; size: number; lfs?: { size: number } }>>(
    hfUrl(`/api/models/${model}/tree/${commitHash}?recursive=true`),
    stallMs,
  );

  return {
    commitHash,
    files: entries
      .filter((e) => e.type === "file")
      .map((e) => ({ path: e.path, size: e.size, lfs: e.lfs ?? null })),
  };
}

async function downloadFileToCache(
  model: string,
  filePath: string,
  blobsDir: string,
  commitHash: string,
  expectedSize: number,
  { stallMs, source, sha256 }: { stallMs: number; source?: FileSource; sha256?: string },
  onBytes: (bytes: number) => Promise<void>,
): Promise<string> {
  const resolveUrl = hfUrl(`/${model}/resolve/${commitHash}/${filePath}`);

  // Resolve etag (blob filename) via HEAD, preferring x-linked-etag
  const headRes = await withinStall(stallMs, (signal) => hfFetch(resolveUrl, { method: "HEAD", redirect: "follow", signal }));
  const rawEtag = headRes.headers.get("x-linked-etag") ?? headRes.headers.get("etag");
  if (!rawEtag) throw new Error(`No etag returned for ${filePath}`);

  const etag = cleanEtag(rawEtag);
  const blobPath = path.join(blobsDir, etag);

  if (await Bun.file(blobPath).exists()) return etag;

  const incompletePath = `${blobPath}.incomplete`;
  if (source && (await source.fetch({ model, etag, sha256, incompletePath, expectedSize, stallMs, onBytes }))) {
    await rename(incompletePath, blobPath);
    return etag;
  }
  let attemptsWithoutBytes = 0;

  for (;;) {
    const existingBytes = await getFileSize(incompletePath);
    if (existingBytes > 0 && existingBytes === expectedSize) {
      await rename(incompletePath, blobPath);
      return etag;
    }

    const outcome = await streamResumed(incompletePath, stallMs, onBytes, (fromByte, signal) => fetchBlobFrom(resolveUrl, fromByte, signal));
    if (outcome instanceof Response) {
      throw new Error(`No response body for ${filePath}`);
    }
    // A server that closes the connection early ends the body like a complete one, so only the size tells them apart.
    const bytes = await getFileSize(incompletePath);
    if (outcome === "written" && bytes === expectedSize) {
      await rename(incompletePath, blobPath);
      return etag;
    }
    attemptsWithoutBytes = bytes > existingBytes ? 0 : attemptsWithoutBytes + 1;
    if (attemptsWithoutBytes >= ATTEMPTS_WITHOUT_PROGRESS) {
      throw new Error(`Download of ${filePath} got no new data in ${ATTEMPTS_WITHOUT_PROGRESS} attempts in a row`);
    }
    log.warn({ model, filePath, outcome, bytes, expectedSize }, "Download interrupted, resuming");
  }
}

export type FileRequest = { model: string; etag: string; sha256?: string; incompletePath: string; expectedSize: number; stallMs: number; onBytes: (bytes: number) => Promise<void> };

// Tried for every file before HuggingFace. It either leaves the whole file in incompletePath and says so, or declines.
export type FileSource = { name: string; fetch: (request: FileRequest) => Promise<boolean> };

const ATTEMPTS_WITHOUT_PROGRESS = 5;

function stallWatchdog(stallMs: number) {
  const controller = new AbortController();
  const expire = () => controller.abort(new Error(`Nothing received for ${stallMs / 1000}s`));
  const expired = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
  expired.catch(() => {});
  let timer = setTimeout(expire, stallMs);
  return {
    signal: controller.signal,
    // A pending fetch or body read is not guaranteed to settle on abort, so every wait races the expiry itself.
    bound: <T>(promise: Promise<T>): Promise<T> => {
      promise.catch(() => {});
      return Promise.race([promise, expired]);
    },
    reset: () => {
      clearTimeout(timer);
      timer = setTimeout(expire, stallMs);
    },
    stop: () => clearTimeout(timer),
  };
}

type StallWatchdog = ReturnType<typeof stallWatchdog>;

async function withinStall<T>(stallMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stall = stallWatchdog(stallMs);
  try {
    return await stall.bound(run(stall.signal));
  } finally {
    stall.stop();
  }
}

// A range the server cannot serve starts the file over, which a 200 answer then overwrites.
async function fetchBlobFrom(resolveUrl: string, fromByte: number, signal: AbortSignal): Promise<Response> {
  const response = await hfFetch(resolveUrl, {
    headers: fromByte > 0 ? { Range: `bytes=${fromByte}-` } : {},
    redirect: "follow",
    signal,
  });
  if (response.status !== 416) {
    return response;
  }
  await response.body?.cancel();
  return hfFetch(resolveUrl, { redirect: "follow", signal });
}

// Asks for the bytes after what incompletePath holds and appends them, or writes the file anew when the
// answer is the whole file. An answer without a body to write is handed back unread. "written" means the body
// ended, which a connection closed early does too.
export async function streamResumed(
  incompletePath: string,
  stallMs: number,
  onBytes: (bytes: number) => Promise<void>,
  request: (fromByte: number, signal: AbortSignal) => Promise<Response>,
): Promise<"written" | "interrupted" | Response> {
  const existingBytes = await getFileSize(incompletePath);
  const stall = stallWatchdog(stallMs);
  try {
    const response = await stall.bound(request(existingBytes, stall.signal));
    if (!response.ok || !response.body) {
      return response;
    }
    return await streamToFile(incompletePath, response.body, existingBytes > 0 && response.status === 206, stall, (bytes) => {
      stall.reset();
      return onBytes(bytes);
    });
  } catch (err) {
    if (stall.signal.aborted) {
      return "interrupted";
    }
    throw err;
  } finally {
    stall.stop();
  }
}

export async function getFileSize(filePath: string): Promise<number> {
  try { return (await stat(filePath)).size; }
  catch { return 0; }
}

async function streamToFile(
  filePath: string,
  body: ReadableStream<Uint8Array>,
  append: boolean,
  stall: StallWatchdog,
  onBytes: (bytes: number) => Promise<void>,
): Promise<"written" | "interrupted"> {
  const file = await open(filePath, append ? "a" : "w");
  const reader = body.getReader();
  try {
    for (;;) {
      const read = await stall.bound(reader.read()).catch(() => undefined);
      if (!read) {
        void reader.cancel().catch(() => {});
        return "interrupted";
      }
      if (read.done) {
        return stall.signal.aborted ? "interrupted" : "written";
      }
      const buf = read.value instanceof Uint8Array ? read.value : new Uint8Array(read.value);
      await file.write(buf);
      await onBytes(buf.byteLength);
    }
  } finally {
    await file.close();
  }
}

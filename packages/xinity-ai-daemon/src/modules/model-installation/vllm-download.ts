import { config } from "../../config";
import { rootLogger } from "../../logger";
import { mkdir, open, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { buildRules, selectFiles } from "./file-filter";
import { ensureCacheSpace } from "./cache-eviction";

const log = rootLogger.child({ name: "vllm-download" });

export function hfUrl(pathname: string): string {
  return `${config.hfEndpoint.replace(/\/+$/, "")}${pathname}`;
}

type HfFileEntry = {
  path: string;
  size: number;
  lfs: { size: number; oid?: string } | null;
  oid?: string;
  xetHash?: string;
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
    throw new Error(`${res.status} ${res.statusText}. ${body}. URL: ${url}`, { cause: res.status });
  }
  return res;
}

async function hfFetchJson<T>(url: string, stallMs: number): Promise<T> {
  return withinStall(stallMs, async (signal) => (await hfFetch(url, { signal })).json() as Promise<T>);
}

const DEFAULT_STALL_MS = 60_000;
const CONNECTIONS = 16;
const PART_BYTES = 256 * 1024 ** 2;

type Blob = { etag: string; legacyName?: string; sha256?: string; size: number; paths: string[] };
type Connect = <T>(run: () => Promise<T>) => Promise<T>;
type Transfer = { connect: Connect; abort: AbortController; stallMs: number; partBytes: number };
type OnBytes = (bytes: number) => Promise<void>;

/**
 * Downloads model files into the HuggingFace cache directory, writing the
 * standard blob/snapshot/ref layout that vllm reads on startup. Supports
 * resuming partial downloads via Range headers and .incomplete files.
 */
export async function downloadModel(
  model: string,
  onProgress: (progress: number) => Promise<void>,
  userPatterns: readonly string[] = [],
  { stallMs = DEFAULT_STALL_MS, partBytes = PART_BYTES, source, revision, keep = [model] }: { stallMs?: number; partBytes?: number; source?: FileSource; revision?: string; keep?: readonly string[] } = {},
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

  const snapshotDir = path.join(repoDir, "snapshots", commitHash);
  await mkdir(snapshotDir, { recursive: true });

  const resolveUrl = (filePath: string) => hfUrl(`/${model}/resolve/${commitHash}/${filePath}`);
  const transfer: Transfer = { connect: connectionSlots(CONNECTIONS), abort: new AbortController(), stallMs, partBytes };
  const blobs = await distinctBlobs(files, (file) => transfer.connect(() => fetchEtag(resolveUrl(file.path), stallMs)));
  const blobBytes = sumBytes(blobs.map(({ size }) => size));
  await makeRoomFor(model, blobsDir, blobs, keep);
  let heldBytes = 0;

  const progressOf = (blob: Blob): OnBytes => {
    let counted = 0;
    return async (bytes) => {
      transfer.abort.signal.throwIfAborted();
      const next = Math.min(blob.size, counted + bytes);
      heldBytes += next - counted;
      counted = next;
      await onProgress(heldBytes / blobBytes);
    };
  };
  const finish = async (blob: Blob, onBytes: OnBytes) => {
    for (const filePath of blob.paths) {
      await linkSnapshot(snapshotDir, filePath, path.join(blobsDir, blob.etag));
    }
    await onBytes(blob.size);
  };

  const missing: { blob: Blob; onBytes: OnBytes }[] = [];
  for (const blob of blobs) {
    const onBytes = progressOf(blob);
    // One at a time, in rank 0's own order, so that it has already started on the file it is asked for.
    if (await isCached(blobsDir, blob) || await copyFromSource(source, model, blobsDir, blob, stallMs, onBytes)) {
      await finish(blob, onBytes);
    } else {
      missing.push({ blob, onBytes });
    }
  }
  await settleAll(transfer.abort, missing.map(async ({ blob, onBytes }) => {
    await downloadBlob(resolveUrl(blob.paths[0]!), path.join(blobsDir, blob.etag), blob, transfer, onBytes);
    await finish(blob, onBytes);
  }));

  if (revision === undefined) {
    const refsDir = path.join(repoDir, "refs");
    await mkdir(refsDir, { recursive: true });
    await writeFile(path.join(refsDir, "main"), commitHash);
  }
  log.info({ model }, "Model download complete");
}

async function makeRoomFor(model: string, blobsDir: string, blobs: readonly Blob[], keep: readonly string[]): Promise<void> {
  const missingBytes = await Promise.all(blobs.map(async (blob) =>
    await isCached(blobsDir, blob) ? 0 : Math.max(0, blob.size - (await partialBlobBytes(path.join(blobsDir, blob.etag)) ?? 0))));
  const eviction = await ensureCacheSpace({ requiredBytes: sumBytes(missingBytes), reservedModels: keep });
  if (eviction.evicted.length > 0) {
    log.info(
      { model, evicted: eviction.evicted, freeBefore: eviction.freeBefore, freeAfter: eviction.freeAfter },
      "Evicted stale cache to make room for download",
    );
  }
}

function connectionSlots(limit: number): Connect {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (free > 0) {
      free--;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        free++;
      }
    }
  };
}

// Rejects only once every task has ended, so a retry never meets a leftover writer on the same file.
async function settleAll<T>(abort: AbortController, tasks: Promise<T>[]): Promise<T[]> {
  tasks.forEach((task) => task.catch((err) => abort.abort(err)));
  await Promise.allSettled(tasks);
  return Promise.all(tasks);
}

export function cachedRepoDir(model: string): string {
  return path.join(config.vllm.hfCacheDir, "hub", `models--${model.replace("/", "--")}`);
}

export async function downloadSizeBytes(model: string, userPatterns: readonly string[], revision?: string): Promise<number> {
  const { files } = await listRepoFiles(model, DEFAULT_STALL_MS, revision);
  return sumFileSizes(selectFiles(files, buildRules(files, userPatterns).rules));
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

  const entries = await hfFetchJson<Array<Omit<HfFileEntry, "lfs"> & { type: string; lfs?: HfFileEntry["lfs"] }>>(
    hfUrl(`/api/models/${model}/tree/${commitHash}?recursive=true`),
    stallMs,
  );

  return {
    commitHash,
    files: entries
      .filter((e) => e.type === "file")
      .map((e) => ({ path: e.path, size: e.size, lfs: e.lfs ?? null, oid: e.oid, xetHash: e.xetHash })),
  };
}

async function distinctBlobs(files: readonly HfFileEntry[], etagOf: (file: HfFileEntry) => Promise<string>): Promise<Blob[]> {
  const etags = await Promise.all(files.map((file) => file.lfs?.oid ?? file.oid ?? etagOf(file)));
  const blobs = new Map<string, Blob>();
  files.forEach((file, i) => {
    const etag = etags[i]!;
    const known = blobs.get(etag);
    if (known) {
      known.paths.push(file.path);
    } else {
      blobs.set(etag, { etag, legacyName: file.xetHash, sha256: file.lfs?.oid, size: fileSize(file), paths: [file.path] });
    }
  });
  return [...blobs.values()];
}

async function fetchEtag(resolveUrl: string, stallMs: number): Promise<string> {
  const headRes = await withinStall(stallMs, (signal) => hfFetch(resolveUrl, { method: "HEAD", redirect: "follow", signal }));
  const rawEtag = headRes.headers.get("x-linked-etag") ?? headRes.headers.get("etag");
  if (!rawEtag) {
    throw new Error(`No etag returned for ${resolveUrl}`);
  }
  return cleanEtag(rawEtag);
}

// Files on Xet storage used to be saved under their Xet hash. Links keep those working for older snapshots too.
async function isCached(blobsDir: string, { etag, legacyName }: Blob): Promise<boolean> {
  const blobPath = path.join(blobsDir, etag);
  if (await Bun.file(blobPath).exists()) {
    return true;
  }
  if (!legacyName) {
    return false;
  }
  const legacyPath = path.join(blobsDir, legacyName);
  if (await Bun.file(legacyPath).exists()) {
    await rm(blobPath, { force: true });
    await symlink(legacyName, blobPath);
    return true;
  }
  if (await Bun.file(`${legacyPath}.incomplete`).exists() && !(await Bun.file(`${blobPath}.incomplete`).exists())) {
    await rename(`${legacyPath}.incomplete`, `${blobPath}.incomplete`);
  }
  return false;
}

async function copyFromSource(
  source: FileSource | undefined,
  model: string,
  blobsDir: string,
  { etag, sha256, size }: Blob,
  stallMs: number,
  onBytes: OnBytes,
): Promise<boolean> {
  const blobPath = path.join(blobsDir, etag);
  const incompletePath = `${blobPath}.incomplete`;
  if (!source || !(await source.fetch({ model, etag, sha256, incompletePath, expectedSize: size, stallMs, onBytes }))) {
    return false;
  }
  await rename(incompletePath, blobPath);
  await dropPartials(blobPath);
  return true;
}

async function downloadBlob(resolveUrl: string, blobPath: string, { size }: Blob, transfer: Transfer, onBytes: OnBytes): Promise<void> {
  if (size <= transfer.partBytes || await downloadInParts(resolveUrl, blobPath, size, transfer, onBytes) === "ranges-refused") {
    await transfer.connect(() => downloadWhole(resolveUrl, blobPath, size, transfer, onBytes));
  }
}

async function downloadWhole(resolveUrl: string, blobPath: string, size: number, { abort, stallMs }: Transfer, onBytes: OnBytes): Promise<void> {
  const incompletePath = `${blobPath}.incomplete`;
  await onBytes(await getFileSize(incompletePath));
  await untilComplete(resolveUrl, abort.signal, stallMs, {
    held: () => getFileSize(incompletePath),
    isComplete: (bytes, bodyEnded) => bytes === size && (bytes > 0 || bodyEnded),
    fetchRest: async () => {
      const outcome = await streamResumed(incompletePath, stallMs, onBytes, (fromByte, signal) => fetchBlobFrom(resolveUrl, fromByte, signal));
      if (outcome instanceof Response) {
        throw new Error(`No response body for ${resolveUrl}`, { cause: outcome.status });
      }
      return outcome;
    },
  });
  await rename(incompletePath, blobPath);
}

type RemainingBytes = {
  held: () => number | Promise<number>;
  isComplete: (bytes: number, bodyEnded: boolean) => boolean;
  fetchRest: () => Promise<"written" | "interrupted">;
};

async function untilComplete(resolveUrl: string, stopped: AbortSignal, stallMs: number, { held, isComplete, fetchRest }: RemainingBytes): Promise<void> {
  let attemptsWithoutBytes = 0;
  for (;;) {
    stopped.throwIfAborted();
    const existingBytes = await held();
    if (isComplete(existingBytes, false)) {
      return;
    }
    let failure: unknown;
    const outcome = await fetchRest().catch((err) => {
      if (isRefusal(err)) {
        throw err;
      }
      failure = err;
      return "interrupted" as const;
    });
    // A server that closes the connection early ends the body like a complete one, so only the size tells them apart.
    const bytes = await held();
    if (isComplete(bytes, outcome === "written")) {
      return;
    }
    stopped.throwIfAborted();
    attemptsWithoutBytes = bytes > existingBytes ? 0 : attemptsWithoutBytes + 1;
    if (attemptsWithoutBytes >= ATTEMPTS_WITHOUT_PROGRESS) {
      throw new Error(`Download of ${path.basename(resolveUrl)} got no new data in ${ATTEMPTS_WITHOUT_PROGRESS} attempts in a row`, { cause: failure });
    }
    log.warn({ err: failure, resolveUrl, outcome, bytes }, "Download interrupted, resuming");
    if (failure) {
      await Bun.sleep((stallMs / 60) * 2 ** attemptsWithoutBytes);
    }
  }
}

const PartsHeldSchema = z.object({ partBytes: z.number(), held: z.array(z.number()) });
type PartsHeld = z.infer<typeof PartsHeldSchema>;

const partsPathOf = (blobPath: string) => `${blobPath}.parts`;
const partsHeldPathOf = (blobPath: string) => `${blobPath}.parts.json`;
const sumBytes = (sizes: readonly number[]) => sizes.reduce((sum, bytes) => sum + bytes, 0);

async function readPartsHeld(blobPath: string): Promise<PartsHeld | undefined> {
  if (!(await Bun.file(partsPathOf(blobPath)).exists())) {
    return undefined;
  }
  const saved = await Bun.file(partsHeldPathOf(blobPath)).json().catch(() => undefined);
  return PartsHeldSchema.safeParse(saved).data;
}

async function writePartsHeld(blobPath: string, parts: PartsHeld): Promise<void> {
  const target = partsHeldPathOf(blobPath);
  await writeFile(`${target}.tmp`, JSON.stringify(parts));
  await rename(`${target}.tmp`, target);
}

async function dropPartials(blobPath: string): Promise<void> {
  await rm(`${blobPath}.incomplete`, { force: true });
  await rm(partsPathOf(blobPath), { force: true });
  await rm(partsHeldPathOf(blobPath), { force: true });
}

export async function partialBlobBytes(blobPath: string): Promise<number | undefined> {
  const parts = await readPartsHeld(blobPath);
  if (parts) {
    return sumBytes(parts.held);
  }
  return (await stat(`${blobPath}.incomplete`).catch(() => undefined))?.size;
}

// The parts file is as long as the last byte written, so it must never carry the name of a file that resumes from its length.
async function openParts(blobPath: string, size: number, partBytes: number): Promise<PartsHeld> {
  const known = await readPartsHeld(blobPath);
  if (known) {
    return known;
  }
  const incompletePath = `${blobPath}.incomplete`;
  const incompleteBytes = await getFileSize(incompletePath);
  const begun = incompleteBytes <= size ? incompleteBytes : 0;
  const parts = {
    partBytes,
    held: Array.from({ length: Math.ceil(size / partBytes) }, (_, i) => Math.min(partBytes, Math.max(0, begun - i * partBytes))),
  };
  await writePartsHeld(blobPath, parts);
  if (begun > 0) {
    await rename(incompletePath, partsPathOf(blobPath));
  } else {
    await writeFile(partsPathOf(blobPath), "");
  }
  return parts;
}

const PARTS_SAVE_INTERVAL_MS = 5_000;

async function downloadInParts(resolveUrl: string, blobPath: string, size: number, { connect, abort, stallMs, partBytes }: Transfer, onBytes: OnBytes): Promise<"complete" | "ranges-refused"> {
  const parts = await openParts(blobPath, size, partBytes);
  await onBytes(sumBytes(parts.held));
  const file = await open(partsPathOf(blobPath), "r+");
  let rangesServed = true;
  let savedAt = Date.now();
  let saving: Promise<void> | undefined;

  const save = async () => {
    const held = [...parts.held];
    await file.datasync();
    await writePartsHeld(blobPath, { ...parts, held });
  };
  const saveWhenDue = () => {
    if (saving || Date.now() - savedAt < PARTS_SAVE_INTERVAL_MS) {
      return;
    }
    saving = save().catch((err) => abort.abort(err)).finally(() => {
      savedAt = Date.now();
      saving = undefined;
    });
  };

  const downloadPart = async (i: number) => {
    const start = i * parts.partBytes;
    const length = Math.min(parts.partBytes, size - start);
    await untilComplete(resolveUrl, abort.signal, stallMs, {
      held: () => parts.held[i]!,
      isComplete: (bytes) => bytes === length || !rangesServed,
      fetchRest: async () => {
        const outcome = await streamBody(
          stallMs,
          (signal) => fetchPart(resolveUrl, start + parts.held[i]!, start + length - 1, signal),
          async () => ({
            write: async (bytes) => {
              if (parts.held[i]! + bytes.byteLength > length) {
                throw new Error(`More bytes than requested for ${resolveUrl}`);
              }
              const { bytesWritten } = await file.write(bytes, 0, bytes.byteLength, start + parts.held[i]!);
              parts.held[i]! += bytesWritten;
              if (bytesWritten < bytes.byteLength) {
                throw new Error(`Only ${bytesWritten} of ${bytes.byteLength} bytes could be written to ${blobPath}`);
              }
              saveWhenDue();
            },
            close: async () => {},
          }),
          onBytes,
        );
        if (outcome instanceof Response) {
          rangesServed = false;
          return "interrupted";
        }
        return outcome;
      },
    });
  };

  try {
    await settleAll(abort, parts.held.map((_, i) => connect(() => downloadPart(i))));
    await saving;
  } catch (err) {
    await saving;
    await save().catch((saveErr) => log.warn({ err: saveErr, blobPath }, "Could not save the progress of a download"));
    throw err;
  } finally {
    await file.close();
  }
  if (!rangesServed) {
    log.warn({ resolveUrl }, "Server does not serve parts of a file, downloading it whole");
    await dropPartials(blobPath);
    return "ranges-refused";
  }
  await rename(partsPathOf(blobPath), blobPath);
  await dropPartials(blobPath);
  return "complete";
}

function isRefusal(err: unknown): boolean {
  const status = err instanceof Error ? err.cause : undefined;
  return typeof status === "number" && status < 500 && status !== 429;
}

async function fetchPart(resolveUrl: string, firstByte: number, lastByte: number, signal: AbortSignal): Promise<Response> {
  const response = await hfFetch(resolveUrl, { headers: { Range: `bytes=${firstByte}-${lastByte}` }, redirect: "follow", signal });
  if (response.status === 206) {
    return response;
  }
  await response.body?.cancel();
  return new Response(null, { status: 416 });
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

type Sink = { write: (bytes: Uint8Array) => Promise<void>; close: () => Promise<void> };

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
  return streamBody(stallMs, (signal) => request(existingBytes, signal), async (response) => {
    const file = await open(incompletePath, existingBytes > 0 && response.status === 206 ? "a" : "w");
    return {
      write: async (bytes) => {
        await file.write(bytes);
      },
      close: () => file.close(),
    };
  }, onBytes);
}

async function streamBody(
  stallMs: number,
  request: (signal: AbortSignal) => Promise<Response>,
  openSink: (response: Response) => Promise<Sink>,
  onBytes: (bytes: number) => Promise<void>,
): Promise<"written" | "interrupted" | Response> {
  const stall = stallWatchdog(stallMs);
  try {
    const response = await stall.bound(request(stall.signal));
    if (!response.ok || !response.body) {
      return response;
    }
    return await drain(response.body, await openSink(response), stall, onBytes);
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

async function drain(
  body: ReadableStream<Uint8Array>,
  sink: Sink,
  stall: StallWatchdog,
  onBytes: (bytes: number) => Promise<void>,
): Promise<"written" | "interrupted"> {
  const reader = body.getReader();
  try {
    for (;;) {
      const read = await stall.bound(reader.read()).catch(() => undefined);
      if (!read) {
        return "interrupted";
      }
      if (read.done) {
        return stall.signal.aborted ? "interrupted" : "written";
      }
      const buf = read.value instanceof Uint8Array ? read.value : new Uint8Array(read.value);
      await sink.write(buf);
      stall.reset();
      await onBytes(buf.byteLength);
    }
  } finally {
    void reader.cancel().catch(() => {});
    await sink.close();
  }
}

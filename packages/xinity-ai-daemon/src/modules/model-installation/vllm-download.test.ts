import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import { mockDaemonConfig } from "../../mock-config";
import type { FileSource } from "./vllm-download";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Mock env before importing module under test
const testCacheDir = path.join(os.tmpdir(), `hf-download-test-${Date.now()}`);

mock.module("../../config", () => ({ config: mockDaemonConfig({ VLLM_HF_CACHE_DIR: testCacheDir }) }));

mock.module("../../logger", () => ({
  rootLogger: {
    child: () => ({
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    }),
  },
}));

const { downloadModel, hfUrl, largestWeightFileBytes, streamResumed } = await import("./vllm-download");
const { config } = await import("../../config");

describe("hfUrl", () => {
  test("keeps a mirror's path prefix and drops its trailing slash", () => {
    const configured = config.hfEndpoint;
    config.hfEndpoint = "https://repo.example/artifactory/api/huggingfaceml/hf/";
    try {
      expect(hfUrl("/api/models/org/model")).toBe(
        "https://repo.example/artifactory/api/huggingfaceml/hf/api/models/org/model",
      );
    } finally {
      config.hfEndpoint = configured;
    }
  });
});

// ---------------------------------------------------------------------------
// These tests hit the real HuggingFace API. They use a tiny public model
// to keep download times minimal. Skipped by default because they need
// network; un-skip to validate downloading on demand.
// ---------------------------------------------------------------------------

const TINY_MODEL = "hf-internal-testing/tiny-random-gpt2";

describe.skip("downloadModel (integration, real HF API)", () => {
  beforeEach(() => {
    fs.mkdirSync(testCacheDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testCacheDir, { recursive: true, force: true });
  });

  test("downloads a tiny model and reports progress", async () => {
    const progressValues: number[] = [];
    await downloadModel(TINY_MODEL, async (progress) => {
      progressValues.push(progress);
    });

    // Progress should start > 0 and end at 1
    expect(progressValues.length).toBeGreaterThan(0);
    expect(progressValues[progressValues.length - 1]).toBeCloseTo(1, 1);

    // Progress should be monotonically increasing
    for (let i = 1; i < progressValues.length; i++) {
      expect(progressValues[i]!).toBeGreaterThanOrEqual(progressValues[i - 1]!);
    }

    // Cache structure should exist
    const repoDir = path.join(testCacheDir, "hub", `models--${TINY_MODEL.replace("/", "--")}`);
    expect(fs.existsSync(path.join(repoDir, "blobs"))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, "refs", "main"))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, "snapshots"))).toBe(true);

    // refs/main should contain a commit hash (40 hex chars)
    const commitHash = fs.readFileSync(path.join(repoDir, "refs", "main"), "utf-8");
    expect(commitHash).toMatch(/^[a-f0-9]{40}$/);

    // Snapshots should contain symlinks to blobs
    const snapshotDir = path.join(repoDir, "snapshots", commitHash);
    expect(fs.existsSync(snapshotDir)).toBe(true);
    const snapshotFiles = fs.readdirSync(snapshotDir);
    expect(snapshotFiles.length).toBeGreaterThan(0);

    // Each snapshot file should be a symlink pointing to blobs
    for (const file of snapshotFiles) {
      const filePath = path.join(snapshotDir, file);
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(filePath);
        expect(target).toContain("blobs");
        // The blob target should actually exist
        const resolved = path.resolve(snapshotDir, target);
        expect(fs.existsSync(resolved)).toBe(true);
      }
    }
  }, 30_000);

  test("second download is a no-op (files already cached)", async () => {
    // First download
    await downloadModel(TINY_MODEL, async () => {});

    // Second download should skip everything
    const progressValues: number[] = [];
    await downloadModel(TINY_MODEL, async (progress) => {
      progressValues.push(progress);
    });

    // Progress should still reach 1, but via cache-skip jumps
    expect(progressValues[progressValues.length - 1]).toBeCloseTo(1, 1);
  }, 30_000);

  test("resume works after partial download", async () => {
    // First, do a full download to discover the cache structure
    await downloadModel(TINY_MODEL, async () => {});

    const repoDir = path.join(testCacheDir, "hub", `models--${TINY_MODEL.replace("/", "--")}`);
    const blobsDir = path.join(repoDir, "blobs");
    const blobs = fs.readdirSync(blobsDir);

    // Find the largest blob to simulate a partial download
    let largestBlob = "";
    let largestSize = 0;
    for (const blob of blobs) {
      const size = fs.statSync(path.join(blobsDir, blob)).size;
      if (size > largestSize) {
        largestSize = size;
        largestBlob = blob;
      }
    }

    if (largestSize < 10) {
      // All files too small to meaningfully test resume, skip
      return;
    }

    // Simulate a partial download: truncate the largest blob and rename to .incomplete
    const blobPath = path.join(blobsDir, largestBlob);
    const incompletePath = `${blobPath}.incomplete`;
    const partialSize = Math.floor(largestSize / 2);

    const fullData = fs.readFileSync(blobPath);
    fs.unlinkSync(blobPath); // Remove the complete blob
    fs.writeFileSync(incompletePath, fullData.subarray(0, partialSize));

    // Re-download should resume and complete
    await downloadModel(TINY_MODEL, async () => {});

    // The blob should be fully restored
    expect(fs.existsSync(blobPath)).toBe(true);
    expect(fs.existsSync(incompletePath)).toBe(false);
    const restoredSize = fs.statSync(blobPath).size;
    expect(restoredSize).toBe(largestSize);
  }, 30_000);
});

describe("downloadModel revisions", () => {
  const model = "test/pinned";
  const repo = path.join(testCacheDir, "hub", "models--test--pinned");
  const mainRef = path.join(repo, "refs", "main");
  const head = "a".repeat(40);
  const pin = "b".repeat(40);
  const api = `https://huggingface.co/api/models/${model}`;
  const snapshot = (sha: string) => path.join(repo, "snapshots", sha, "config.json");
  const requests: string[] = [];

  function fakeHub() {
    requests.length = 0;
    return spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (url === api) return Response.json({ sha: head });
      for (const sha of [head, pin]) {
        if (url === `${api}/tree/${sha}?recursive=true`) {
          return Response.json([{ type: "file", path: "config.json", size: sha.length }]);
        }
        if (url === `https://huggingface.co/${model}/resolve/${sha}/config.json`) {
          return new Response(init?.method === "HEAD" ? null : sha, { headers: { etag: sha } });
        }
      }
      return new Response("unknown commit", { status: 404 });
    }) as typeof fetch);
  }

  afterEach(() => {
    fs.rmSync(testCacheDir, { recursive: true, force: true });
  });

  test("keeps a pinned snapshot separate from main and never resolves the head for a pin", async () => {
    const hub = fakeHub();
    try {
      await downloadModel(model, async () => {});
      expect(fs.readFileSync(mainRef, "utf8")).toBe(head);
      requests.length = 0;
      await downloadModel(model, async () => {}, [], { revision: pin });
      const resolve = `https://huggingface.co/${model}/resolve/${pin}/config.json`;
      expect(requests).toEqual([`GET ${api}/tree/${pin}?recursive=true`, `HEAD ${resolve}`, `GET ${resolve}`]);
      expect(fs.readFileSync(snapshot(pin), "utf8")).toBe(pin);
      expect(fs.readFileSync(snapshot(head), "utf8")).toBe(head);
      expect(fs.readFileSync(mainRef, "utf8")).toBe(head);
    } finally {
      hub.mockRestore();
    }
  });

  test("neither creates refs/main nor falls back to main for an unavailable commit", async () => {
    const hub = fakeHub();
    try {
      await downloadModel(model, async () => {}, [], { revision: pin });
      expect(fs.existsSync(mainRef)).toBe(false);
      const missing = "c".repeat(40);
      requests.length = 0;
      await expect(downloadModel(model, async () => {}, [], { revision: missing })).rejects.toThrow("unknown commit");
      expect(requests).toEqual([`GET ${api}/tree/${missing}?recursive=true`]);
      expect(fs.existsSync(mainRef)).toBe(false);
    } finally {
      hub.mockRestore();
    }
  });
});

describe("downloadModel resume edge cases", () => {
  const model = "test/model";
  const commitHash = "a".repeat(40);
  const blobsDir = path.join(testCacheDir, "hub", `models--${model.replace("/", "--")}`, "blobs");
  const blobPath = (file: string) => path.join(blobsDir, `etag-${file}`);
  const incompletePath = (file: string) => `${blobPath(file)}.incomplete`;
  const contents = new TextEncoder().encode("0123456789");

  beforeEach(() => {
    fs.mkdirSync(blobsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testCacheDir, { recursive: true, force: true });
  });

  /** Serves `files` from a mocked Hugging Face; `respond` may override the answer to the nth GET of a file. */
  async function downloadFrom(
    files: Record<string, Uint8Array>,
    respond: (file: string, attempt: number, init?: RequestInit) => Response | Promise<Response> | undefined = () => undefined,
    { stallMs, source }: { stallMs?: number; source?: FileSource } = {},
  ) {
    const gets: { file: string; headers: RequestInit["headers"] }[] = [];
    const progress: number[] = [];
    const resolvePrefix = `https://huggingface.co/${model}/resolve/${commitHash}/`;

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === `https://huggingface.co/api/models/${model}`) {
        return Response.json({ sha: commitHash });
      }
      if (url === `https://huggingface.co/api/models/${model}/tree/${commitHash}?recursive=true`) {
        return Response.json(Object.entries(files).map(([file, bytes]) => ({ type: "file", path: file, size: bytes.byteLength })));
      }
      const file = url.startsWith(resolvePrefix) ? url.slice(resolvePrefix.length) : undefined;
      if (file === undefined || !(file in files)) {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      if (init?.method === "HEAD") {
        return new Response(null, { headers: { etag: `"etag-${file}"` } });
      }
      gets.push({ file, headers: init?.headers ?? {} });
      const attempt = gets.filter((g) => g.file === file).length;
      return respond(file, attempt, init) ?? new Response(files[file]);
    }) as typeof fetch);

    try {
      await downloadModel(model, async (value) => {
        progress.push(value);
      }, [], { stallMs, source });
    } finally {
      fetchSpy.mockRestore();
    }
    return { gets, progress };
  }

  test("retries from scratch when an oversized .incomplete file gets a 416", async () => {
    const staleContents = new TextEncoder().encode("01234567890");
    fs.writeFileSync(incompletePath("model.safetensors"), staleContents);

    const { gets, progress } = await downloadFrom({ "model.safetensors": contents }, (_file, attempt) =>
      attempt === 1 ? new Response(null, { status: 416 }) : undefined,
    );

    expect(gets).toHaveLength(2);
    expect(gets[0]?.headers).toEqual(expect.objectContaining({ Range: `bytes=${staleContents.byteLength}-` }));
    expect(gets[1]?.headers).not.toEqual(expect.objectContaining({ Range: expect.any(String) }));
    expect(progress.at(-1)).toBe(1);
    expect(fs.existsSync(incompletePath("model.safetensors"))).toBe(false);
    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
  });

  test("downloads an empty file that has no partial download yet", async () => {
    const { gets, progress } = await downloadFrom({ "model.safetensors": contents, "empty.txt": new Uint8Array(0) });

    expect(gets.map((g) => g.file)).toContain("empty.txt");
    expect(fs.statSync(blobPath("empty.txt")).size).toBe(0);
    expect(progress.at(-1)).toBe(1);
  });

  test("moves an .incomplete file that is already full size into place without fetching it", async () => {
    fs.writeFileSync(incompletePath("model.safetensors"), contents);

    const { gets, progress } = await downloadFrom({ "model.safetensors": contents });

    expect(gets).toHaveLength(0);
    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
    expect(progress.at(-1)).toBe(1);
  });

  const hangingAfter = (bytes: Uint8Array) => new Response(new ReadableStream({ start: (controller) => controller.enqueue(bytes) }));

  test("resumes a download whose connection stops sending without closing", async () => {
    const { gets, progress } = await downloadFrom(
      { "model.safetensors": contents },
      (_file, attempt) => (attempt === 1 ? hangingAfter(contents.subarray(0, 4)) : new Response(contents.subarray(4), { status: 206 })),
      { stallMs: 50 },
    );

    expect(gets).toHaveLength(2);
    expect(gets[1]?.headers).toEqual(expect.objectContaining({ Range: "bytes=4-" }));
    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
    expect(progress.at(-1)).toBe(1);
  });

  test("gives up on a file that stalls without sending anything, rather than waiting forever", async () => {
    const attempt = downloadFrom({ "model.safetensors": contents }, () => hangingAfter(new Uint8Array(0)), { stallMs: 50 });
    await expect(attempt).rejects.toThrow("Download of model.safetensors got no new data in 5 attempts in a row");
    expect(fs.existsSync(blobPath("model.safetensors"))).toBe(false);
  });

  test("resumes a download whose server closes the connection before the body is complete", async () => {
    const realFetch = fetch;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data: (socket, request) => {
          const from = Number(/range: bytes=(\d+)-/i.exec(request.toString())?.[1] ?? 0);
          socket.write(`HTTP/1.1 ${from > 0 ? "206 Partial Content" : "200 OK"}\r\ncontent-length: ${contents.byteLength - from}\r\n\r\n`);
          socket.write(contents.subarray(from, from + 4));
          setTimeout(() => socket.end(), 20);
        },
      },
    });
    try {
      const { gets } = await downloadFrom({ "model.safetensors": contents }, (_file, _attempt, init) =>
        realFetch(`http://127.0.0.1:${server.port}/blob`, init),
      );

      expect(gets.map((g) => (g.headers as Record<string, string>).Range)).toEqual([undefined, "bytes=4-", "bytes=8-"]);
      expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
    } finally {
      server.stop(true);
    }
  });

  test("never takes a body longer than the listed size as the file", async () => {
    const { progress } = await downloadFrom({ "model.safetensors": contents }, (_file, attempt) =>
      attempt === 1 ? new Response(new TextEncoder().encode("0123456789X")) : attempt === 2 ? new Response(null, { status: 416 }) : undefined,
    );

    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
    expect(progress.at(-1)).toBe(1);
  });

  test("gives up on a request that ignores the stall and never answers", async () => {
    const neverAnswered = () => new Promise<Response>(() => {});

    expect(await streamResumed(incompletePath("model.safetensors"), 50, async () => {}, neverAnswered)).toBe("interrupted");
  });

  test("gives up on a body read that never settles, even when cancelled", async () => {
    const body = { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) };
    const stuckBody = async () => ({ ok: true, status: 200, body }) as unknown as Response;

    expect(await streamResumed(incompletePath("model.safetensors"), 50, async () => {}, stuckBody)).toBe("interrupted");
  });

  test("gives up on a Hugging Face API call that never answers", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => new Promise<Response>(() => {})) as unknown as typeof fetch);
    try {
      await expect(downloadModel(model, async () => {}, [], { stallMs: 50 })).rejects.toThrow("Nothing received for 0.05s");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("counts the bytes already on disk when a download resumes", async () => {
    fs.writeFileSync(incompletePath("model.safetensors"), contents.subarray(0, 4));

    const { gets, progress } = await downloadFrom({ "model.safetensors": contents }, () =>
      new Response(contents.subarray(4), { status: 206 }),
    );

    expect(gets[0]?.headers).toEqual(expect.objectContaining({ Range: "bytes=4-" }));
    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
    expect(progress.at(-1)).toBe(1);
  });
  test("takes a file from the source tried first, without asking HuggingFace for it", async () => {
    const source: FileSource = { name: "elsewhere", fetch: async ({ incompletePath }) => {
      fs.writeFileSync(incompletePath, contents);
      return true;
    } };
    const { gets, progress } = await downloadFrom({ "model.safetensors": contents }, undefined, { source });

    expect(gets).toHaveLength(0);
    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
    expect(progress.at(-1)).toBe(1);
  });

  test("downloads a file from HuggingFace when the source tried first declines it", async () => {
    const { gets } = await downloadFrom({ "model.safetensors": contents }, undefined, { source: { name: "elsewhere", fetch: async () => false } });

    expect(gets).toHaveLength(1);
    expect(new Uint8Array(fs.readFileSync(blobPath("model.safetensors")))).toEqual(contents);
  });
});

describe("largestWeightFileBytes", () => {
  const model = "test/sharded";
  const commitHash = "b".repeat(40);
  const snapshotDir = path.join(testCacheDir, "hub", `models--${model.replace("/", "--")}`, "snapshots", commitHash);

  afterEach(() => {
    fs.rmSync(testCacheDir, { recursive: true, force: true });
  });

  test("takes the largest weight file the repository lists, whatever is cached so far", async () => {
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.writeFileSync(path.join(snapshotDir, "model-00001.safetensors"), new Uint8Array(10));
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url.endsWith(`/api/models/${model}`)) {
        return Response.json({ sha: commitHash });
      }
      return Response.json([
        { type: "file", path: "model-00001.safetensors", size: 10 },
        { type: "file", path: "model-00002.safetensors", size: 0, lfs: { size: 70 } },
        { type: "file", path: "tokenizer.json", size: 900 },
      ]);
    }) as typeof fetch);
    try {
      expect(await largestWeightFileBytes(model)).toBe(70);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("falls back to the cached snapshot when the repository cannot be reached", async () => {
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.mkdirSync(path.join(testCacheDir, "hub", `models--${model.replace("/", "--")}`, "refs"), { recursive: true });
    fs.writeFileSync(path.join(testCacheDir, "hub", `models--${model.replace("/", "--")}`, "refs", "main"), commitHash);
    fs.writeFileSync(path.join(snapshotDir, "model-00001.safetensors"), new Uint8Array(30));
    fs.writeFileSync(path.join(snapshotDir, "tokenizer.json"), new Uint8Array(90));
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    try {
      expect(await largestWeightFileBytes(model)).toBe(30);
      const pin = "c".repeat(40);
      expect(await largestWeightFileBytes(model, pin)).toBe(0);
      const pinnedDir = path.join(snapshotDir, "..", pin, "shards");
      fs.mkdirSync(pinnedDir, { recursive: true });
      fs.writeFileSync(path.join(pinnedDir, "model.safetensors"), new Uint8Array(42));
      expect(await largestWeightFileBytes(model, pin)).toBe(42);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("lists weights at the pinned commit directly", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json([
      { type: "file", path: "model.safetensors", size: 50 },
    ]));
    try {
      expect(await largestWeightFileBytes(model, commitHash)).toBe(50);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0]![0]).toBe(`https://huggingface.co/api/models/${model}/tree/${commitHash}?recursive=true`);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("downloadModel in parts", () => {
  const model = "test/parts";
  const sha = "a".repeat(40);
  const blobsDir = path.join(testCacheDir, "hub", "models--test--parts", "blobs");
  const snapshot = (file: string) => path.join(testCacheDir, "hub", "models--test--parts", "snapshots", sha, file);
  const contents = new TextEncoder().encode("0123456789");
  const partBytes = 4;

  beforeEach(() => {
    fs.mkdirSync(blobsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testCacheDir, { recursive: true, force: true });
  });

  type Served = { etag: string; xetHash?: string };

  async function download(
    files: Record<string, Served>,
    respond: (range: string | undefined, file: string) => Response | Promise<Response> | undefined = () => undefined,
  ) {
    const requests: string[] = [];
    const progress: number[] = [];
    const hub = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url.includes("/tree/")) {
        return Response.json(Object.entries(files).map(([file, { etag, xetHash }]) => ({
          type: "file", path: file, size: contents.byteLength, oid: "pointer", lfs: { oid: etag, size: contents.byteLength }, xetHash,
        })));
      }
      const file = url.split(`/resolve/${sha}/`)[1]!;
      const range = new Headers(init?.headers).get("range") ?? undefined;
      requests.push(`${init?.method ?? "GET"} ${file} ${range}`);
      const answer = respond(range, file);
      if (answer) {
        return answer;
      }
      const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "") ?? [];
      return from === undefined
        ? new Response(contents)
        : new Response(contents.slice(Number(from), to ? Number(to) + 1 : undefined), { status: 206 });
    }) as typeof fetch);
    const outcome = await downloadModel(model, async (value) => {
      progress.push(value);
    }, [], { stallMs: 200, partBytes, revision: sha }).then(() => undefined, (err: Error) => err);
    hub.mockRestore();
    return { requests, progress, outcome };
  }

  const read = (file: string) => fs.readFileSync(file, "utf8");

  test("assembles a file from its parts and leaves only the blob behind", async () => {
    const { requests, progress, outcome } = await download({ "model.safetensors": { etag: "sha" } });

    expect(outcome).toBeUndefined();
    expect(requests.toSorted()).toEqual([
      "GET model.safetensors bytes=0-3", "GET model.safetensors bytes=4-7", "GET model.safetensors bytes=8-9",
    ]);
    expect(read(snapshot("model.safetensors"))).toBe("0123456789");
    expect(fs.readdirSync(blobsDir)).toEqual(["sha"]);
    expect(progress).toEqual(progress.toSorted((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
  });

  test("resumes every part from the bytes it already holds", async () => {
    fs.writeFileSync(path.join(blobsDir, "sha.parts"), "012345");
    fs.writeFileSync(path.join(blobsDir, "sha.parts.json"), JSON.stringify({ partBytes, held: [4, 2, 0] }));
    const { requests } = await download({ "model.safetensors": { etag: "sha" } });

    expect(requests.toSorted()).toEqual(["GET model.safetensors bytes=6-7", "GET model.safetensors bytes=8-9"]);
    expect(read(snapshot("model.safetensors"))).toBe("0123456789");
  });

  test("continues a file that was begun from its start", async () => {
    fs.writeFileSync(path.join(blobsDir, "sha.incomplete"), "01234");
    const { requests } = await download({ "model.safetensors": { etag: "sha" } });

    expect(requests.toSorted()).toEqual(["GET model.safetensors bytes=5-7", "GET model.safetensors bytes=8-9"]);
    expect(read(snapshot("model.safetensors"))).toBe("0123456789");
    expect(fs.readdirSync(blobsDir)).toEqual(["sha"]);
  });

  test("downloads the file whole from a server that ignores ranges", async () => {
    const { outcome } = await download({ "model.safetensors": { etag: "sha" } }, () => new Response(contents));

    expect(outcome).toBeUndefined();
    expect(read(snapshot("model.safetensors"))).toBe("0123456789");
    expect(fs.readdirSync(blobsDir)).toEqual(["sha"]);
  });

  test("retries a part after a server error", async () => {
    let failed = false;
    const { outcome } = await download({ "model.safetensors": { etag: "sha" } }, (range) => {
      if (range !== "bytes=4-7" || failed) {
        return undefined;
      }
      failed = true;
      return new Response("busy", { status: 503 });
    });

    expect(outcome).toBeUndefined();
    expect(read(snapshot("model.safetensors"))).toBe("0123456789");
  });

  test("has stopped writing by the time a refused download rejects", async () => {
    const slow = () => new Response(new ReadableStream({
      async pull(controller) {
        await Bun.sleep(10);
        controller.enqueue(new Uint8Array(1));
      },
    }), { status: 206 });
    const { outcome } = await download({ "a.safetensors": { etag: "sha-a" }, "b.safetensors": { etag: "sha-b" } }, (range, file) =>
      file === "a.safetensors" ? new Response("gated", { status: 403 }) : slow());
    const sizes = () => fs.readdirSync(blobsDir).map((name) => fs.readFileSync(path.join(blobsDir, name), "hex"));
    const atRejection = sizes();
    await Bun.sleep(50);

    expect(outcome?.message).toContain("gated");
    expect(sizes()).toEqual(atRejection);
  });

  test("downloads content that two files share once", async () => {
    const { requests } = await download({ "a.safetensors": { etag: "sha" }, "b.safetensors": { etag: "sha" } });

    expect(requests).toHaveLength(3);
    expect(read(snapshot("a.safetensors"))).toBe("0123456789");
    expect(read(snapshot("b.safetensors"))).toBe("0123456789");
  });

  test("keeps using a file saved under its Xet hash", async () => {
    fs.writeFileSync(path.join(blobsDir, "xet"), contents);
    const { requests, progress } = await download({ "model.safetensors": { etag: "sha", xetHash: "xet" } });

    expect(requests).toEqual([]);
    expect(read(snapshot("model.safetensors"))).toBe("0123456789");
    expect(read(path.join(blobsDir, "xet"))).toBe("0123456789");
    expect(progress.at(-1)).toBe(1);
  });
});

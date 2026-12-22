import { describe, test, expect, mock, jest, beforeEach } from "bun:test";
import { drizzle, inferenceCallT, type ApiCallInputMessage } from "common-db";
import { jsonDigest } from "common-env";

const db = drizzle.mock();
/** drizzle.mock() has no client to begin a transaction on, so run the body inline. */
(db as unknown as { transaction: unknown }).transaction = async (run: (tx: typeof db) => unknown) => run(db);

type CapturedQuery = { sql: string; params: unknown[] };
const capturedQueries: CapturedQuery[] = [];

let messageRows: Array<{ id: string; sha256: string }> = [];
let mediaRows: Array<{ id: string; sha256: string }> = [];

const preparedProto = Object.getPrototypeOf(db.select().from(inferenceCallT).prepare("_spy"));
jest.spyOn(preparedProto, "execute").mockImplementation(async function (this: { queryString: string; params: unknown[] }) {
  capturedQueries.push({ sql: this.queryString, params: this.params });
  if (this.queryString.includes("\"media_object\"")) {
    return mediaRows;
  }
  return this.queryString.includes("chat_message") ? messageRows : [];
});

mock.module("./db", () => ({ getDB: () => db }));

const { recordInferenceCalls } = await import("./inference-call-store");

/** Matches the quoted identifier, so `inference_call` does not also match its message table. */
const insertsInto = (table: string) =>
  capturedQueries.filter((q) => /^\s*insert/i.test(q.sql) && q.sql.includes(`"${table}"`));
const messageInsert = () => insertsInto("inference_call_message")[0];

/** Distinct per test, since the digest cache is module-level. */
let orgCounter = 0;
function freshOrg(): string {
  orgCounter += 1;
  return `infcall-org-${orgCounter}`;
}

const user = (content: string) => ({ role: "user", content }) as ApiCallInputMessage;
const assistant = (content: string) => ({ role: "assistant", content }) as ApiCallInputMessage;

/** Every message the batch will resolve, in the order the store asks for them per org. */
function resolveTo(...messages: ApiCallInputMessage[]) {
  messageRows = messages.map((message, index) => ({ id: `msg-${index}`, sha256: jsonDigest(message) }));
}

function call(orgId: string, overrides: Record<string, unknown> = {}) {
  return {
    organizationId: orgId,
    apiKeyId: "key-1",
    applicationId: "app-1",
    endpoint: "chat_completions" as const,
    servedModel: "engine-model",
    publicSpecifier: "public-model",
    durationMs: 120,
    inputMessages: [user("Hi")],
    outputMessages: [assistant("Hello")],
    ...overrides,
  };
}

beforeEach(() => {
  capturedQueries.length = 0;
  messageRows = [];
  mediaRows = [];
});

describe("recordInferenceCalls", () => {
  test("numbers each call's conversation from zero and marks which end it came from", async () => {
    const orgId = freshOrg();
    const input = [user("u1"), assistant("a1"), user("u2")];
    const output = [assistant("a2")];
    resolveTo(...input, ...output);

    await recordInferenceCalls([call(orgId, { inputMessages: input, outputMessages: output })]);

    const params = messageInsert()?.params ?? [];
    expect(params.filter((p) => p === "input")).toHaveLength(3);
    expect(params.filter((p) => p === "output")).toHaveLength(1);
    // The reply continues the input's numbering rather than restarting, which would collide
    // with it on the (call_id, seq) key.
    expect(params.filter((p) => typeof p === "number")).toEqual([0, 1, 2, 3]);
  });

  test("writes the whole batch in one insert per table", async () => {
    const orgId = freshOrg();
    resolveTo(user("Hi"), assistant("Hello"));

    await recordInferenceCalls([call(orgId), call(orgId)]);

    expect(insertsInto("inference_call")).toHaveLength(1);
    expect(insertsInto("inference_call_message")).toHaveLength(1);
  });

  test("resolves each organization's messages separately, since the corpus is org-scoped", async () => {
    const orgA = freshOrg();
    const orgB = freshOrg();
    resolveTo(user("Hi"), assistant("Hello"));

    await recordInferenceCalls([call(orgA), call(orgB)]);

    expect(insertsInto("chat_message")).toHaveLength(2);
  });

  test("uses an id a caller reserved, so a row can be pointed at before it exists", async () => {
    const reserved = "77777777-7777-4777-8777-777777777777";
    resolveTo(user("Hi"), assistant("Hello"));

    const [id] = await recordInferenceCalls([call(freshOrg(), { id: reserved })]);

    expect(id).toBe(reserved);
    expect(insertsInto("inference_call")[0]?.params).toContain(reserved);
  });

  test("writes a header and nothing else for a surface that carries no messages", async () => {
    await recordInferenceCalls([
      call(freshOrg(), { endpoint: "embeddings", inputMessages: [], outputMessages: [] }),
    ]);

    expect(capturedQueries).toHaveLength(1);
    expect(messageInsert()).toBeUndefined();
  });

  test("defaults absent metadata to an empty object", async () => {
    await recordInferenceCalls([call(freshOrg(), { inputMessages: [], outputMessages: [] })]);

    expect(capturedQueries[0]?.params).toContain("{}");
  });

  test("links the media a call produced in the order the model returned it", async () => {
    mediaRows = [{ id: "media-b", sha256: "bbbb" }, { id: "media-a", sha256: "aaaa" }];

    await recordInferenceCalls([call(freshOrg(), { inputMessages: [], outputMessages: [], outputMediaDigests: ["aaaa", "bbbb"] })]);

    const params = insertsInto("inference_call_media")[0]?.params ?? [];
    expect(params.filter((p) => typeof p === "string" && p.startsWith("media-"))).toEqual(["media-a", "media-b"]);
    expect(params.filter((p) => typeof p === "number")).toEqual([0, 1]);
  });

  test("logs a call without the media whose upload failed, keeping the rest", async () => {
    mediaRows = [{ id: "media-b", sha256: "bbbb" }];

    await recordInferenceCalls([call(freshOrg(), { inputMessages: [], outputMessages: [], outputMediaDigests: ["aaaa", "bbbb"] })]);

    expect(insertsInto("inference_call")).toHaveLength(1);
    const params = insertsInto("inference_call_media")[0]?.params ?? [];
    expect(params.filter((p) => typeof p === "string" && p.startsWith("media-"))).toEqual(["media-b"]);
  });

  test("writes an image call's settings next to it, and none for other calls", async () => {
    resolveTo(user("Hi"), assistant("Hello"));
    const reserved = "88888888-8888-4888-8888-888888888888";

    await recordInferenceCalls([
      call(freshOrg(), { id: reserved, endpoint: "images_generations", inputMessages: [], outputMessages: [], imageRequestParams: { seed: 7 } }),
      call(freshOrg()),
    ]);

    const params = insertsInto("inference_call_image")[0]?.params ?? [];
    expect(params).toEqual([reserved, JSON.stringify({ seed: 7 })]);
  });

  test("keeps every statement under the driver's limit of 65,534 parameters, however long the conversation", async () => {
    const orgId = freshOrg();
    const input = Array.from({ length: 20_000 }, (_, index) => user(`m${index}`));
    resolveTo(...input, assistant("Hello"));

    await recordInferenceCalls([call(orgId, { inputMessages: input })]);

    expect(Math.max(...capturedQueries.map((q) => q.params.length))).toBeLessThan(65_534);
    expect(insertsInto("inference_call_message").flatMap((q) => q.params).filter((p) => p === "input")).toHaveLength(20_000);
  });

  test("touches the database not at all for an empty batch", async () => {
    expect(await recordInferenceCalls([])).toEqual([]);
    expect(capturedQueries).toHaveLength(0);
  });
});

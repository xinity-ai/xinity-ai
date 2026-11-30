import { describe, test, expect, mock, jest, beforeEach } from "bun:test";

const insertMock = jest.fn();
const dbMock = {
  insert: () => ({
    values: insertMock,
  }),
};

mock.module("./db", () => ({
  getDB: () => dbMock,
}));

const { recordUsageEvent, flushUsageEvents } = await import("./usageRecorder");

function rowRejection() {
  return new Error("Failed query", { cause: Object.assign(new Error("invalid input"), { code: "22P02" }) });
}

function sampleRecord(index: number) {
  return {
    organizationId: "org-1",
    applicationId: "app-1",
    apiKeyId: "key-1",
    model: `model-${index}`,
    inputTokens: 10 + index,
    outputTokens: 20 + index,
    duration: 100 + index,
    logged: true,
    nodeId: `node-${index}`,
    credentialId: null,
    success: true,
    modelType: "chat" as const,
  };
}

describe("usageRecorder", () => {
  beforeEach(() => {
    insertMock.mockReset();
  });

  test("buffers records and flushes in a batch on flushUsageEvents", async () => {
    insertMock.mockResolvedValue(undefined);

    recordUsageEvent(sampleRecord(1));
    recordUsageEvent(sampleRecord(2));

    // Not flushed yet
    expect(insertMock).not.toHaveBeenCalled();

    await flushUsageEvents();

    expect(insertMock).toHaveBeenCalledTimes(1);
    const [batch] = insertMock.mock.calls[0] as [any[]];
    expect(batch.length).toBe(2);
    expect(batch[0].model).toBe("model-1");
    expect(batch[1].model).toBe("model-2");
  });

  test("auto-flushes when batch size reaches 50", async () => {
    insertMock.mockResolvedValue(undefined);

    for (let i = 0; i < 49; i++) {
      recordUsageEvent(sampleRecord(i));
    }
    expect(insertMock).not.toHaveBeenCalled();

    recordUsageEvent(sampleRecord(49)); // 50th record triggers flush
    // Give async void flush microtask a tick
    await new Promise((r) => setTimeout(r, 10));

    expect(insertMock).toHaveBeenCalledTimes(1);
    const [batch] = insertMock.mock.calls[0] as [any[]];
    expect(batch.length).toBe(50);
  });

  test("auto-flushes on timer interval", async () => {
    insertMock.mockResolvedValue(undefined);

    recordUsageEvent(sampleRecord(1));
    expect(insertMock).not.toHaveBeenCalled();

    // Wait for 200ms timer
    await new Promise((r) => setTimeout(r, 250));

    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  test("falls back to individual row inserts when the batch is rejected", async () => {
    insertMock
      .mockRejectedValueOnce(rowRejection())
      .mockResolvedValueOnce(undefined) // first row succeeds
      .mockRejectedValueOnce(rowRejection()) // second row fails
      .mockResolvedValueOnce(undefined); // third row succeeds

    recordUsageEvent(sampleRecord(1));
    recordUsageEvent(sampleRecord(2));
    recordUsageEvent(sampleRecord(3));

    await flushUsageEvents();

    // 1 batch attempt + 3 individual attempts
    expect(insertMock).toHaveBeenCalledTimes(4);
  });

  test("does not retry row by row when the database itself failed", async () => {
    insertMock.mockRejectedValue(new Error("connection refused"));

    recordUsageEvent(sampleRecord(1));
    recordUsageEvent(sampleRecord(2));

    await flushUsageEvents();

    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  test("a flush with an empty queue still waits for an insert already in flight", async () => {
    const { promise: insertDone, resolve: finishInsert } = Promise.withResolvers<void>();
    insertMock.mockReturnValueOnce(insertDone);
    for (let i = 0; i < 50; i++) {
      recordUsageEvent(sampleRecord(i));
    }

    let flushed = false;
    const flush = flushUsageEvents().then(() => { flushed = true; });
    await Bun.sleep(10);
    expect(flushed).toBe(false);

    finishInsert();
    await flush;
    expect(flushed).toBe(true);
  });
});

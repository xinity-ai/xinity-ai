import { describe, test, expect, spyOn } from "bun:test";
import { rootLogger } from "../logger";


const { classifyStreamError, forwardBackendError, handleStreamError, withSseKeepalive } = await import("./util");

function timeoutError() {
  const error = new Error("timed out");
  error.name = "TimeoutError";
  return error;
}

function connectionRefused() {
  const error = new Error("connect ECONNREFUSED");
  (error as { code?: string }).code = "ConnectionRefused";
  return error;
}

function upstreamError(message: string, status = 400) {
  const error = new Error(message);
  (error as { statusCode?: number }).statusCode = status;
  return error;
}

describe("classifyStreamError", () => {
  test("reports a backend timeout as a warning", () => {
    const info = classifyStreamError(timeoutError());
    expect(info.message).toBe("Backend timed out while generating the response");
    expect(info.errorType).toBe("timeout_error");
    expect(info.logLevel).toBe("warn");
  });

  test("reports an unreachable backend as temporarily unavailable", () => {
    const info = classifyStreamError(connectionRefused());
    expect(info.message).toBe("Service temporarily unavailable");
    expect(info.logLevel).toBe("warn");
  });

  test("passes an upstream message through, since those are meaningful to callers", () => {
    const info = classifyStreamError(upstreamError("context length exceeded"));
    expect(info.message).toBe("context length exceeded");
    expect(info.logLevel).toBe("error");
  });

  test("does not leak the message of an error it does not recognize", () => {
    const info = classifyStreamError(new Error("connect to postgres at 10.0.0.4 failed"));
    expect(info.message).toBe("Internal server error");
    expect(info.message).not.toContain("10.0.0.4");
    expect(info.logLevel).toBe("error");
  });

  test("does not leak details of a non-error throw", () => {
    expect(classifyStreamError("something odd").message).toBe("Internal server error");
  });
});

describe("forwardBackendError", () => {
  const target = { type: "daemon" as const, nodeId: "node-1", host: "10.0.0.5:4010", installationId: "inst-1", driver: "vllm", authToken: "t" as string | null, tls: false };
  const route = { model: "llama3:latest", specifier: "llama3:latest", target };

  function capturingLog() {
    const log = rootLogger.child({ name: "util-test" });
    return { log, error: spyOn(log, "error").mockImplementation(() => {}) };
  }

  test("reports a daemon signature refusal as a bad gateway, not a client auth failure", async () => {
    const { log, error } = capturingLog();
    const res = await forwardBackendError(new Response("Unauthorized: stale", { status: 401 }), log, route);

    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("stale");
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "node-1", host: "10.0.0.5:4010", specifier: "llama3:latest", signed: true, body: "Unauthorized: stale" }),
      "Daemon refused the gateway's request signature",
    );
  });

  test("passes other client errors through with the node that produced them logged", async () => {
    const { log, error } = capturingLog();
    const body = JSON.stringify({ error: { message: "context length exceeded" } });
    const res = await forwardBackendError(new Response(body, { status: 400 }), log, { ...route, target: { ...target, authToken: null } });

    expect(res.status).toBe(400);
    expect(await res.text()).toBe(body);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "node-1", status: 400, signed: false }), "Backend error");
  });

  test("answers a backend failure with a reference to the logged details instead of the backend's text", async () => {
    const { log, error } = capturingLog();
    const res = await forwardBackendError(new Response("CUDA out of memory on GPU 0", { status: 500 }), log, route);

    expect(res.status).toBe(502);
    const { message } = ((await res.json()) as { error: { message: string } }).error;
    expect(message).not.toContain("CUDA");
    const [, reference] = message.match(/reference ([0-9a-f-]{36})/) ?? [];
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ reference, body: "CUDA out of memory on GPU 0" }),
      "Backend error",
    );
  });
});

describe("handleStreamError", () => {
  function streamFailingWith(error: unknown) {
    const stream = new ReadableStream({
      start(controller) {
        handleStreamError(error, controller, rootLogger.child({ name: "util-test" }));
      },
    });
    return new Response(stream).text();
  }

  test("ends the stream with an error event on a backend timeout", async () => {
    const body = await streamFailingWith(new DOMException("The operation timed out.", "TimeoutError"));
    expect(body).toBe(`data: ${JSON.stringify({ error: { message: "Backend timed out while generating the response", type: "timeout_error" } })}\n\ndata: [DONE]\n\n`);
  });

  test("ends the stream with an error event on an internal error", async () => {
    const body = await streamFailingWith(new Error("boom"));
    expect(body).toBe(`data: ${JSON.stringify({ error: { message: "Internal server error", type: "server_error" } })}\n\ndata: [DONE]\n\n`);
  });
});

describe("withSseKeepalive", () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const frame = encoder.encode('data: {"id":"c1"}\n\n');

  function controlledSource(onCancel?: (reason: unknown) => void) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel: onCancel,
    });
    return { stream, controller };
  }

  test("sends a keepalive comment while the source is silent, between whole frames", async () => {
    const source = controlledSource();
    const reader = withSseKeepalive(source.stream, 10).getReader();

    expect(decoder.decode((await reader.read()).value)).toBe(": keepalive\n\n");
    source.controller.enqueue(frame);
    expect((await reader.read()).value).toEqual(frame);
    source.controller.close();
    expect((await reader.read()).done).toBe(true);
  });

  test("holds the keepalive back while the source is partway through an event", async () => {
    const source = controlledSource();
    const body = new Response(withSseKeepalive(source.stream, 10)).text();

    source.controller.enqueue(encoder.encode('data: {"id"'));
    await Bun.sleep(40);
    source.controller.enqueue(encoder.encode(':"c1"}\n\n'));
    source.controller.close();

    expect(await body).toBe('data: {"id":"c1"}\n\n');
  });

  test("sends a keepalive after an event that ends in a CRLF blank line", async () => {
    const source = controlledSource();
    const reader = withSseKeepalive(source.stream, 10).getReader();
    source.controller.enqueue(encoder.encode("data: x\r\n\r\n"));

    await reader.read();
    expect(decoder.decode((await reader.read()).value)).toBe(": keepalive\n\n");
    await reader.cancel();
  });

  test("sends a keepalive after an event whose blank line arrives in its own chunk", async () => {
    const source = controlledSource();
    const reader = withSseKeepalive(source.stream, 10).getReader();
    source.controller.enqueue(encoder.encode("data: x\n"));
    source.controller.enqueue(encoder.encode("\n"));

    await reader.read();
    await reader.read();
    expect(decoder.decode((await reader.read()).value)).toBe(": keepalive\n\n");
    await reader.cancel();
  });

  test("stops sending keepalives once the source ends", async () => {
    const source = controlledSource();
    const reader = withSseKeepalive(source.stream, 10).getReader();
    source.controller.enqueue(frame);
    source.controller.close();

    expect((await reader.read()).value).toEqual(frame);
    expect((await reader.read()).done).toBe(true);
    await Bun.sleep(30);
  });

  test("passes a client cancel through to the source", async () => {
    const cancelled: unknown[] = [];
    const source = controlledSource((reason) => cancelled.push(reason));
    const reader = withSseKeepalive(source.stream, 10).getReader();

    await reader.cancel("client gone");
    await Bun.sleep(30);
    expect(cancelled).toEqual(["client gone"]);
  });
});

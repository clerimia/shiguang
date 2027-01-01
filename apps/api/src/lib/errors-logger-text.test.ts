import { describe, expect, it } from "vitest";
import {
  ApiError,
  asApiError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  unauthorized,
} from "./api-error";
import {
  ApiError as ReexportedApiError,
  asApiError as reexportedAsApiError,
  errorResponse,
} from "./errors";
import {
  addLogSink,
  createLogger,
  redactPath,
  redactString,
  redactUrl,
  redactValue,
  type StructuredLogEntry,
} from "./logger";
import { safeMemoryPath } from "./text";

describe("api-error factories and structural recognition", () => {
  it("creates ApiError instances with expected statuses, codes, and optional currentVersion", () => {
    expect(ReexportedApiError).toBe(ApiError);
    expect(reexportedAsApiError).toBe(asApiError);

    const err401 = unauthorized();
    expect(err401).toBeInstanceOf(ApiError);
    expect(err401.name).toBe("ApiError");
    expect(err401.status).toBe(401);
    expect(err401.code).toBe("UNAUTHORIZED");
    expect(err401.message).toBe("请先登录");

    const err403 = forbidden("禁止访问");
    expect(err403.status).toBe(403);
    expect(err403.code).toBe("FORBIDDEN");
    expect(err403.message).toBe("禁止访问");

    const err404 = notFound();
    expect(err404.status).toBe(404);
    expect(err404.code).toBe("NOT_FOUND");

    const err409 = conflict("版本冲突", 7);
    expect(err409.status).toBe(409);
    expect(err409.code).toBe("VERSION_CONFLICT");
    expect(err409.currentVersion).toBe(7);

    const err400 = badRequest("字段缺失");
    expect(err400.status).toBe(400);
    expect(err400.code).toBe("BAD_REQUEST");
    expect(err400.message).toBe("字段缺失");
  });

  it("recognizes prototype-less DO RPC error objects structurally and rejects non-errors", () => {
    const original = badRequest("原始错误");
    expect(asApiError(original)).toBe(original);

    const rpcError = asApiError({
      status: 409,
      code: "VERSION_CONFLICT",
      message: "跨边界冲突",
    });
    expect(rpcError).toBeInstanceOf(ApiError);
    expect(rpcError).toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
      message: "跨边界冲突",
    });

    const missingMessage = asApiError({ status: 404, code: "NOT_FOUND" });
    expect(missingMessage).toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      message: "请求失败",
    });

    const nonStringMessage = asApiError({ status: 500, code: "UPSTREAM_FAIL", message: 123 });
    expect(nonStringMessage).toMatchObject({
      status: 500,
      code: "UPSTREAM_FAIL",
      message: "请求失败",
    });

    for (const value of [
      null,
      undefined,
      "boom",
      42,
      new Error("plain"),
      { status: "400", code: "BAD_REQUEST" },
      { status: 400, code: 123 },
      { status: 400 },
      { code: "BAD_REQUEST" },
    ]) {
      expect(asApiError(value)).toBeNull();
    }
  });
});

describe("errorResponse", () => {
  it("preserves X-Correlation-Id, logs ApiError severity, and redacts sensitive messages", async () => {
    const entries: StructuredLogEntry[] = [];
    const logger = createLogger({
      correlationId: "corr_api_err_01",
      version: "0.1.0-test",
      sink: (entry) => entries.push(entry),
    });

    const warnRes = errorResponse(
      new ApiError(
        400,
        "BAD_REQUEST",
        "bad token sk-live-secret123456 at https://example.com/cb?token=query_secret",
      ),
      {
        correlationId: "corr_api_err_01",
        durationMs: 12,
        method: "POST",
        path: "/share/AbCdEfGhIjKlMnOpQrStUvWx/download/file123?token=abc",
        logger,
      },
    );

    expect(warnRes.status).toBe(400);
    expect(warnRes.headers.get("X-Correlation-Id")).toBe("corr_api_err_01");
    const warnBody = await warnRes.json<{
      error: { code: string; message: string; correlation_id?: string };
    }>();
    expect(warnBody.error.code).toBe("BAD_REQUEST");
    expect(warnBody.error.correlation_id).toBe("corr_api_err_01");
    expect(warnBody.error.message).not.toContain("sk-live-secret123456");
    expect(warnBody.error.message).not.toContain("query_secret");

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: "warn",
      event: "http.error",
      errorCode: "BAD_REQUEST",
      errorCategory: "validation",
      status: 400,
      path: "/share/[REDACTED]/download/[REDACTED]",
    });

    const serverRes = errorResponse(new ApiError(503, "R2_UNAVAILABLE", "bucket down"), {
      correlationId: "corr_api_err_02",
      logger,
    });
    expect(serverRes.status).toBe(503);
    expect(entries[1]).toMatchObject({
      level: "error",
      event: "http.error",
      errorCode: "R2_UNAVAILABLE",
      errorCategory: "storage_r2",
      status: 503,
    });
  });

  it("masks unhandled errors as 500 INTERNAL and redacts logged metadata", async () => {
    const entries: StructuredLogEntry[] = [];
    const logger = createLogger({
      correlationId: "corr_unhandled_01",
      version: "0.1.0-test",
      sink: (entry) => entries.push(entry),
    });

    const rawError = new Error("upstream Bearer super_secret_token_99 failed");
    rawError.stack = "Error: secret\n    at internalFn (secret.ts:1:1)";

    const res = errorResponse(rawError, {
      correlationId: "corr_unhandled_01",
      durationMs: 25,
      logger,
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("X-Correlation-Id")).toBe("corr_unhandled_01");
    const body = await res.json<{
      error: { code: string; message: string; correlation_id?: string };
    }>();
    expect(body).toEqual({
      error: {
        code: "INTERNAL",
        message: "服务暂时不可用，请稍后重试",
        correlation_id: "corr_unhandled_01",
      },
    });

    const serialized = JSON.stringify(entries);
    expect(entries[0]).toMatchObject({
      level: "error",
      event: "http.unhandled_error",
      errorCode: "INTERNAL",
      errorCategory: "internal",
      status: 500,
    });
    expect(serialized).not.toContain("super_secret_token_99");
    expect(serialized).not.toContain("internalFn");
  });
});

describe("logger redaction and sink fault isolation", () => {
  it("redacts paths, URLs, tokens, cookies, data URLs, binary/takeover fields, and nested values", () => {
    expect(redactPath("/share/token123456/download/item987?secret=1#hash")).toBe(
      "/share/[REDACTED]/download/[REDACTED]",
    );
    expect(redactPath("/share/token123456?a=1")).toBe("/share/[REDACTED]");

    expect(redactUrl("https://api.example.com/share/abcdef123456?api_key=secret#frag")).toBe(
      "https://api.example.com/share/[REDACTED]?[REDACTED]",
    );
    expect(redactUrl("not a url")).toBe("[REDACTED_URL]");

    const cleaned = redactString(
      [
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
        "Bearer my_bearer_token_123",
        "shiguang_session=sess_secret_val",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature12345",
        "sk-ant-secret123456",
        "sg_cap_secret123456",
        "ghp_secret123456",
        "xoxb-secret123456",
        "cli_secret123456",
        "api_key=inline_secret_val",
        "/share/AbCdEfGhIjKlMnOp/download/part01",
        "https://host.example/path?token=url_secret",
      ].join(" "),
    );
    for (const leak of [
      "iVBORw0KGgoAAAANSUhEUg==",
      "my_bearer_token_123",
      "sess_secret_val",
      "signature12345",
      "sk-ant-secret123456",
      "sg_cap_secret123456",
      "ghp_secret123456",
      "xoxb-secret123456",
      "cli_secret123456",
      "inline_secret_val",
      "AbCdEfGhIjKlMnOp",
      "url_secret",
    ]) {
      expect(cleaned).not.toContain(leak);
    }

    const errWithCode = Object.assign(new Error("boom api_key=err_secret_99"), {
      code: "UPSTREAM_ERR",
      status: 502,
      cause: "hidden cause",
    });
    const deep = { a: { b: { c: { d: { e: { f: "too-deep" } } } } } };
    const redacted = redactValue({
      screenshot: "data:image/jpeg;base64,AAAA",
      buffer: new ArrayBuffer(8),
      bytes: new Uint8Array([1, 2, 3]),
      token: "tok-secret",
      body: "private body",
      endpoint: "https://api.example.com/v1?key=123",
      err: errWithCode,
      items: Array.from({ length: 25 }, (_, i) => i),
      deep,
      safe: 42,
    }) as Record<string, unknown>;

    expect(redacted.screenshot).toBe("[REDACTED_TAKEOVER]");
    expect(redacted.buffer).toBe("[REDACTED_BINARY]");
    expect(redacted.bytes).toBe("[REDACTED_BINARY]");
    expect(redacted.token).toBe("[REDACTED]");
    expect(redacted.body).toBe("[REDACTED]");
    expect(redacted.endpoint).toBe("https://api.example.com/v1?[REDACTED]");
    expect(redacted.err).toMatchObject({
      name: "Error",
      code: "UPSTREAM_ERR",
      status: 502,
    });
    expect(JSON.stringify(redacted.err)).not.toContain("err_secret_99");
    expect((redacted.items as number[]).length).toBe(20);
    expect(redacted.deep).toEqual({ a: { b: { c: { d: "[TRUNCATED]" } } } });
    expect(redacted.safe).toBe(42);
  });

  it("isolates throwing observer sinks and stops delivery after unsubscribe", () => {
    const received: StructuredLogEntry[] = [];
    const unsubscribeThrowing = addLogSink(() => {
      throw new Error("observer failure");
    });
    const unsubscribeCollector = addLogSink((entry) => {
      received.push(entry);
    });

    try {
      const localEntries: StructuredLogEntry[] = [];
      const logger = createLogger({
        correlationId: "corr_sink_01",
        version: "0.1.0-test",
        sink: (entry) => localEntries.push(entry),
      });

      expect(() =>
        logger.info("test.event", {
          durationMs: -5,
          path: "/share/secret_token_value?foo=bar",
        }),
      ).not.toThrow();

      expect(localEntries).toHaveLength(1);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        correlationId: "corr_sink_01",
        durationMs: 0,
        path: "/share/[REDACTED]",
      });

      unsubscribeCollector();
      logger.info("test.after_unsubscribe");
      expect(received).toHaveLength(1);
    } finally {
      unsubscribeThrowing();
      unsubscribeCollector();
    }
  });
});

describe("safeMemoryPath", () => {
  it("normalizes whitespace and backslashes for valid markdown paths", () => {
    expect(safeMemoryPath("  notes\\daily\\2027-01-02.md  ")).toBe("notes/daily/2027-01-02.md");
    expect(safeMemoryPath("日记/偏好_1.md")).toBe("日记/偏好_1.md");
  });

  it("rejects invalid memory paths with 400 BAD_MEMORY_PATH", () => {
    const invalidPaths = [
      "",
      "notes/readme.txt",
      "/absolute.md",
      "../escape.md",
      "notes/../escape.md",
      "notes/bad name.md",
      "notes/query.md?x=1",
    ];
    for (const invalid of invalidPaths) {
      let thrown: unknown;
      try {
        safeMemoryPath(invalid);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown).toMatchObject({
        status: 400,
        code: "BAD_MEMORY_PATH",
      });
    }
  });
});

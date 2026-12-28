import {
  categorizeError,
  createLogger,
  redactString,
  redactValue,
  type ErrorCategory,
  type Logger,
} from "./logger";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly currentVersion?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const unauthorized = (message = "请先登录") => new ApiError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "没有权限") => new ApiError(403, "FORBIDDEN", message);
export const notFound = (message = "对象不存在") => new ApiError(404, "NOT_FOUND", message);
export const conflict = (message = "内容已被其他操作修改", currentVersion?: number) =>
  new ApiError(409, "VERSION_CONFLICT", message, currentVersion);
export const badRequest = (message = "请求参数不合法") => new ApiError(400, "BAD_REQUEST", message);

/**
 * Errors thrown inside a Durable Object cross an RPC boundary and lose their
 * prototype, so they are recognized structurally as well as by `instanceof`.
 */
const asApiError = (error: unknown): ApiError | null => {
  if (error instanceof ApiError) return error;
  if (!error || typeof error !== "object") return null;
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof candidate.status !== "number" || typeof candidate.code !== "string") return null;
  const message = typeof candidate.message === "string" ? candidate.message : "请求失败";
  return new ApiError(candidate.status, candidate.code, message);
};

export interface ErrorResponseContext {
  correlationId?: string;
  version?: string;
  durationMs?: number;
  method?: string;
  path?: string;
  errorCategory?: ErrorCategory;
  logger?: Logger;
}

const SAFE_INTERNAL_MESSAGE = "服务暂时不可用，请稍后重试";

export const errorResponse = (error: unknown, ctx: ErrorResponseContext = {}): Response => {
  const correlationId = ctx.correlationId;
  const logger =
    ctx.logger ??
    createLogger({
      ...(correlationId ? { correlationId } : {}),
      ...(ctx.version ? { version: ctx.version } : {}),
    });
  const headers: Record<string, string> = {};
  if (correlationId) {
    headers["X-Correlation-Id"] = correlationId;
  }

  const apiError = asApiError(error);
  if (apiError) {
    const safeMessage = redactString(apiError.message);
    const category = ctx.errorCategory ?? categorizeError(apiError);
    logger.log(apiError.status >= 500 ? "error" : "warn", "http.error", {
      durationMs: ctx.durationMs ?? 0,
      errorCategory: category,
      errorCode: apiError.code,
      status: apiError.status,
      ...(ctx.method ? { method: ctx.method } : {}),
      ...(ctx.path ? { path: ctx.path } : {}),
      detail: safeMessage,
    });
    return Response.json(
      {
        error: {
          code: apiError.code,
          message: safeMessage,
          ...(correlationId ? { correlation_id: correlationId } : {}),
        },
      },
      { status: apiError.status, headers },
    );
  }

  const category = ctx.errorCategory ?? categorizeError(error, "internal");
  logger.error("http.unhandled_error", {
    durationMs: ctx.durationMs ?? 0,
    errorCategory: category,
    errorCode: "INTERNAL",
    status: 500,
    ...(ctx.method ? { method: ctx.method } : {}),
    ...(ctx.path ? { path: ctx.path } : {}),
    meta: { error: redactValue(error) },
  });
  return Response.json(
    {
      error: {
        code: "INTERNAL",
        message: SAFE_INTERNAL_MESSAGE,
        ...(correlationId ? { correlation_id: correlationId } : {}),
      },
    },
    { status: 500, headers },
  );
};

import { asApiError } from "./api-error";
import {
  categorizeError,
  createLogger,
  redactString,
  redactValue,
  type ErrorCategory,
  type Logger,
} from "./logger";

export {
  ApiError,
  asApiError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  unauthorized,
} from "./api-error";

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

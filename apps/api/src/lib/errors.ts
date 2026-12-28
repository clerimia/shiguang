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

export const errorResponse = (error: unknown): Response => {
  const apiError = asApiError(error);
  if (apiError) {
    return Response.json(
      { error: { code: apiError.code, message: apiError.message } },
      { status: apiError.status },
    );
  }
  const message = error instanceof Error ? error.message : "服务器开小差了";
  console.error("[shiguang] unhandled error", error);
  return Response.json({ error: { code: "INTERNAL", message } }, { status: 500 });
};

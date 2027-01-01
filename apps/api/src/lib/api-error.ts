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
 * Durable Object 抛出的错误跨 RPC 边界时会丢失原型链，
 * 因此除 instanceof 外，还需要按结构特征识别 ApiError。
 */
export const asApiError = (error: unknown): ApiError | null => {
  if (error instanceof ApiError) return error;
  if (!error || typeof error !== "object") return null;
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof candidate.status !== "number" || typeof candidate.code !== "string") return null;
  const message = typeof candidate.message === "string" ? candidate.message : "请求失败";
  return new ApiError(candidate.status, candidate.code, message);
};

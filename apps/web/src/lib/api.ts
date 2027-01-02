export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

interface RequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
}

const pathWithoutQuery = (path: string): string => path.split("?")[0] ?? path;

const isPublicAuthPath = (path: string): boolean => {
  const pathname = pathWithoutQuery(path);
  return pathname === "/api/auth/config" || pathname === "/api/auth/login";
};

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (handler: (() => void) | null): void => {
  onUnauthorized = handler;
};

export const mediaUrl = (url: string | null | undefined): string | undefined => url || undefined;

export const request = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const { body, headers, ...rest } = options;
  const isForm = body instanceof FormData;

  const response = await fetch(path, {
    credentials: "include",
    ...rest,
    headers: {
      ...(body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: isForm ? body : JSON.stringify(body) } : {}),
  });
  if (response.status === 401 && !isPublicAuthPath(path)) {
    onUnauthorized?.();
  }
  const text = await response.text();
  let data: unknown = null;
  let invalidJson = false;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      invalidJson = true;
    }
  }
  if (!response.ok) {
    const error =
      data && typeof data === "object"
        ? (data as { error?: { code?: string; message?: string } }).error
        : undefined;
    throw new ApiRequestError(
      response.status,
      error?.code ?? "REQUEST_FAILED",
      error?.message ?? `请求失败（${response.status}）`,
    );
  }
  if (invalidJson) {
    throw new ApiRequestError(response.status, "INVALID_RESPONSE", "服务返回了无效响应");
  }
  return data as T;
};

export const qs = (
  params: Record<string, string | number | boolean | undefined | null>,
): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const value = search.toString();
  return value ? `?${value}` : "";
};

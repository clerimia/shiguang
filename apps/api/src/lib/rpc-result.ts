import type { MemoryFile, ModelUnavailableReason } from "@shiguang/shared";

/**
 * Structured failures returned (never thrown) across the UserHub Durable Object RPC
 * boundary: custom own properties on thrown Errors are not preserved there.
 */
export type RpcFailure =
  | {
      ok: false;
      status: 503;
      code: "MODEL_UNAVAILABLE";
      message: string;
      reason: ModelUnavailableReason;
      retry_after?: number;
    }
  | {
      ok: false;
      status: 409;
      code: "VERSION_CONFLICT";
      message: string;
      file?: MemoryFile;
    };

export type RpcResult<T> = { ok: true; data: T } | RpcFailure;

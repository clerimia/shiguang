import type { RpcFailure } from "../../lib/rpc-result";

/** Maps a structured DO RPC failure to its HTTP response (503 MODEL_UNAVAILABLE / 409 VERSION_CONFLICT). */
export const rpcFailureResponse = (failure: RpcFailure): Response => {
  if (failure.code === "MODEL_UNAVAILABLE") {
    return Response.json(
      {
        error: {
          code: failure.code,
          message: failure.message,
          reason: failure.reason,
          ...(failure.retry_after !== undefined ? { retry_after: failure.retry_after } : {}),
        },
      },
      { status: 503 },
    );
  }
  return Response.json(
    {
      error: { code: failure.code, message: failure.message },
      ...(failure.file ? { file: failure.file } : {}),
    },
    { status: 409 },
  );
};

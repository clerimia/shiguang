import type { Env } from "../env";
import { constantTimeEqual } from "../lib/crypto";
import { ApiError } from "../lib/errors";

const configurationError = (key: string) => new ApiError(500, "CONFIG_ERROR", `请检查 ${key} 配置`);

export const authMode = (_env: Env): "passcode" => "passcode";

export const verifyPasscode = (env: Env, code: string): void => {
  if (!env.APP_PASSCODE) throw configurationError("APP_PASSCODE");
  if (!constantTimeEqual(code, env.APP_PASSCODE)) {
    throw new ApiError(401, "INVALID_PASSCODE", "口令不正确");
  }
};

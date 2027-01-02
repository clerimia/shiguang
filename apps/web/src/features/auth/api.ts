import type { AuthConfig, Bootstrap, LoginResponse, SuccessResponse } from "@shiguang/shared";
import { request } from "@/lib/api";
export const authApi = {
  /* Auth & Bootstrap */
  authConfig: () => request<AuthConfig>("/api/auth/config"),
  login: (passcode: string) =>
    request<LoginResponse>("/api/auth/login", { method: "POST", body: { passcode } }),
  logout: () => request<SuccessResponse>("/api/auth/logout", { method: "POST" }),
  bootstrap: () => request<Bootstrap>("/api/bootstrap"),
};

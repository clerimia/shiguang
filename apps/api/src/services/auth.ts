import { emailSchema } from "@shiguang/shared";
import { z } from "zod";
import type { Env } from "../env";
import { base64UrlDecode, constantTimeEqual } from "../lib/crypto";
import { ApiError, unauthorized } from "../lib/errors";

export interface DirectEmailOtpProvider {
  mode: "email_otp";
  startOtp(email: string, ip?: string): Promise<void>;
  verifyOtp(email: string, code: string, ip?: string): Promise<void>;
}

export type AuthProvider =
  | DirectEmailOtpProvider
  | {
      mode: "passcode";
      verifyPasscode(code: string): void;
    };

const configurationError = (key: string) => new ApiError(500, "CONFIG_ERROR", `请检查 ${key} 配置`);
const unavailable = () => new ApiError(502, "AUTH_UNAVAILABLE", "邮箱验证服务暂不可用");
const invalidOtp = () => unauthorized("验证码无效或已过期");

const claimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  azp: z.string().optional(),
  exp: z.number().int(),
  iat: z.number().int(),
  email_verified: z.literal(true),
  email: emailSchema,
});
const decodePart = (part: string): unknown =>
  JSON.parse(new TextDecoder().decode(base64UrlDecode(part)));

export class Auth0OtpProvider implements DirectEmailOtpProvider {
  readonly mode = "email_otp";
  private readonly issuer: string;
  private readonly client: { client_id: string; client_secret: string };

  constructor(
    env: Pick<Env, "AUTH0_DOMAIN" | "AUTH0_CLIENT_ID" | "AUTH0_CLIENT_SECRET">,
    private readonly request: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    const domain = env.AUTH0_DOMAIN?.replace(/^https:\/\//, "").replace(/\/$/, "");
    if (
      !domain ||
      !/^[a-z0-9.-]+$/i.test(domain) ||
      !env.AUTH0_CLIENT_ID ||
      !env.AUTH0_CLIENT_SECRET
    ) {
      throw configurationError("Auth0");
    }
    this.issuer = `https://${domain}/`;
    this.client = { client_id: env.AUTH0_CLIENT_ID, client_secret: env.AUTH0_CLIENT_SECRET };
  }

  private async call(path: string, body?: Record<string, string>, ip?: string) {
    const request = this.request;
    let response: Response;
    try {
      response = await request(`${this.issuer}${path}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        ...(body
          ? {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-request-language": "zh-CN",
                ...(ip ? { "auth0-forwarded-for": ip } : {}),
              },
              body: JSON.stringify({ ...this.client, ...body }),
            }
          : {}),
      });
    } catch (error) {
      console.error("[shiguang] auth0 request failed", {
        path,
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      });
      throw unavailable();
    }
    if (response.status === 429) throw new ApiError(429, "OTP_RATE_LIMIT", "请稍后再试");
    if (!response.ok) {
      if (path === "oauth/token" && [400, 401, 403].includes(response.status)) throw invalidOtp();
      console.error("[shiguang] auth0 request failed", {
        path,
        status: response.status,
      });
      throw unavailable();
    }
    return response;
  }

  async startOtp(email: string, ip?: string) {
    await this.call("passwordless/start", { connection: "email", email, send: "code" }, ip);
  }

  async verifyOtp(email: string, code: string, ip?: string) {
    const response = await this.call(
      "oauth/token",
      {
        grant_type: "http://auth0.com/oauth/grant-type/passwordless/otp",
        username: email,
        otp: code,
        realm: "email",
        scope: "openid email",
      },
      ip,
    );
    try {
      const { id_token } = z.object({ id_token: z.string() }).parse(await response.json());
      const [header, payload, signature, ...extra] = id_token.split(".");
      if (!header || !payload || !signature || extra.length) throw invalidOtp();
      const { kid } = z
        .object({ alg: z.literal("RS256"), kid: z.string().min(1) })
        .parse(decodePart(header));
      const claims = claimsSchema.parse(decodePart(payload));
      const now = Math.floor(Date.now() / 1000);
      const audience = [claims.aud].flat();
      if (
        claims.iss !== this.issuer ||
        !audience.includes(this.client.client_id) ||
        ((audience.length > 1 || claims.azp !== undefined) &&
          claims.azp !== this.client.client_id) ||
        claims.exp <= now ||
        claims.iat > now + 60 ||
        claims.iat < now - 600 ||
        claims.iat >= claims.exp ||
        claims.email !== email
      )
        throw invalidOtp();

      // Only the configured tenant can supply verification keys.
      const jwks = await (
        await this.call(".well-known/jwks.json")
      ).json<{ keys: Array<JsonWebKey & { kid: string }> }>();
      const jwk = jwks.keys.find(
        (key) => key.kid === kid && key.kty === "RSA" && (!key.use || key.use === "sig"),
      );
      if (!jwk) throw invalidOtp();
      const key = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        base64UrlDecode(signature),
        new TextEncoder().encode(`${header}.${payload}`),
      );
      if (!valid) throw invalidOtp();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw invalidOtp();
    }
  }
}

export const authMode = (env: Env) => {
  switch (env.AUTH_MODE ?? "passcode") {
    case "auth0":
      return "email_otp";
    case "mock":
    case "passcode":
      return "passcode";
    default:
      throw configurationError("AUTH_MODE");
  }
};

export const adminEmail = (env: Env) => {
  const email = emailSchema.safeParse(
    env.ADMIN_EMAIL ?? (authMode(env) === "passcode" ? "admin@localhost.invalid" : undefined),
  );
  if (!email.success) throw configurationError("ADMIN_EMAIL");
  return email.data;
};

export const authProvider = (env: Env): AuthProvider => {
  if (authMode(env) === "email_otp") return new Auth0OtpProvider(env);
  return {
    mode: "passcode",
    verifyPasscode(code) {
      if (!env.APP_PASSCODE) throw configurationError("APP_PASSCODE");
      if (!constantTimeEqual(code, env.APP_PASSCODE))
        throw new ApiError(401, "INVALID_PASSCODE", "口令不正确");
    },
  };
};

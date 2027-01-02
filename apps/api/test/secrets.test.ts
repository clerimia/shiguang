import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { ApiError } from "../src/lib/errors";
import {
  decryptSecret,
  encryptSecret,
  parseCiphertextEnvelope,
  resolveDataKeyring,
  type DataKeyEnv,
} from "../src/lib/secrets";

const baseBindings = env as unknown as Env;

const prodEnv = (overrides: Partial<DataKeyEnv> = {}): DataKeyEnv => ({
  APP_ENV: "production",
  SESSION_SECRET: "session-secret-only-not-for-data-0123456789",
  DATA_ENCRYPTION_KEY: "dek-prod-secret-v1-0123456789abcdef",
  DATA_ENCRYPTION_KEY_ID: "k1",
  ...overrides,
});

describe("Data encryption key separation & envelope keyring", () => {
  it("encrypts into a versioned v2:<keyId>:<iv>:<ct> envelope and decrypts independently of SESSION_SECRET", async () => {
    const env1 = prodEnv({ SESSION_SECRET: "session-A-012345678901234567890123" });
    const env2 = prodEnv({ SESSION_SECRET: "session-B-987654321098765432109876" });

    const ciphertext = await encryptSecret("sk-live-secret-9999", env1);
    const envelope = parseCiphertextEnvelope(ciphertext);
    expect(envelope).not.toBeNull();
    expect(envelope!.format).toBe("v2");
    expect(envelope!.keyId).toBe("k1");
    expect(ciphertext.startsWith("v2:k1:")).toBe(true);
    expect(ciphertext).not.toContain("sk-live-secret-9999");

    // Changing SESSION_SECRET must not affect decryption.
    await expect(decryptSecret(ciphertext, env2)).resolves.toBe("sk-live-secret-9999");
  });

  it("supports multiple key versions via DATA_ENCRYPTION_KEYRING and explicit keyId", async () => {
    const envK1 = prodEnv({
      DATA_ENCRYPTION_KEY_ID: "k1",
      DATA_ENCRYPTION_KEY: "dek-secret-one-0123456789",
    });
    const ctK1 = await encryptSecret("tavily-secret-1", envK1);

    const envK2 = prodEnv({
      DATA_ENCRYPTION_KEY_ID: "k2",
      DATA_ENCRYPTION_KEY: "dek-secret-two-9876543210",
      DATA_ENCRYPTION_KEYRING: JSON.stringify({ k1: "dek-secret-one-0123456789" }),
    });
    const ctK2 = await encryptSecret("tavily-secret-2", envK2);

    expect(parseCiphertextEnvelope(ctK1)?.keyId).toBe("k1");
    expect(parseCiphertextEnvelope(ctK2)?.keyId).toBe("k2");
    await expect(decryptSecret(ctK1, envK2)).resolves.toBe("tavily-secret-1");
    await expect(decryptSecret(ctK2, envK2)).resolves.toBe("tavily-secret-2");

    // expectedKeyId enforces that ciphertext is encrypted under the target key version.
    await expect(decryptSecret(ctK1, envK2, { expectedKeyId: "k2" })).rejects.toMatchObject({
      code: "SECRET_DECRYPT_FAILED",
      status: 409,
    });
  });

  it("fails explicitly in production when DATA_ENCRYPTION_KEY is missing and never falls back to SESSION_SECRET", async () => {
    for (const appEnv of ["production", undefined] as const) {
      const missingKeyEnv: DataKeyEnv = {
        APP_ENV: appEnv,
        DATA_ENCRYPTION_KEY: undefined,
        SESSION_SECRET: baseBindings.SESSION_SECRET,
      };
      expect(() => resolveDataKeyring(missingKeyEnv)).toThrow(ApiError);
      try {
        resolveDataKeyring(missingKeyEnv);
      } catch (err) {
        expect(err).toMatchObject({ status: 500, code: "CONFIG_ERROR" });
        expect((err as Error).message).toContain("DATA_ENCRYPTION_KEY");
      }
      await expect(encryptSecret("secret", missingKeyEnv)).rejects.toMatchObject({
        status: 500,
        code: "CONFIG_ERROR",
      });
    }
  });

  it("allows explicit dev/test fallback only when APP_ENV is development or test", async () => {
    const devFallbackEnv: DataKeyEnv = {
      APP_ENV: "development",
      DATA_ENCRYPTION_KEY: undefined,
      SESSION_SECRET: "dev-session-secret-0123456789",
    };
    const keyring = resolveDataKeyring(devFallbackEnv);
    expect(keyring.usingDevFallback).toBe(true);
    expect(keyring.activeKeyId).toBe("dev-session");

    const ct = await encryptSecret("dev-only-secret", devFallbackEnv);
    expect(ct.startsWith("v2:dev-session:")).toBe(true);
    await expect(decryptSecret(ct, devFallbackEnv)).resolves.toBe("dev-only-secret");

    // Production env must NOT accept dev-session fallback ciphertext.
    await expect(
      decryptSecret(ct, prodEnv({ SESSION_SECRET: devFallbackEnv.SESSION_SECRET })),
    ).rejects.toMatchObject({ status: 409, code: "SECRET_DECRYPT_FAILED" });
  });

  it("fails closed on wrong key, tampered keyId, or corrupt ciphertext", async () => {
    const env1 = prodEnv({ DATA_ENCRYPTION_KEY: "dek-one-0123456789" });
    const wrongKeyEnv = prodEnv({ DATA_ENCRYPTION_KEY: "dek-wrong-9876543210" });
    const ct = await encryptSecret("my-api-key", env1);
    const parts = ct.split(":");

    // Wrong key
    await expect(decryptSecret(ct, wrongKeyEnv)).rejects.toMatchObject({
      status: 409,
      code: "SECRET_DECRYPT_FAILED",
    });

    // Tampered keyId (even if k2 exists in keyring, AAD binds header!)
    const envWithK2 = prodEnv({
      DATA_ENCRYPTION_KEY_ID: "k2",
      DATA_ENCRYPTION_KEY: "dek-one-0123456789",
      DATA_ENCRYPTION_KEYRING: JSON.stringify({ k1: "dek-one-0123456789" }),
    });
    const tamperedKeyId = ["v2", "k2", parts[2], parts[3]].join(":");
    await expect(decryptSecret(tamperedKeyId, envWithK2)).rejects.toMatchObject({
      status: 409,
      code: "SECRET_DECRYPT_FAILED",
    });

    // Corrupt envelopes
    for (const bad of [
      "",
      "not-a-ciphertext",
      "v1:abc:def",
      "v2:k1:short:payload",
      `v2:k1:${parts[2]}:corrupted`,
      `v2:k1:${parts[2]}:${parts[3]}:extra`,
    ]) {
      await expect(decryptSecret(bad, env1)).rejects.toMatchObject({
        status: 409,
        code: "SECRET_DECRYPT_FAILED",
      });
    }
  });
});

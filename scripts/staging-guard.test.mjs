import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");
const guardPath = path.join(scriptsDir, "staging-guard.mjs");
const wranglerPath = path.join(repoRoot, "apps/api/wrangler.jsonc");
const stagingWorkflowPath = path.join(repoRoot, ".github/workflows/staging.yml");

function runGuardCli(args = [], envOverrides = {}) {
  return spawnSync(process.execPath, [guardPath, ...args], {
    env: {
      ...process.env,
      ...envOverrides,
    },
    encoding: "utf8",
  });
}

function makeValidEnv(overrides = {}) {
  return {
    CLOUDFLARE_API_TOKEN: "cf-staging-token-placeholder",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    STAGING_APP_PASSCODE: "staging-passcode-unique-value",
    STAGING_SESSION_SECRET: "staging-session-secret-0123456789abcdef",
    STAGING_DATA_ENCRYPTION_KEY: "staging-data-encryption-key-0123456789abcdef",
    STAGING_URL: "https://shiguang-api-staging.example.workers.dev",
    PROD_URL: "https://shiguang.example.com",
    ...overrides,
  };
}

test("repo wrangler.jsonc + staging.yml pass staging guard in safe auto mode", () => {
  const res = runGuardCli(
    ["--wrangler", wranglerPath, "--workflow", stagingWorkflowPath, "--mode", "auto"],
    {},
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[staging-guard\] PASS/);
});

test("repo wrangler.jsonc + staging.yml + deploy env pass with --check-env", () => {
  const res = runGuardCli(
    [
      "--wrangler",
      wranglerPath,
      "--workflow",
      stagingWorkflowPath,
      "--mode",
      "auto",
      "--check-env",
    ],
    makeValidEnv(),
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[staging-guard\] PASS/);
});

test("rejects wrangler config when env.staging is missing", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "staging-guard-"));
  try {
    const cfg = {
      name: "shiguang-api",
      durable_objects: { bindings: [{ name: "USER_HUB", class_name: "UserHub" }] },
      r2_buckets: [{ binding: "MEDIA", bucket_name: "shiguang-media" }],
    };
    const p = path.join(tmpDir, "wrangler.jsonc");
    fs.writeFileSync(p, JSON.stringify(cfg), "utf8");
    const res = runGuardCli(["--wrangler", p, "--skip-workflow"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /env\.staging/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rejects staging worker name, DO script_name, or R2 bucket matching production", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "staging-guard-"));
  try {
    const badCfg = {
      name: "shiguang-api",
      durable_objects: { bindings: [{ name: "USER_HUB", class_name: "UserHub" }] },
      r2_buckets: [{ binding: "MEDIA", bucket_name: "shiguang-media" }],
      env: {
        staging: {
          name: "shiguang-api",
          durable_objects: {
            bindings: [{ name: "USER_HUB", class_name: "UserHub", script_name: "shiguang-api" }],
          },
          r2_buckets: [{ binding: "MEDIA", bucket_name: "shiguang-media" }],
          vars: {
            APP_ENV: "production",
            PUBLIC_SHARE_ENABLED: "false",
            DISABLE_OUTBOUND_DELIVERY: "true",
            DISABLE_PAID_MODELS: "true",
            DISABLE_AUTO_RHYTHM: "true",
          },
        },
      },
    };
    const p = path.join(tmpDir, "wrangler.jsonc");
    fs.writeFileSync(p, JSON.stringify(badCfg), "utf8");
    const res = runGuardCli(["--wrangler", p, "--skip-workflow"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Worker name/);
    assert.match(res.stderr, /USER_HUB/);
    assert.match(res.stderr, /MEDIA/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rejects unsafe defaults in auto mode (development mode, public share, enabled paid/outbound/rhythm)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "staging-guard-"));
  try {
    const badVarsCfg = {
      name: "shiguang-api",
      durable_objects: { bindings: [{ name: "USER_HUB", class_name: "UserHub" }] },
      r2_buckets: [{ binding: "MEDIA", bucket_name: "shiguang-media" }],
      env: {
        staging: {
          name: "shiguang-api-staging",
          durable_objects: { bindings: [{ name: "USER_HUB", class_name: "UserHub" }] },
          r2_buckets: [{ binding: "MEDIA", bucket_name: "shiguang-media-staging" }],
          vars: {
            APP_ENV: "development",
            PUBLIC_SHARE_ENABLED: "true",
            DISABLE_OUTBOUND_DELIVERY: "false",
            DISABLE_PAID_MODELS: "false",
            DISABLE_AUTO_RHYTHM: "false",
          },
        },
      },
    };
    const p = path.join(tmpDir, "wrangler.jsonc");
    fs.writeFileSync(p, JSON.stringify(badVarsCfg), "utf8");
    const res = runGuardCli(["--wrangler", p, "--skip-workflow", "--mode", "auto"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /APP_ENV/);
    assert.match(res.stderr, /PUBLIC_SHARE_ENABLED/);
    assert.match(res.stderr, /DISABLE_OUTBOUND_DELIVERY/);
    assert.match(res.stderr, /DISABLE_PAID_MODELS/);
    assert.match(res.stderr, /DISABLE_AUTO_RHYTHM/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rejects missing deploy credentials or staging secrets matching production hashes", () => {
  const missingRes = runGuardCli(
    ["--wrangler", wranglerPath, "--workflow", stagingWorkflowPath, "--check-env"],
    {
      CLOUDFLARE_API_TOKEN: "",
      CLOUDFLARE_ACCOUNT_ID: "",
      STAGING_APP_PASSCODE: "",
      STAGING_SESSION_SECRET: "",
      STAGING_DATA_ENCRYPTION_KEY: "",
      STAGING_URL: "",
    },
  );
  assert.equal(missingRes.status, 1);
  assert.match(missingRes.stderr, /CLOUDFLARE_API_TOKEN/);
  assert.match(missingRes.stderr, /STAGING_APP_PASSCODE/);

  const sameUrlRes = runGuardCli(
    ["--wrangler", wranglerPath, "--workflow", stagingWorkflowPath, "--check-env"],
    makeValidEnv({
      STAGING_URL: "https://shiguang.example.com",
      PROD_URL: "https://shiguang.example.com",
    }),
  );
  assert.equal(sameUrlRes.status, 1);
  assert.match(sameUrlRes.stderr, /STAGING_URL.*PROD_URL/);
});

test("workflow contract rejects pull_request triggers or missing trusted-main guard", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "staging-wf-"));
  try {
    const original = fs.readFileSync(stagingWorkflowPath, "utf8");
    const badWorkflow = original.replace("workflow_run:", "pull_request:\n  workflow_run:");
    const p = path.join(tmpDir, "staging.yml");
    fs.writeFileSync(p, badWorkflow, "utf8");
    const res = runGuardCli(["--wrangler", wranglerPath, "--workflow", p]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /pull_request/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

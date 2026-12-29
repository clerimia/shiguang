import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { candidateDigest } from "./candidate-digest.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");
const guardPath = path.join(scriptsDir, "release-guard.mjs");
const releaseWorkflowPath = path.join(repoRoot, ".github/workflows/release.yml");
const wranglerPath = path.join(repoRoot, "apps/api/wrangler.jsonc");

const BASE_SHA = "856f31a1234567890abcdef1234567890abcdef1";
const BASE_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const NOW = "2026-12-29T08:00:00.000Z";

function makeDrillEvidence(overrides = {}) {
  return {
    drill: true,
    version: "v1.0.0",
    commitSha: BASE_SHA,
    artifactSha256: BASE_DIGEST,
    acceptance: {
      environment: "isolated-staging",
      virtualDesktop: "disabled",
      sshInstall: "disabled",
      checks: Object.fromEntries(
        [
          "importRestart",
          "deviceIsolation",
          "shareRevocation",
          "pinnedDelivery",
          "modelOutage",
          "recovery",
          "signedDeviceAndTakeover",
          "feishu",
          "approvedRollback",
          "operationsPrivacy",
          "offlineReplay",
          "clientUpgrade",
          "approval",
          "realModel",
          "productionNoMock",
        ].map((name) => [
          name,
          {
            version: "v1.0.0",
            commitSha: BASE_SHA,
            artifactSha256: BASE_DIGEST,
            environment: "isolated-staging",
            status: "passed",
            expected: "fixture expectation",
            actual: "fixture observation",
            evidenceRef: `private/${name}`,
            ...(name === "recovery" ? { rpoSeconds: 86400, rtoSeconds: 7200 } : {}),
          },
        ]),
      ),
    },
    evaluatedAt: NOW,
    maxEvidenceAgeHours: 24,
    maxBackupAgeHours: 24,
    checks: {
      ciGate: { status: "success", commitSha: BASE_SHA, completedAt: "2026-12-29T07:00:00.000Z" },
      e2e: { status: "success", commitSha: BASE_SHA, completedAt: "2026-12-29T07:05:00.000Z" },
      migration: {
        status: "success",
        commitSha: BASE_SHA,
        completedAt: "2026-12-29T07:10:00.000Z",
      },
      stagingSmoke: {
        status: "success",
        commitSha: BASE_SHA,
        artifactSha256: BASE_DIGEST,
        completedAt: "2026-12-29T07:20:00.000Z",
      },
    },
    envDiff: {
      targetWorkerName: "shiguang-api",
      targetBucketName: "shiguang-media",
      unexpectedKeys: [],
    },
    backupManifest: {
      recoveryPointId: "drill-rp-20261229-01",
      bucketName: "shiguang-backup",
      prodBucketName: "shiguang-media",
      schemaVersion: 1,
      verified: true,
      checksumSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      createdAt: "2026-12-29T06:00:00.000Z",
    },
    ...overrides,
  };
}

function runGuardCli(args = []) {
  return spawnSync(process.execPath, [guardPath, ...args], {
    encoding: "utf8",
  });
}

function withTempJson(obj, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-guard-test-"));
  const file = path.join(dir, "input.json");
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
  try {
    return fn(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("digest covers lazy Web assets and Worker code independently of output directory", () => {
  withTempJson({}, (_, dir) => {
    const worker = path.join(dir, "dist-staging");
    const release = path.join(dir, "dist");
    const web = path.join(dir, "web");
    fs.mkdirSync(worker);
    fs.mkdirSync(path.join(web, "assets"), { recursive: true });
    fs.writeFileSync(path.join(worker, "index.js"), "bundle");
    fs.writeFileSync(path.join(web, "index.html"), "index");
    const initial = candidateDigest(worker, web);
    fs.renameSync(worker, release);
    assert.equal(candidateDigest(release, web), initial);
    fs.writeFileSync(path.join(web, "assets", "lazy.js"), "chunk");
    const lazy = candidateDigest(release, web);
    assert.notEqual(lazy, initial);
    fs.writeFileSync(path.join(release, "index.js"), "changed");
    assert.notEqual(candidateDigest(release, web), lazy);
  });
});

test("workflow contract: release.yml separates secretless pre-release check from protected production approval", () => {
  const res = runGuardCli(["check-workflow", "--workflow", releaseWorkflowPath]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[release-guard\] WORKFLOW PASS/);

  const workflow = fs.readFileSync(releaseWorkflowPath, "utf8");
  assert.match(workflow, /RELEASE_DIGEST: \$\{\{ needs\.pre-release-verify\.outputs\.digest \}\}/);
  assert.match(workflow, /RELEASE_COMMIT: \$\{\{ github\.sha \}\}/);
  assert.match(workflow, /RELEASE_VERSION: \$\{\{ github\.ref_name \}\}/);
  assert.match(workflow, /secrets\.RELEASE_EVIDENCE_JSON/);
  assert.match(workflow, /verify-release --evidence -/);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "release-wf-bad-"));
  try {
    const original = fs.readFileSync(releaseWorkflowPath, "utf8");
    const bad = original.replaceAll("environment: production", "environment: unguarded");
    const badPath = path.join(tmpDir, "release.yml");
    fs.writeFileSync(badPath, bad, "utf8");
    const badRes = runGuardCli(["check-workflow", "--workflow", badPath]);
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /environment:\s*production/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("passing release gate drill succeeds with matching commit, digest, checks, env diff, and verified backup", () => {
  withTempJson(makeDrillEvidence(), (file) => {
    const res = runGuardCli([
      "verify-release",
      "--evidence",
      file,
      "--wrangler",
      wranglerPath,
      "--now",
      NOW,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[release-guard\] PASS v1\.0\.0/);
  });
});

test("production rejects a valid-looking receipt for a different build or a drill", () => {
  const recent = makeDrillEvidence({ drill: false });
  const now = new Date(Date.now() - 60000).toISOString();
  recent.backupManifest.createdAt = now;
  for (const check of Object.values(recent.checks)) check.completedAt = now;
  const expected = {
    RELEASE_VERSION: recent.version,
    RELEASE_COMMIT: BASE_SHA,
    RELEASE_DIGEST: BASE_DIGEST,
  };
  function verify(receipt, patch = {}, expectedExit = 1) {
    withTempJson(receipt, (file) => {
      const result = spawnSync(
        process.execPath,
        [guardPath, "verify-release", "--evidence", file],
        {
          encoding: "utf8",
          env: { ...process.env, ...expected, ...patch },
        },
      );
      assert.equal(result.status, expectedExit, result.stdout + result.stderr);
    });
  }
  verify(recent, {}, 0);
  verify({ ...recent, backupManifest: { ...recent.backupManifest, bucketName: "other-bucket" } });
  verify({ ...recent, acceptance: undefined });
  for (const patch of [
    { status: "not_run" },
    { status: "disabled" },
    { status: "failed" },
    { actual: " " },
    { evidenceRef: "" },
    { environment: "other" },
    { version: "v1.0.1" },
    { commitSha: "b".repeat(40) },
    { artifactSha256: "c".repeat(64) },
    { rpoSeconds: 86401 },
    { rtoSeconds: 7201 },
    { rtoSeconds: null },
  ]) {
    const mixed = globalThis.structuredClone(recent);
    Object.assign(mixed.acceptance.checks.recovery, patch);
    verify(mixed);
  }
  verify(recent, { RELEASE_COMMIT: "b".repeat(40) });
  verify(recent, { RELEASE_VERSION: "v1.0.1" });
  verify(recent, { RELEASE_DIGEST: "c".repeat(64) });
  verify(recent, { RELEASE_DIGEST: "" });
  verify({ ...recent, drill: true });
  const stale = globalThis.structuredClone(recent);
  stale.maxEvidenceAgeHours = 999999;
  stale.checks.e2e.completedAt = "2000-01-01T00:00:00Z";
  verify(stale);
  verify({
    ...recent,
    backupManifest: { ...recent.backupManifest, createdAt: "2099-01-01T00:00:00Z" },
  });
});

test("rejects non-canonical tags, mismatched commit SHA, mismatched artifact digest, and missing/stale checks", () => {
  for (const badVersion of ["latest", "1.0.0", "v01.0.0", "v1.0.0-rc1"]) {
    withTempJson(makeDrillEvidence({ version: badVersion }), (file) => {
      const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /version|tag/i);
    });
  }

  const badSha = makeDrillEvidence();
  badSha.checks.e2e.commitSha = "deadbeef00000000000000000000000000000000";
  withTempJson(badSha, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /e2e.*commitSha/i);
  });

  const badDigest = makeDrillEvidence();
  badDigest.checks.stagingSmoke.artifactSha256 =
    "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
  withTempJson(badDigest, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /artifactSha256/i);
  });

  const missingMigration = makeDrillEvidence();
  delete missingMigration.checks.migration;
  withTempJson(missingMigration, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /migration/i);
  });

  const staleCi = makeDrillEvidence();
  staleCi.checks.ciGate.completedAt = "2026-12-27T00:00:00.000Z";
  withTempJson(staleCi, (file) => {
    const res = runGuardCli([
      "verify-release",
      "--evidence",
      file,
      "--wrangler",
      wranglerPath,
      "--now",
      NOW,
    ]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /stale/i);
  });
});

test("rejects missing, unverified, expired, or prod-bucket-colliding recovery points", () => {
  const noBackup = makeDrillEvidence({ backupManifest: null });
  withTempJson(noBackup, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /backup|recovery/i);
  });

  const unverified = makeDrillEvidence();
  unverified.backupManifest.verified = false;
  withTempJson(unverified, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /verified/i);
  });

  const expired = makeDrillEvidence();
  expired.backupManifest.createdAt = "2026-12-26T00:00:00.000Z";
  withTempJson(expired, (file) => {
    const res = runGuardCli([
      "verify-release",
      "--evidence",
      file,
      "--wrangler",
      wranglerPath,
      "--now",
      NOW,
    ]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /expired|stale/i);
  });

  const sameBucket = makeDrillEvidence();
  sameBucket.backupManifest.bucketName = "shiguang-media";
  withTempJson(sameBucket, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /bucket/i);
  });
});

test("rejects staging resource leakage or unexpected env drift in production release", () => {
  const leakedStaging = makeDrillEvidence({
    envDiff: {
      targetWorkerName: "shiguang-api-staging",
      targetBucketName: "shiguang-media-staging",
      unexpectedKeys: ["DISABLE_PAID_MODELS"],
    },
  });
  withTempJson(leakedStaging, (file) => {
    const res = runGuardCli(["verify-release", "--evidence", file, "--wrangler", wranglerPath]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /staging|unexpectedKeys/i);
  });
});

test("missing compatibility data cannot authorize a rollback", () => {
  withTempJson({}, (file) => {
    assert.equal(runGuardCli(["evaluate-rollback", "--plan", file]).status, 1);
  });
});

test("isolated rollback drill: smoke failure triggers safe_stop, compatible rollback allowed without data rewind", () => {
  const compatScenario = {
    smokePassed: false,
    smokeFailedStep: "moments.read",
    doClassChanged: false,
    dbBusinessVersion: 1,
    targetBusinessVersion: 1,
    dbRuntimeVersion: 1,
    targetRuntimeVersion: 1,
    activeClientProtocolVersions: [1, 2],
    targetProtocolMin: 1,
    targetProtocolMax: 2,
  };
  withTempJson(compatScenario, (file) => {
    const res = runGuardCli(["evaluate-rollback", "--plan", file]);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.action, "safe_stop_and_offer_rollback");
    assert.equal(report.rollbackAllowed, true);
    assert.equal(report.rewindPersistentData, false);
    assert.equal(report.smokeFailedStep, "moments.read");
  });
});

test("isolated rollback drill: rejects incompatible rollback on DO class, schema, runtime, or Go client protocol mismatch", () => {
  const cases = [
    {
      name: "DO class changed",
      patch: { doClassChanged: true },
      pattern: /DO class|requires_do_migration_or_maintenance/i,
    },
    {
      name: "business schema ahead",
      patch: { dbBusinessVersion: 2, targetBusinessVersion: 1 },
      pattern: /business schema/i,
    },
    {
      name: "runtime table schema ahead",
      patch: { dbRuntimeVersion: 3, targetRuntimeVersion: 2 },
      pattern: /runtime/i,
    },
    {
      name: "upgraded Go client protocol out of target range",
      patch: { activeClientProtocolVersions: [2, 3], targetProtocolMin: 1, targetProtocolMax: 2 },
      pattern: /protocol|client/i,
    },
  ];

  for (const tc of cases) {
    const plan = {
      smokePassed: false,
      smokeFailedStep: "auth.login",
      doClassChanged: false,
      dbBusinessVersion: 1,
      targetBusinessVersion: 1,
      dbRuntimeVersion: 1,
      targetRuntimeVersion: 1,
      activeClientProtocolVersions: [1, 2],
      targetProtocolMin: 1,
      targetProtocolMax: 2,
      ...tc.patch,
    };
    withTempJson(plan, (file) => {
      const res = runGuardCli(["evaluate-rollback", "--plan", file]);
      assert.equal(res.status, 1, `expected rejection for ${tc.name}`);
      assert.match(res.stderr, tc.pattern);
    });
  }
});

/* global console, process */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJsonc } from "./staging-guard.mjs";

export const CANONICAL_RELEASE_TAG_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const REQUIRED_CHECKS = ["ciGate", "e2e", "migration", "stagingSmoke"];
const REQUIRED_ACCEPTANCE_CHECKS = [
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
];
const MAX_RECOVERY_RPO_SECONDS = 86400;
const MAX_RECOVERY_RTO_SECONDS = 7200;
const isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const FORBIDDEN_PROD_SECRETS = [
  "APP_PASSCODE",
  "SESSION_SECRET",
  "DATA_ENCRYPTION_KEY",
  "DATA_ENCRYPTION_KEYRING",
  "ANTHROPIC_API_KEY",
  "LLM_API_KEY",
  "TAVILY_API_KEY",
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_VERIFICATION_TOKEN",
  "FEISHU_ENCRYPT_KEY",
  "MACHINE_TOKEN",
  "VAPID_PRIVATE_KEY",
];

function parseIsoMs(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function validateReleaseWorkflow(yamlText) {
  const errors = [];
  if (/^\s*pull_request(?:_target)?\s*:/m.test(yamlText)) {
    errors.push("Release workflow must never trigger on pull_request or pull_request_target.");
  }
  if (!/tags:\s*\n\s*-\s*['"]?v\*['"]?/.test(yamlText)) {
    errors.push("Release workflow must trigger on official version tags (`v*`).");
  }
  if (!/pre-release-verify\s*:/.test(yamlText)) {
    errors.push("Release workflow must include secretless `pre-release-verify` job.");
  }
  const preBlockMatch = yamlText.match(/ {2}pre-release-verify:[\s\S]*?(?=\n {2}[a-z0-9-]+:|\s*$)/);
  if (preBlockMatch) {
    const preBlock = preBlockMatch[0];
    if (/environment:\s*production\b/.test(preBlock)) {
      errors.push("`pre-release-verify` must NOT bind `environment: production`.");
    }
    if (/secrets\./.test(preBlock)) {
      errors.push("`pre-release-verify` must NOT read production secrets before approval.");
    }
  }
  const deployBlockMatch = yamlText.match(
    / {2}deploy-production:[\s\S]*?(?=\n {2}[a-z0-9-]+:|\s*$)/,
  );
  if (!deployBlockMatch || !/environment:\s*production\b/.test(deployBlockMatch[0])) {
    errors.push("`deploy-production` must require protected `environment: production` approval.");
  }
  const rollbackBlockMatch = yamlText.match(
    / {2}rollback-production:[\s\S]*?(?=\n {2}[a-z0-9-]+:|\s*$)/,
  );
  if (!rollbackBlockMatch || !/environment:\s*production\b/.test(rollbackBlockMatch[0])) {
    errors.push("`rollback-production` must require protected `environment: production` approval.");
  }
  if (!/release-guard\.mjs\s+verify-release/.test(yamlText)) {
    errors.push("Release workflow must execute `scripts/release-guard.mjs verify-release`.");
  }
  if (!/release-guard\.mjs\s+evaluate-rollback/.test(yamlText)) {
    errors.push("Release workflow must execute `scripts/release-guard.mjs evaluate-rollback`.");
  }
  return errors;
}

export function verifyReleaseEvidence({ evidence, wranglerConfig, nowIso }) {
  const errors = [];
  if (!evidence || typeof evidence !== "object") {
    return ["Release evidence JSON must be an object."];
  }

  const nowMs = parseIsoMs(nowIso) ?? Date.now();
  const maxEvidenceAgeMs = 24 * 3600_000;
  const maxBackupAgeMs = maxEvidenceAgeMs;

  if (typeof evidence.version !== "string" || !CANONICAL_RELEASE_TAG_RE.test(evidence.version)) {
    errors.push(
      `Release tag/version "${String(evidence.version)}" is invalid; expected canonical vX.Y.Z.`,
    );
  }
  if (typeof evidence.commitSha !== "string" || !HEX_SHA_RE.test(evidence.commitSha)) {
    errors.push("Release evidence must carry a 40-char hex commitSha.");
  }
  if (typeof evidence.artifactSha256 !== "string" || !HEX_SHA256_RE.test(evidence.artifactSha256)) {
    errors.push("Release evidence must carry a 64-char hex artifactSha256.");
  }

  // Required checks: ciGate, e2e, migration, stagingSmoke
  const checks = evidence.checks && typeof evidence.checks === "object" ? evidence.checks : {};
  for (const name of REQUIRED_CHECKS) {
    const entry = checks[name];
    if (!entry || typeof entry !== "object") {
      errors.push(`Missing required check evidence: ${name}.`);
      continue;
    }
    if (entry.status !== "success") {
      errors.push(`Required check ${name} did not succeed (status=${String(entry.status)}).`);
    }
    if (evidence.commitSha && entry.commitSha !== evidence.commitSha) {
      errors.push(
        `Check ${name} commitSha (${String(entry.commitSha)}) does not match release commitSha.`,
      );
    }
    if (name === "stagingSmoke" && evidence.artifactSha256) {
      if (entry.artifactSha256 !== evidence.artifactSha256) {
        errors.push(`Check ${name} artifactSha256 does not match built artifact digest.`);
      }
    }
    const completedMs = parseIsoMs(entry.completedAt);
    if (completedMs === null) {
      errors.push(`Check ${name} is missing a valid completedAt timestamp.`);
    } else if (completedMs > nowMs || nowMs - completedMs > maxEvidenceAgeMs) {
      errors.push(`Check ${name} evidence is stale (older than ${maxEvidenceAgeMs / 3600_000}h).`);
    }
  }

  // Environment diff & production config isolation
  const prodName = typeof wranglerConfig?.name === "string" ? wranglerConfig.name.trim() : "";
  const prodBucket = Array.isArray(wranglerConfig?.r2_buckets)
    ? wranglerConfig.r2_buckets.find((b) => b?.binding === "MEDIA")?.bucket_name
    : "";
  const prodBackupBucket = Array.isArray(wranglerConfig?.r2_buckets)
    ? wranglerConfig.r2_buckets.find((b) => b?.binding === "BACKUP_BUCKET")?.bucket_name
    : "";
  const prodVars =
    wranglerConfig?.vars && typeof wranglerConfig.vars === "object" ? wranglerConfig.vars : {};
  for (const secretKey of FORBIDDEN_PROD_SECRETS) {
    if (Object.hasOwn(prodVars, secretKey) && String(prodVars[secretKey]).trim() !== "") {
      errors.push(`Plaintext secret "${secretKey}" must not be committed in top-level vars.`);
    }
  }

  const envDiff = evidence.envDiff;
  if (!envDiff || typeof envDiff !== "object") {
    errors.push("Missing envDiff summary in release evidence.");
  } else {
    if (!prodName || envDiff.targetWorkerName !== prodName) {
      errors.push(
        `Target Worker name "${String(envDiff.targetWorkerName)}" does not match production "${prodName}".`,
      );
    }
    if (!prodBucket || envDiff.targetBucketName !== prodBucket) {
      errors.push(
        `Target R2 bucket "${String(envDiff.targetBucketName)}" does not match production "${prodBucket}".`,
      );
    }
    if (
      String(envDiff.targetWorkerName ?? "").includes("staging") ||
      String(envDiff.targetBucketName ?? "").includes("staging")
    ) {
      errors.push("Staging resource leaked into production envDiff.");
    }
    if (!Array.isArray(envDiff.unexpectedKeys) || envDiff.unexpectedKeys.length > 0) {
      errors.push("Missing or unapproved envDiff unexpectedKeys.");
    }
  }

  // Recovery point / backup manifest validation
  const backup = evidence.backupManifest;
  if (!backup || typeof backup !== "object") {
    errors.push("Missing backupManifest / recovery point; refusing production release.");
  } else {
    if (typeof backup.recoveryPointId !== "string" || !backup.recoveryPointId.trim()) {
      errors.push("backupManifest is missing recoveryPointId.");
    }
    if (backup.verified !== true) {
      errors.push("backupManifest is not verified (verified !== true); refusing release.");
    }
    if (typeof backup.checksumSha256 !== "string" || !HEX_SHA256_RE.test(backup.checksumSha256)) {
      errors.push("backupManifest is missing a valid SHA-256 checksumSha256.");
    }
    if (!backup.bucketName || (prodBucket && backup.bucketName === prodBucket)) {
      errors.push("backupManifest bucketName must be a separate isolated backup R2 bucket.");
    }
    if (prodBackupBucket && backup.bucketName !== prodBackupBucket) {
      errors.push(
        `backupManifest bucketName "${String(backup.bucketName)}" does not match production BACKUP_BUCKET "${prodBackupBucket}".`,
      );
    }
    const createdMs = parseIsoMs(backup.createdAt);
    if (createdMs === null) {
      errors.push("backupManifest is missing a valid createdAt timestamp.");
    } else if (createdMs > nowMs || nowMs - createdMs > maxBackupAgeMs) {
      errors.push(
        `backupManifest recovery point is expired (older than ${maxBackupAgeMs / 3600_000}h).`,
      );
    }
  }

  // 10-item launch acceptance matrix & P0 proof gate (#50)
  const acceptance = evidence.acceptance;
  if (!acceptance || typeof acceptance !== "object") {
    errors.push("Missing acceptance evidence matrix in release evidence.");
  } else {
    if (!isNonEmptyString(acceptance.environment)) {
      errors.push("acceptance.environment must be a non-empty string.");
    }
    for (const p1Key of ["virtualDesktop", "sshInstall"]) {
      if (acceptance[p1Key] !== "disabled" && acceptance[p1Key] !== "passed") {
        errors.push(`acceptance.${p1Key} must be "disabled" or "passed".`);
      }
    }
    const acceptanceChecks =
      acceptance.checks && typeof acceptance.checks === "object" ? acceptance.checks : {};
    for (const name of REQUIRED_ACCEPTANCE_CHECKS) {
      const entry = acceptanceChecks[name];
      if (!entry || typeof entry !== "object") {
        errors.push(`Missing required acceptance check: ${name}.`);
        continue;
      }
      if (entry.status !== "passed") {
        errors.push(`Acceptance check ${name} did not pass (status=${String(entry.status)}).`);
      }
      if (entry.version !== evidence.version) {
        errors.push(`Acceptance check ${name} version does not match release version.`);
      }
      if (entry.commitSha !== evidence.commitSha) {
        errors.push(`Acceptance check ${name} commitSha does not match release commitSha.`);
      }
      if (entry.artifactSha256 !== evidence.artifactSha256) {
        errors.push(
          `Acceptance check ${name} artifactSha256 does not match release artifactSha256.`,
        );
      }
      if (
        isNonEmptyString(acceptance.environment) &&
        entry.environment !== acceptance.environment
      ) {
        errors.push(`Acceptance check ${name} environment does not match acceptance.environment.`);
      }
      if (!isNonEmptyString(entry.expected)) {
        errors.push(`Acceptance check ${name} is missing expected outcome.`);
      }
      if (!isNonEmptyString(entry.actual)) {
        errors.push(`Acceptance check ${name} is missing actual observation.`);
      }
      if (!isNonEmptyString(entry.evidenceRef)) {
        errors.push(`Acceptance check ${name} is missing evidenceRef.`);
      }
      if (name === "recovery") {
        if (
          typeof entry.rpoSeconds !== "number" ||
          !Number.isFinite(entry.rpoSeconds) ||
          entry.rpoSeconds < 0 ||
          entry.rpoSeconds > MAX_RECOVERY_RPO_SECONDS
        ) {
          errors.push("Acceptance check recovery rpoSeconds exceeds 24h target or is invalid.");
        }
        if (
          typeof entry.rtoSeconds !== "number" ||
          !Number.isFinite(entry.rtoSeconds) ||
          entry.rtoSeconds < 0 ||
          entry.rtoSeconds > MAX_RECOVERY_RTO_SECONDS
        ) {
          errors.push("Acceptance check recovery rtoSeconds exceeds 2h target or is invalid.");
        }
      }
    }
  }

  return errors;
}

/**
 * Evaluate whether a rollback to an earlier compatible code revision is safe.
 * Never authorizes automatic rewinding of persistent SQLite or R2 data.
 */
export function evaluateRollbackPlan(plan) {
  const reasons = [];
  if (!plan || typeof plan !== "object") {
    return {
      ok: false,
      action: "safe_stop",
      rollbackAllowed: false,
      rewindPersistentData: false,
      smokeFailedStep: null,
      reasons: ["Rollback plan JSON must be an object."],
    };
  }

  const versions = [
    plan.dbBusinessVersion,
    plan.targetBusinessVersion,
    plan.dbRuntimeVersion,
    plan.targetRuntimeVersion,
    plan.targetProtocolMin,
    plan.targetProtocolMax,
  ];
  if (
    typeof plan.doClassChanged !== "boolean" ||
    typeof plan.smokePassed !== "boolean" ||
    !Array.isArray(plan.activeClientProtocolVersions) ||
    !versions.every((n) => Number.isSafeInteger(n) && n > 0) ||
    plan.targetProtocolMin > plan.targetProtocolMax
  ) {
    reasons.push("Required schema, protocol or compatibility evidence missing or invalid.");
  }
  if (plan.doClassChanged === true) {
    reasons.push(
      "DO class binding changed (requires_do_migration_or_maintenance); code rollback refused.",
    );
  }
  if (
    typeof plan.dbBusinessVersion === "number" &&
    typeof plan.targetBusinessVersion === "number" &&
    plan.dbBusinessVersion > plan.targetBusinessVersion
  ) {
    reasons.push(
      `Business schema v${plan.dbBusinessVersion} is ahead of rollback target v${plan.targetBusinessVersion}; forward-fix required.`,
    );
  }
  if (
    typeof plan.dbRuntimeVersion === "number" &&
    typeof plan.targetRuntimeVersion === "number" &&
    plan.dbRuntimeVersion > plan.targetRuntimeVersion
  ) {
    reasons.push(
      `Runtime table schema v${plan.dbRuntimeVersion} is ahead of rollback target v${plan.targetRuntimeVersion}; forward-fix required.`,
    );
  }

  const activeClients = Array.isArray(plan.activeClientProtocolVersions)
    ? plan.activeClientProtocolVersions
    : [];
  const minP = Number(plan.targetProtocolMin);
  const maxP = Number(plan.targetProtocolMax);
  for (const proto of activeClients) {
    if (!Number.isInteger(proto) || proto < minP || proto > maxP) {
      reasons.push(
        `Active upgraded Go client protocol v${proto} is outside target server range ${minP}..${maxP}; rollback refused.`,
      );
    }
  }

  const rollbackAllowed = reasons.length === 0;
  const smokeFailedStep = plan.smokePassed === false ? (plan.smokeFailedStep ?? "unknown") : null;

  return {
    ok: rollbackAllowed,
    action: rollbackAllowed
      ? plan.smokePassed === false
        ? "safe_stop_and_offer_rollback"
        : "rollback_allowed"
      : "safe_stop_forward_fix_required",
    rollbackAllowed,
    rewindPersistentData: false,
    smokeFailedStep,
    reasons,
  };
}

function parseCliArgs(argv) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const command = argv[0];
  const args = {
    command,
    workflowPath: path.join(repoRoot, ".github/workflows/release.yml"),
    wranglerPath: path.join(repoRoot, "apps/api/wrangler.jsonc"),
    evidencePath: null,
    planPath: null,
    nowIso: null,
  };
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--workflow" && argv[i + 1]) args.workflowPath = argv[++i];
    else if (token === "--wrangler" && argv[i + 1]) args.wranglerPath = argv[++i];
    else if (token === "--evidence" && argv[i + 1]) args.evidencePath = argv[++i];
    else if (token === "--plan" && argv[i + 1]) args.planPath = argv[++i];
    else if (token === "--now" && argv[i + 1]) args.nowIso = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${token}`);
  }
  return args;
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);

  if (args.command === "check-workflow") {
    const yamlText = fs.readFileSync(args.workflowPath, "utf8");
    const errors = validateReleaseWorkflow(yamlText);
    if (errors.length === 0) {
      console.log("[release-guard] WORKFLOW PASS: release approval gates verified.");
      return 0;
    }
    console.error(`[release-guard] WORKFLOW FAIL (${errors.length} error(s)):`);
    for (const err of errors) console.error(`  - ${err}`);
    return 1;
  }

  if (args.command === "verify-release") {
    if (!args.evidencePath) throw new Error("--evidence <path> is required for verify-release");
    const evidence = JSON.parse(
      fs.readFileSync(args.evidencePath === "-" ? 0 : args.evidencePath, "utf8"),
    );
    const wranglerConfig = parseJsonc(fs.readFileSync(args.wranglerPath, "utf8"));
    const { RELEASE_VERSION, RELEASE_COMMIT, RELEASE_DIGEST } = process.env;
    const drill =
      evidence?.drill === true &&
      args.nowIso &&
      !RELEASE_VERSION &&
      !RELEASE_COMMIT &&
      !RELEASE_DIGEST;
    const errors = verifyReleaseEvidence({
      evidence,
      wranglerConfig,
      nowIso: drill ? args.nowIso : null,
    });
    if (
      !drill &&
      (args.nowIso ||
        evidence?.drill ||
        !RELEASE_VERSION ||
        !RELEASE_COMMIT ||
        !RELEASE_DIGEST ||
        evidence?.version !== RELEASE_VERSION ||
        evidence?.commitSha !== RELEASE_COMMIT ||
        evidence?.artifactSha256 !== RELEASE_DIGEST)
    ) {
      errors.push(
        "Release version, commitSha and artifactSha256 must match the current non-drill candidate.",
      );
    }
    if (errors.length === 0) {
      console.log(
        `[release-guard] PASS ${evidence.version} (${evidence.commitSha.slice(0, 7)}): all release gates satisfied.`,
      );
      return 0;
    }
    console.error(`[release-guard] FAIL (${errors.length} error(s)):`);
    if (args.evidencePath !== "-") for (const err of errors) console.error(`  - ${err}`);
    return 1;
  }

  if (args.command === "evaluate-rollback") {
    if (!args.planPath) throw new Error("--plan <path> is required for evaluate-rollback");
    const plan = JSON.parse(fs.readFileSync(args.planPath === "-" ? 0 : args.planPath, "utf8"));
    const report = evaluateRollbackPlan(plan);
    if (report.ok) {
      console.log(args.planPath === "-" ? report.action : JSON.stringify(report, null, 2));
      return 0;
    }
    console.error(`[release-guard] ROLLBACK REJECTED (${report.reasons.length} blocker(s)):`);
    if (args.planPath !== "-") for (const reason of report.reasons) console.error(`  - ${reason}`);
    return 1;
  }

  throw new Error(
    `Unknown command "${String(args.command)}" (expected check-workflow | verify-release | evaluate-rollback).`,
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(
      process.argv.includes("-")
        ? "[release-guard] Invalid private evidence."
        : `[release-guard] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

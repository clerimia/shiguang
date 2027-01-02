/* global console, process, URL */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORBIDDEN_PLAIN_SECRETS = [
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

const REQUIRED_DEPLOY_SECRETS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "STAGING_APP_PASSCODE",
  "STAGING_SESSION_SECRET",
  "STAGING_DATA_ENCRYPTION_KEY",
  "STAGING_URL",
];

/**
 * Strip `//` and `/* *\/` comments and trailing commas from JSONC safely
 * while preserving URLs and string literals.
 */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  // Remove trailing commas outside strings.
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeOrigin(rawUrl) {
  const parsed = new URL(rawUrl);
  return parsed.origin.toLowerCase();
}

export function validateWranglerStagingConfig(config, mode = "auto") {
  const errors = [];
  if (!config || typeof config !== "object") {
    return ["wrangler.jsonc must parse to an object."];
  }

  const prodName = typeof config.name === "string" ? config.name.trim() : "";
  if (!prodName) errors.push("Top-level production Worker name is missing.");

  const staging = config.env?.staging;
  if (!staging || typeof staging !== "object") {
    errors.push("Missing isolated `env.staging` configuration in wrangler.jsonc.");
    return errors;
  }

  const stagingName = typeof staging.name === "string" ? staging.name.trim() : "";
  if (!stagingName) {
    errors.push("`env.staging.name` (staging Worker name) is required.");
  } else if (stagingName === prodName) {
    errors.push(`Staging Worker name "${stagingName}" must not match production "${prodName}".`);
  }

  // Check routes isolation.
  const prodRoutes = new Set(
    (Array.isArray(config.routes) ? config.routes : []).map((r) => JSON.stringify(r)),
  );
  const stagingRoutes = Array.isArray(staging.routes) ? staging.routes : [];
  for (const route of stagingRoutes) {
    if (prodRoutes.has(JSON.stringify(route))) {
      errors.push("Staging route overlaps with production routes.");
    }
  }

  // Check Durable Object isolation.
  const doBindings = Array.isArray(staging.durable_objects?.bindings)
    ? staging.durable_objects.bindings
    : [];
  const userHubBinding = doBindings.find((b) => b && b.name === "USER_HUB");
  if (!userHubBinding) {
    errors.push("`env.staging.durable_objects.bindings` must bind `USER_HUB`.");
  } else {
    if (userHubBinding.class_name !== "UserHub") {
      errors.push("`env.staging` USER_HUB binding must target class_name `UserHub`.");
    }
    if (userHubBinding.script_name) {
      errors.push(
        `Staging USER_HUB must not reference external script_name "${userHubBinding.script_name}".`,
      );
    }
  }

  // Check R2 bucket isolation.
  const prodBuckets = new Set(
    (Array.isArray(config.r2_buckets) ? config.r2_buckets : [])
      .map((b) => b?.bucket_name)
      .filter((n) => typeof n === "string" && n.trim()),
  );
  const stagingBuckets = Array.isArray(staging.r2_buckets) ? staging.r2_buckets : [];
  const mediaBucket = stagingBuckets.find((b) => b && b.binding === "MEDIA");
  if (
    !mediaBucket ||
    typeof mediaBucket.bucket_name !== "string" ||
    !mediaBucket.bucket_name.trim()
  ) {
    errors.push("`env.staging.r2_buckets` must define a non-empty `MEDIA` bucket_name.");
  } else {
    if (prodBuckets.has(mediaBucket.bucket_name)) {
      errors.push(
        `Staging MEDIA bucket "${mediaBucket.bucket_name}" matches production R2 bucket.`,
      );
    }
    if (
      typeof mediaBucket.preview_bucket_name === "string" &&
      prodBuckets.has(mediaBucket.preview_bucket_name)
    ) {
      errors.push(
        `Staging MEDIA preview_bucket_name "${mediaBucket.preview_bucket_name}" matches production.`,
      );
    }
  }

  const backup = stagingBuckets.find((b) => b?.binding === "BACKUP_BUCKET");
  if (
    !backup?.bucket_name?.trim() ||
    backup.bucket_name === mediaBucket?.bucket_name ||
    prodBuckets.has(backup.bucket_name) ||
    prodBuckets.has(backup.preview_bucket_name) ||
    (backup.preview_bucket_name === mediaBucket?.bucket_name && backup.preview_bucket_name)
  ) {
    errors.push(
      "Staging BACKUP_BUCKET must be separate from staging MEDIA and production buckets.",
    );
  }
  if (mode === "auto" && staging.triggers?.crons?.length !== 0) {
    errors.push("Auto staging must explicitly disable scheduled backups.");
  }

  // Check vars & safety defaults.
  const vars = staging.vars && typeof staging.vars === "object" ? staging.vars : {};
  if (vars.APP_ENV === "development") {
    errors.push("`env.staging.vars.APP_ENV` must not be `development` (keeps auth/CSRF strict).");
  }
  for (const forbiddenKey of FORBIDDEN_PLAIN_SECRETS) {
    if (Object.hasOwn(vars, forbiddenKey) && String(vars[forbiddenKey]).trim() !== "") {
      errors.push(`Secret "${forbiddenKey}" must never be committed in wrangler.jsonc vars.`);
    }
  }

  if (mode === "auto") {
    if (vars.PUBLIC_SHARE_ENABLED !== "false") {
      errors.push('`env.staging.vars.PUBLIC_SHARE_ENABLED` must default to `"false"`.');
    }
    if (vars.DISABLE_OUTBOUND_DELIVERY !== "true") {
      errors.push('`env.staging.vars.DISABLE_OUTBOUND_DELIVERY` must default to `"true"`.');
    }
    if (vars.DISABLE_PAID_MODELS !== "true") {
      errors.push('`env.staging.vars.DISABLE_PAID_MODELS` must default to `"true"`.');
    }
    if (vars.DISABLE_AUTO_RHYTHM !== "true") {
      errors.push('`env.staging.vars.DISABLE_AUTO_RHYTHM` must default to `"true"`.');
    }
  }

  return errors;
}

export function validateStagingWorkflow(yamlText) {
  const errors = [];
  if (/^\s*pull_request(?:_target)?\s*:/m.test(yamlText)) {
    errors.push("Staging workflow must never trigger on `pull_request` or `pull_request_target`.");
  }
  if (!/workflow_run\s*:/.test(yamlText)) {
    errors.push("Staging workflow must gate automatic deploy on `workflow_run` completion.");
  }
  if (!/github\.event\.workflow_run\.conclusion\s*==\s*['"]success['"]/.test(yamlText)) {
    errors.push("Staging workflow must require `workflow_run.conclusion == 'success'`.");
  }
  if (!/github\.event\.workflow_run\.head_branch\s*==\s*['"]main['"]/.test(yamlText)) {
    errors.push("Staging workflow must require `workflow_run.head_branch == 'main'`.");
  }
  if (!/github\.event\.workflow_run\.event\s*==\s*['"]push['"]/.test(yamlText)) {
    errors.push("Staging workflow must reject non-push `workflow_run` events (e.g. fork PRs).");
  }
  if (
    !/environment:\s*staging\b/.test(yamlText) ||
    !/environment:\s*staging-real\b/.test(yamlText)
  ) {
    errors.push(
      "Staging workflow must isolate `staging` and protected `staging-real` environments.",
    );
  }
  return errors;
}

export function validateDeployEnvironment(env) {
  const errors = [];
  for (const key of REQUIRED_DEPLOY_SECRETS) {
    if (!env[key] || !String(env[key]).trim()) {
      errors.push(`Missing required staging deployment variable/secret: ${key}.`);
    }
  }

  if (env.STAGING_URL && env.PROD_URL) {
    try {
      const stagingOrigin = normalizeOrigin(env.STAGING_URL);
      const prodOrigin = normalizeOrigin(env.PROD_URL);
      if (stagingOrigin === prodOrigin) {
        errors.push("`STAGING_URL` must not resolve to the same origin as `PROD_URL`.");
      }
    } catch {
      errors.push("`STAGING_URL` or `PROD_URL` is not a valid URL.");
    }
  } else if (env.STAGING_URL) {
    try {
      new URL(env.STAGING_URL);
    } catch {
      errors.push("`STAGING_URL` is not a valid URL.");
    }
  }

  const secretCollisionPairs = [
    ["STAGING_APP_PASSCODE", "PROD_APP_PASSCODE_SHA256"],
    ["STAGING_SESSION_SECRET", "PROD_SESSION_SECRET_SHA256"],
    ["STAGING_DATA_ENCRYPTION_KEY", "PROD_DATA_ENCRYPTION_KEY_SHA256"],
  ];
  for (const [stagingKey, prodHashKey] of secretCollisionPairs) {
    const stagingVal = env[stagingKey]?.trim();
    const prodHash = env[prodHashKey]?.trim().toLowerCase();
    if (stagingVal && prodHash && sha256Hex(stagingVal) === prodHash) {
      errors.push(`${stagingKey} must be distinct from production (${prodHashKey} matched).`);
    }
  }

  return errors;
}

function parseArgs(argv) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = {
    wranglerPath: path.join(repoRoot, "apps/api/wrangler.jsonc"),
    workflowPath: path.join(repoRoot, ".github/workflows/staging.yml"),
    mode: "auto",
    checkEnv: false,
    skipWorkflow: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--wrangler" && argv[i + 1]) args.wranglerPath = argv[++i];
    else if (token === "--workflow" && argv[i + 1]) args.workflowPath = argv[++i];
    else if (token === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (token === "--check-env") args.checkEnv = true;
    else if (token === "--skip-workflow") args.skipWorkflow = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (args.mode !== "auto" && args.mode !== "real") {
    throw new Error(`Invalid --mode "${args.mode}" (expected "auto" or "real").`);
  }
  return args;
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const wranglerConfig = parseJsonc(fs.readFileSync(args.wranglerPath, "utf8"));
  const errors = [...validateWranglerStagingConfig(wranglerConfig, args.mode)];

  if (!args.skipWorkflow) {
    const yamlText = fs.readFileSync(args.workflowPath, "utf8");
    errors.push(...validateStagingWorkflow(yamlText));
  }

  if (args.checkEnv) {
    errors.push(...validateDeployEnvironment(env));
  }

  if (errors.length === 0) {
    console.log(
      `[staging-guard] PASS (mode=${args.mode}, checkEnv=${args.checkEnv}): staging isolation verified.`,
    );
    return 0;
  }

  console.error(`[staging-guard] FAIL (${errors.length} error(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  return 1;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(
      `[staging-guard] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

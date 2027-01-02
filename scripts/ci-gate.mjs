/* global console, process */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const GATE_JOB_ID = "ci-gate";

export const REQUIRED_CI_JOBS = [
  "format",
  "lint",
  "typecheck",
  "architecture",
  "tools",
  "test-shared",
  "test-machine",
  "test-web",
  "test-api",
  "installer-sandbox",
  "go-machine",
  "browser",
  "build",
];

/**
 * Parse top-level job IDs and `ci-gate.needs` from `.github/workflows/ci.yml`
 * without requiring external YAML dependencies.
 */
export function extractWorkflowGateContract(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const workflowJobs = [];
  const ciGateNeeds = [];

  let inJobs = false;
  let currentJob = null;
  let inGateNeeds = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inJobs = trimmed === "jobs:";
      currentJob = null;
      inGateNeeds = false;
      continue;
    }

    if (!inJobs) continue;

    if (indent === 2 && trimmed.endsWith(":")) {
      currentJob = trimmed.slice(0, -1).trim();
      workflowJobs.push(currentJob);
      inGateNeeds = false;
      continue;
    }

    if (currentJob === GATE_JOB_ID && indent === 4) {
      if (trimmed === "needs:") {
        inGateNeeds = true;
        continue;
      }
      if (trimmed.startsWith("needs:")) {
        inGateNeeds = false;
        const inline = trimmed.slice("needs:".length).trim();
        if (inline.startsWith("[") && inline.endsWith("]")) {
          for (const item of inline.slice(1, -1).split(",")) {
            const jobId = item.trim();
            if (jobId) ciGateNeeds.push(jobId);
          }
        } else if (inline) {
          ciGateNeeds.push(inline);
        }
        continue;
      }
      inGateNeeds = false;
      continue;
    }

    if (currentJob === GATE_JOB_ID && inGateNeeds && indent >= 6 && trimmed.startsWith("-")) {
      const jobId = trimmed.slice(1).trim();
      if (jobId) ciGateNeeds.push(jobId);
    }
  }

  return {
    workflowJobs,
    nonGateJobs: workflowJobs.filter((id) => id !== GATE_JOB_ID),
    ciGateNeeds,
  };
}

function validateWorkflowWiring(requiredJobs, workflowContract) {
  const errors = [];
  if (!workflowContract) return errors;

  const { workflowJobs, nonGateJobs, ciGateNeeds } = workflowContract;
  if (!workflowJobs.includes(GATE_JOB_ID)) {
    errors.push(`Workflow is missing summary gate job "${GATE_JOB_ID}".`);
  }

  const requiredSet = new Set(requiredJobs);
  const nonGateSet = new Set(nonGateJobs);
  const gateNeedsSet = new Set(ciGateNeeds);

  for (const jobId of nonGateJobs) {
    if (!gateNeedsSet.has(jobId)) {
      errors.push(`Workflow job "${jobId}" is not wired into "${GATE_JOB_ID}.needs".`);
    }
    if (!requiredSet.has(jobId)) {
      errors.push(`Workflow job "${jobId}" is not listed in REQUIRED_CI_JOBS.`);
    }
  }

  for (const jobId of requiredJobs) {
    if (!nonGateSet.has(jobId)) {
      errors.push(`Required job "${jobId}" is missing from workflow jobs.`);
    }
    if (!gateNeedsSet.has(jobId)) {
      errors.push(`Required job "${jobId}" is missing from "${GATE_JOB_ID}.needs".`);
    }
  }

  return errors;
}

/**
 * Evaluate the GitHub Actions `needs` payload against required CI jobs.
 * Missing, cancelled, skipped, failed, or unknown job results all fail the gate.
 */
export function evaluateGate({ needs, requiredJobs = REQUIRED_CI_JOBS, workflowContract = null }) {
  if (!Array.isArray(requiredJobs) || requiredJobs.length === 0) {
    return {
      ok: false,
      results: [],
      failures: [
        { jobId: "(config)", status: "invalid", reason: "requiredJobs must be non-empty" },
      ],
      contractErrors: ["requiredJobs must be non-empty"],
      summaryMarkdown: "## CI Summary Gate\n\nGate configuration error: `requiredJobs` is empty.\n",
    };
  }

  const contractErrors = validateWorkflowWiring(requiredJobs, workflowContract);

  if (!needs || typeof needs !== "object" || Array.isArray(needs)) {
    return {
      ok: false,
      results: [],
      failures: [
        {
          jobId: "(payload)",
          status: "invalid",
          reason: "CI_NEEDS_JSON must be a JSON object mapping job IDs to job outcomes",
        },
      ],
      contractErrors,
      summaryMarkdown: "## CI Summary Gate\n\nInvalid `CI_NEEDS_JSON` payload; refusing to pass.\n",
    };
  }

  const results = [];
  const failures = [];

  for (const jobId of requiredJobs) {
    const hasEntry = Object.hasOwn(needs, jobId);
    const entry = hasEntry ? needs[jobId] : undefined;
    const rawResult =
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof entry.result === "string"
        ? entry.result
        : null;

    if (!hasEntry || !rawResult) {
      const reason = hasEntry ? "missing or empty job result" : "required job missing from needs";
      results.push({ jobId, status: "missing", passed: false, reason });
      failures.push({ jobId, status: "missing", reason });
      continue;
    }

    if (rawResult === "success") {
      results.push({ jobId, status: "success", passed: true, reason: "passed" });
      continue;
    }

    const status = ["failure", "cancelled", "skipped"].includes(rawResult) ? rawResult : "unknown";
    const reason = `job ended with "${status}" (expected "success")`;
    results.push({ jobId, status, passed: false, reason });
    failures.push({ jobId, status, reason });
  }

  for (const err of contractErrors) {
    failures.push({ jobId: "(workflow)", status: "contract_error", reason: err });
  }

  const ok = failures.length === 0;
  const lines = [
    "## CI Summary Gate",
    "",
    ok
      ? `All ${requiredJobs.length} required CI jobs succeeded.`
      : `Gate failed (${failures.length} issue(s) detected):`,
    "",
    "| Job | Status | Verdict |",
    "| --- | --- | --- |",
    ...results.map((r) => `| \`${r.jobId}\` | \`${r.status}\` | ${r.passed ? "PASS" : "FAIL"} |`),
  ];

  if (contractErrors.length > 0) {
    lines.push("", "### Workflow Wiring Errors", ...contractErrors.map((e) => `- ${e}`));
  }

  return {
    ok,
    results,
    failures,
    contractErrors,
    summaryMarkdown: `${lines.join("\n")}\n`,
  };
}

function parseCliArgs(argv) {
  const args = {
    workflowPath: null,
    needsFile: null,
    skipWorkflowCheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--workflow" && argv[i + 1]) {
      args.workflowPath = argv[++i];
    } else if (token === "--needs-file" && argv[i + 1]) {
      args.needsFile = argv[++i];
    } else if (token === "--skip-workflow-check") {
      args.skipWorkflowCheck = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${token}`);
    }
  }
  return args;
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  const args = parseCliArgs(argv);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const workflowPath = args.workflowPath ?? path.join(repoRoot, ".github", "workflows", "ci.yml");

  let workflowContract = null;
  if (!args.skipWorkflowCheck) {
    const yamlText = fs.readFileSync(workflowPath, "utf8");
    workflowContract = extractWorkflowGateContract(yamlText);
  }

  const rawJson = args.needsFile
    ? fs.readFileSync(args.needsFile, "utf8")
    : (env.CI_NEEDS_JSON ?? "");

  let parsedNeeds = null;
  let parseError = null;
  if (!rawJson.trim()) {
    parseError = "CI_NEEDS_JSON is empty or unset";
  } else {
    try {
      parsedNeeds = JSON.parse(rawJson);
    } catch {
      parseError = "Failed to parse CI_NEEDS_JSON";
    }
  }

  const evaluation = parseError
    ? {
        ok: false,
        results: [],
        failures: [{ jobId: "(payload)", status: "invalid", reason: parseError }],
        contractErrors: validateWorkflowWiring(REQUIRED_CI_JOBS, workflowContract),
        summaryMarkdown: `## CI Summary Gate\n\n${parseError}\n`,
      }
    : evaluateGate({
        needs: parsedNeeds,
        requiredJobs: REQUIRED_CI_JOBS,
        workflowContract,
      });

  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, evaluation.summaryMarkdown, "utf8");
  }

  if (evaluation.ok) {
    console.log(`[ci-gate] PASS: all ${REQUIRED_CI_JOBS.length} required jobs succeeded.`);
    return 0;
  }

  console.error("[ci-gate] FAIL:");
  for (const failure of evaluation.failures) {
    console.error(`  - ${failure.jobId} [${failure.status}]: ${failure.reason}`);
  }
  return 1;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(`[ci-gate] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateGate,
  extractWorkflowGateContract,
  GATE_JOB_ID,
  REQUIRED_CI_JOBS,
} from "./ci-gate.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");
const workflowPath = path.join(repoRoot, ".github", "workflows", "ci.yml");
const gateCliPath = path.join(scriptsDir, "ci-gate.mjs");

function makeAllPassingNeeds(jobs = REQUIRED_CI_JOBS) {
  return Object.fromEntries(jobs.map((jobId) => [jobId, { result: "success", outputs: {} }]));
}

function runGateCli(needsPayload, customWorkflowPath = workflowPath) {
  return spawnSync(process.execPath, [gateCliPath, "--workflow", customWorkflowPath], {
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: undefined,
      CI_NEEDS_JSON: typeof needsPayload === "string" ? needsPayload : JSON.stringify(needsPayload),
    },
    encoding: "utf8",
  });
}

test("workflow contract: all CI jobs are wired into ci-gate without secrets", () => {
  const yamlText = fs.readFileSync(workflowPath, "utf8");
  const contract = extractWorkflowGateContract(yamlText);

  assert.ok(contract.workflowJobs.includes(GATE_JOB_ID));
  assert.deepEqual(contract.nonGateJobs, [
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
  ]);
  assert.deepEqual(contract.nonGateJobs, REQUIRED_CI_JOBS);
  assert.deepEqual(contract.ciGateNeeds, REQUIRED_CI_JOBS);
  assert.match(yamlText, /if:\s*always\(\)/);
  assert.doesNotMatch(yamlText, /secrets\./, "Regular PR CI must not require secrets");
  assert.match(yamlText, /cache-dependency-path:\s*pnpm-lock\.yaml/);
  assert.match(yamlText, /cache-dependency-path:\s*apps\/machine\/go\/go\.sum/);
});

test("passing simulation: gate succeeds only when every required job is success", () => {
  const yamlText = fs.readFileSync(workflowPath, "utf8");
  const contract = extractWorkflowGateContract(yamlText);
  const evaluation = evaluateGate({
    needs: makeAllPassingNeeds(),
    workflowContract: contract,
  });

  assert.equal(evaluation.ok, true);
  assert.equal(evaluation.failures.length, 0);
  assert.equal(evaluation.results.length, REQUIRED_CI_JOBS.length);

  const cli = runGateCli(makeAllPassingNeeds());
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /PASS: all 13 required jobs succeeded/);
});

test("intentional failure: single failed job fails gate and pinpoints job ID", () => {
  const needs = makeAllPassingNeeds();
  needs["test-api"] = { result: "failure", outputs: {} };

  const cli = runGateCli(needs);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /test-api \[failure\]/);
});

test("intentional failure: cancelled job cannot pass the gate", () => {
  const needs = makeAllPassingNeeds();
  needs["go-machine"] = { result: "cancelled", outputs: {} };

  const cli = runGateCli(needs);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /go-machine \[cancelled\]/);
});

test("intentional failure: abnormally skipped job cannot pass the gate", () => {
  const needs = makeAllPassingNeeds();
  needs["installer-sandbox"] = { result: "skipped", outputs: {} };

  const cli = runGateCli(needs);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /installer-sandbox \[skipped\]/);
});

test("intentional failure: missing required job in needs fails the gate", () => {
  const needs = makeAllPassingNeeds();
  delete needs.build;

  const cli = runGateCli(needs);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /build \[missing\]: required job missing from needs/);
});

test("未知或带空白的结果不能通过，摘要及 stderr 不回显任意载荷", () => {
  for (const value of [" success ", "unknown-private-sentinel", "{private-sentinel"]) {
    const needs = makeAllPassingNeeds();
    needs.build.result = value;
    const evaluation = evaluateGate({ needs });
    assert.equal(evaluation.ok, false);
    assert.doesNotMatch(evaluation.summaryMarkdown, /private-sentinel/);
    const cli = runGateCli(value.startsWith("{") ? value : needs);
    assert.equal(cli.status, 1);
    assert.doesNotMatch(cli.stderr, /private-sentinel/);
  }
});

test("intentional failure: invalid or empty CI_NEEDS_JSON fails closed", () => {
  for (const badInput of ["", "not-json", "[]", "null"]) {
    const cli = runGateCli(badInput);
    assert.equal(cli.status, 1, `expected failure for payload ${JSON.stringify(badInput)}`);
    assert.match(cli.stderr, /\[ci-gate\] FAIL:/);
  }
});

test("intentional failure: workflow drift (job omitted from ci-gate.needs) fails the gate", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-gate-drift-"));
  try {
    const originalYaml = fs.readFileSync(workflowPath, "utf8");
    const driftedYaml = originalYaml.replace("      - build\n", "");
    const driftedPath = path.join(tempDir, "ci.yml");
    fs.writeFileSync(driftedPath, driftedYaml, "utf8");

    const cli = runGateCli(makeAllPassingNeeds(), driftedPath);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /"build" is not wired into "ci-gate\.needs"/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

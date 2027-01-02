/* global console, process */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CANONICAL_VERSION_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SECRET_OR_PRIVATE_RE =
  /(https?:\/\/\S+|bearer\s+\S+|sk-[A-Za-z0-9_-]+|shiguang_session=|token=|api[_-]?key=|BEGIN [A-Z ]*PRIVATE KEY)/i;
const ALLOWED_GATES = ["ciGate", "e2e", "migration", "stagingSmoke", "backupCheck"];

/**
 * Render a redacted public release archive containing only version, commit,
 * protocol range, compatibility range, and pass/fail gate conclusions.
 * All instance IDs, buckets, recovery manifests, URLs, and credentials are omitted.
 */
export function buildPublicReleaseArchive(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Release archive input must be an object.");
  }
  if (typeof input.version !== "string" || !CANONICAL_VERSION_RE.test(input.version)) {
    throw new Error("Invalid release version (expected vX.Y.Z).");
  }
  if (typeof input.commitSha !== "string" || !/^[0-9a-f]{40}$/i.test(input.commitSha)) {
    throw new Error("Release archive requires a 40-char hex commitSha.");
  }

  if (
    input.note != null ||
    typeof input.minimumGoClient !== "string" ||
    !CANONICAL_VERSION_RE.test(input.minimumGoClient)
  ) {
    throw new Error("Private notes and arbitrary client labels are prohibited in public archives.");
  }
  if (
    ![
      input.protocolMin,
      input.protocolMax,
      input.businessSchemaVersion,
      input.runtimeSchemaVersion,
    ].every((value) => Number.isSafeInteger(value) && value > 0) ||
    input.protocolMin > input.protocolMax
  ) {
    throw new Error("Missing or invalid protocol or schema compatibility range.");
  }

  const shortSha = input.commitSha.slice(0, 7);
  const protocolRange = `${Number(input.protocolMin)}..${Number(input.protocolMax)}`;
  const minClient = input.minimumGoClient;
  const businessSchema = input.businessSchemaVersion;
  const runtimeSchema = input.runtimeSchemaVersion;
  const rollbackSafe =
    input.rollbackSafe === true ? "yes (code only, no data rewind)" : "no (forward-fix required)";

  const gates = input.gates && typeof input.gates === "object" ? input.gates : {};
  const gateRows = ALLOWED_GATES.map((key) => {
    const raw = gates[key];
    const verdict =
      raw === "pass" || raw === "success" ? "pass" : raw === "fail" ? "fail" : "missing";
    return `| \`${key}\` | \`${verdict}\` |`;
  });

  const lines = [
    `# Release ${input.version}`,
    "",
    `- **Commit**: \`${shortSha}\` (\`${input.commitSha}\`)`,
    `- **Protocol Range**: \`${protocolRange}\``,
    `- **Minimum Go Client**: \`${minClient}\``,
    `- **Schema Compatibility**: business \`v${businessSchema}\`, runtime \`v${runtimeSchema}\``,
    `- **Rollback Eligible**: ${rollbackSafe}`,
    "",
    "## Redacted Gate Summary",
    "",
    "| Gate | Status |",
    "| --- | --- |",
    ...gateRows,
    "",
    "> Operational evidence (instance identifiers, R2 bucket names, recovery manifests, and raw logs) is retained privately outside this public archive.",
    "",
  ];

  const markdown = lines.join("\n");
  if (SECRET_OR_PRIVATE_RE.test(markdown)) {
    throw new Error("Generated release archive failed private/secret leak check.");
  }
  return markdown;
}

export function runCli(argv = process.argv.slice(2)) {
  let inputPath = null;
  let outputPath = null;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--input" && argv[i + 1]) inputPath = argv[++i];
    else if (token === "--output" && argv[i + 1]) outputPath = argv[++i];
    else throw new Error(`Unknown or incomplete argument: ${token}`);
  }
  if (!inputPath) throw new Error("--input <path> is required.");
  const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const markdown = buildPublicReleaseArchive(input);
  if (outputPath) {
    fs.writeFileSync(outputPath, markdown, "utf8");
  } else {
    process.stdout.write(markdown);
  }
  return 0;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(
      `[release-archive] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

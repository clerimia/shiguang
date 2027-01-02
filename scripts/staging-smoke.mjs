/* global console, fetch, process, URL */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function extractSessionCookie(setCookieHeader) {
  if (!setCookieHeader) return null;
  const match = setCookieHeader.match(/(shiguang_session=[^;\s]+)/);
  return match ? match[1] : null;
}

function smokeFailure(step, detail) {
  const err = new Error(detail);
  err.step = step;
  return err;
}

export async function runStagingSmoke({
  baseUrl,
  passcode,
  commitSha = "local",
  runId = String(Date.now()),
  fetchImpl = fetch,
}) {
  if (!baseUrl || !passcode) {
    throw smokeFailure("config", "STAGING_URL and STAGING_APP_PASSCODE are required");
  }

  const origin = new URL(baseUrl).origin;
  const shortSha = commitSha.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "local";
  const safeRunId =
    String(runId)
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 24) || "run";
  const clientEventId = `smoke_${shortSha}_${safeRunId}`;
  const syntheticContent = `[staging-smoke] sha=${shortSha} run=${safeRunId}`;
  const steps = [];

  // 1. Auth config
  const configRes = await fetchImpl(`${origin}/api/auth/config`);
  if (!configRes.ok) {
    throw smokeFailure("auth.config", `GET /api/auth/config returned ${configRes.status}`);
  }
  const configJson = await configRes.json();
  if (configJson?.auth_mode !== "passcode" || configJson?.configured !== true) {
    throw smokeFailure("auth.config", "auth_mode=passcode and configured=true required in staging");
  }
  steps.push({ step: "auth.config", status: configRes.status, ok: true });

  // 2. Unauthenticated guard
  const unauthRes = await fetchImpl(`${origin}/api/moments?limit=1`);
  if (unauthRes.status !== 401) {
    throw smokeFailure(
      "auth.unauth_guard",
      `expected 401 without session cookie, got ${unauthRes.status}`,
    );
  }
  steps.push({ step: "auth.unauth_guard", status: unauthRes.status, ok: true });

  // 3. Passcode login
  const loginRes = await fetchImpl(`${origin}/api/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
    },
    body: JSON.stringify({ passcode }),
  });
  if (loginRes.status !== 200) {
    throw smokeFailure("auth.login", `POST /api/auth/login returned ${loginRes.status}`);
  }
  const cookie = extractSessionCookie(loginRes.headers.get("set-cookie"));
  if (!cookie) {
    throw smokeFailure("auth.login", "login succeeded without shiguang_session cookie");
  }
  steps.push({ step: "auth.login", status: loginRes.status, ok: true });

  // 4. Write synthetic Moment (zero AI inference)
  const createRes = await fetchImpl(`${origin}/api/moments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      cookie,
    },
    body: JSON.stringify({
      client_event_id: clientEventId,
      content: syntheticContent,
      happened_at: new Date().toISOString(),
    }),
  });
  if (createRes.status !== 201 && createRes.status !== 200) {
    throw smokeFailure("moments.create", `POST /api/moments returned ${createRes.status}`);
  }
  const created = await createRes.json();
  if (!created?.id) {
    throw smokeFailure("moments.create", "POST /api/moments response missing id");
  }
  steps.push({ step: "moments.create", status: createRes.status, ok: true, id: created.id });

  // 5. Read back synthetic Moment
  const listRes = await fetchImpl(`${origin}/api/moments?limit=20`, {
    headers: { cookie },
  });
  if (listRes.status !== 200) {
    throw smokeFailure("moments.read", `GET /api/moments returned ${listRes.status}`);
  }
  const listJson = await listRes.json();
  const found = Array.isArray(listJson?.items)
    ? listJson.items.find((item) => item?.id === created.id && item?.content === syntheticContent)
    : null;
  if (!found) {
    throw smokeFailure(
      "moments.read",
      `created synthetic moment ${created.id} missing from GET /api/moments`,
    );
  }
  steps.push({ step: "moments.read", status: listRes.status, ok: true, id: created.id });

  return { ok: true, origin, clientEventId, momentId: created.id, steps };
}

export async function runCli(env = process.env) {
  try {
    const result = await runStagingSmoke({
      baseUrl: env.STAGING_URL,
      passcode: env.STAGING_APP_PASSCODE,
      commitSha: env.STAGING_COMMIT_SHA ?? env.GITHUB_SHA ?? "local",
      runId: env.GITHUB_RUN_ID ?? String(Date.now()),
    });
    const summary =
      `## Staging Smoke Verification\n\n` +
      `- Target: \`${result.origin}\`\n` +
      `- Synthetic Moment ID: \`${result.momentId}\`\n` +
      `- Steps: ${result.steps.map((s) => `\`${s.step}\` (${s.status})`).join(" → ")}\n`;
    if (env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary, "utf8");
    }
    console.log(
      `[staging-smoke] PASS: ${result.steps.map((s) => s.step).join(", ")} (moment=${result.momentId})`,
    );
    return 0;
  } catch (error) {
    const step = error && typeof error === "object" && "step" in error ? error.step : "unknown";
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[staging-smoke] FAIL step=${step}: ${detail}`);
    return 1;
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  process.exitCode = await runCli();
}

/* global URL */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const smokePath = path.join(scriptsDir, "staging-smoke.mjs");

function startMockStagingServer({
  allowUnauthMoments = false,
  loginStatus = 200,
  createStatus = 201,
  dropCreatedMomentOnList = false,
} = {}) {
  const moments = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && url.pathname === "/api/auth/config") {
      return sendJson(200, {
        auth_mode: "passcode",
        configured: true,
        has_session_cookie: false,
      });
    }

    const cookie = req.headers.cookie ?? "";
    const authed = cookie.includes("shiguang_session=staging_tok");

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      if (loginStatus !== 200) {
        return sendJson(loginStatus, { error: { code: "UNAUTHORIZED", message: "口令错误" } });
      }
      return sendJson(
        200,
        { ok: true, needs_onboarding: false },
        { "set-cookie": "shiguang_session=staging_tok; HttpOnly; Path=/; SameSite=Lax" },
      );
    }

    if (req.method === "GET" && url.pathname === "/api/moments") {
      if (!authed && !allowUnauthMoments) {
        return sendJson(401, { error: { code: "UNAUTHORIZED", message: "未登录" } });
      }
      return sendJson(200, {
        items: dropCreatedMomentOnList ? [] : moments,
        next_cursor: null,
        has_more: false,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/moments") {
      if (!authed) {
        return sendJson(401, { error: { code: "UNAUTHORIZED", message: "未登录" } });
      }
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        if (createStatus !== 201) {
          return sendJson(createStatus, {
            error: { code: "INTERNAL_ERROR", message: "simulated write failure" },
          });
        }
        const body = JSON.parse(raw);
        const created = {
          id: "mom_smoke_1",
          content: body.content,
          client_event_id: body.client_event_id,
          happened_at: body.happened_at ?? new Date().toISOString(),
        };
        moments.push(created);
        return sendJson(201, created);
      });
      return;
    }

    return sendJson(404, { error: { code: "NOT_FOUND", message: "not found" } });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

function runSmokeCli(envOverrides) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [smokePath],
      {
        env: {
          ...process.env,
          ...envOverrides,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
      (error, stdout, stderr) => {
        const status = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ status, stdout, stderr });
      },
    );
  });
}

test("passing smoke run verifies unauth guard, login, write synthetic moment, and readback", async () => {
  const srv = await startMockStagingServer();
  try {
    const res = await runSmokeCli({
      STAGING_URL: srv.url,
      STAGING_APP_PASSCODE: "super-secret-passcode",
      STAGING_COMMIT_SHA: "36ebb8612345",
      GITHUB_RUN_ID: "99",
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[staging-smoke\] PASS/);
    assert.match(res.stdout, /auth\.unauth_guard/);
    assert.match(res.stdout, /auth\.login/);
    assert.match(res.stdout, /moments\.create/);
    assert.match(res.stdout, /moments\.read/);
    assert.doesNotMatch(res.stdout + res.stderr, /super-secret-passcode|staging_tok/);
  } finally {
    await srv.close();
  }
});

test("fails pinpointed at auth.unauth_guard if staging leaks moments without login", async () => {
  const srv = await startMockStagingServer({ allowUnauthMoments: true });
  try {
    const res = await runSmokeCli({
      STAGING_URL: srv.url,
      STAGING_APP_PASSCODE: "super-secret-passcode",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /\[staging-smoke\] FAIL step=auth\.unauth_guard/);
  } finally {
    await srv.close();
  }
});

test("fails pinpointed at auth.login on invalid passcode without leaking passcode", async () => {
  const srv = await startMockStagingServer({ loginStatus: 401 });
  try {
    const res = await runSmokeCli({
      STAGING_URL: srv.url,
      STAGING_APP_PASSCODE: "secret-passcode-do-not-print",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /\[staging-smoke\] FAIL step=auth\.login/);
    assert.doesNotMatch(res.stdout + res.stderr, /secret-passcode-do-not-print/);
  } finally {
    await srv.close();
  }
});

test("fails pinpointed at moments.create when synthetic write fails", async () => {
  const srv = await startMockStagingServer({ createStatus: 500 });
  try {
    const res = await runSmokeCli({
      STAGING_URL: srv.url,
      STAGING_APP_PASSCODE: "super-secret-passcode",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /\[staging-smoke\] FAIL step=moments\.create/);
  } finally {
    await srv.close();
  }
});

test("fails pinpointed at moments.read when created moment cannot be read back", async () => {
  const srv = await startMockStagingServer({ dropCreatedMomentOnList: true });
  try {
    const res = await runSmokeCli({
      STAGING_URL: srv.url,
      STAGING_APP_PASSCODE: "super-secret-passcode",
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /\[staging-smoke\] FAIL step=moments\.read/);
  } finally {
    await srv.close();
  }
});

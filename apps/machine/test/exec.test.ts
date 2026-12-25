import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildScrubbedEnv, runControlledExec } from "../src/exec.js";
import { WorkspaceJail } from "../src/jail.js";

describe("runControlledExec", () => {
  let tmpBase: string;
  let jail: WorkspaceJail;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-exec-test-"));
    jail = new WorkspaceJail({ root: path.join(tmpBase, "workspace") });
    await jail.init();
  });

  afterEach(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it("executes a command inside workspace and returns structured result", async () => {
    const res = await runControlledExec(
      { command: 'node -e "console.log(process.cwd())"' },
      { jail, defaultTimeoutMs: 5_000, maxTimeoutMs: 10_000, maxOutputBytes: 4_096 },
    );
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.truncated).toBe(false);
    expect(res.stdout.trim()).toBe(await fs.realpath(path.join(tmpBase, "workspace")));
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("caps oversized stdout/stderr and sets truncated=true", async () => {
    const res = await runControlledExec(
      { command: "node -e \"process.stdout.write('x'.repeat(10000))\"" },
      { jail, defaultTimeoutMs: 5_000, maxTimeoutMs: 10_000, maxOutputBytes: 1_024 },
    );
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, "utf8")).toBe(1_024);
  });

  it("times out long-running commands cleanly", async () => {
    const res = await runControlledExec(
      { command: 'node -e "setTimeout(() => {}, 10000)"', timeoutMs: 300 },
      { jail, defaultTimeoutMs: 5_000, maxTimeoutMs: 10_000, maxOutputBytes: 4_096 },
    );
    expect(res.timedOut).toBe(true);
    expect(res.durationMs).toBeLessThan(5_000);
  });

  it("scrubs sensitive host environment variables", () => {
    const env = buildScrubbedEnv(
      {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "sk-secret",
        MACHINE_TOKEN: "tok-secret",
        SAFE_CUSTOM: "ok",
      },
      ["SAFE_CUSTOM"],
      {
        AWS_SECRET_ACCESS_KEY: "nope",
        USER_NOTE: "hello",
      },
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.SAFE_CUSTOM).toBe("ok");
    expect(env.USER_NOTE).toBe("hello");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.MACHINE_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it("rejects cwd escaping workspace jail", async () => {
    await expect(
      runControlledExec(
        { command: "echo hi", cwd: ".." },
        { jail, defaultTimeoutMs: 5_000, maxTimeoutMs: 10_000, maxOutputBytes: 4_096 },
      ),
    ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
  });
});

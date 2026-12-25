import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JailError, WorkspaceJail } from "../src/jail.js";

describe("WorkspaceJail", () => {
  let tmpBase: string;
  let workspaceDir: string;
  let outsideDir: string;
  let jail: WorkspaceJail;

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "shiguang-jail-test-"));
    workspaceDir = path.join(tmpBase, "workspace");
    outsideDir = path.join(tmpBase, "outside");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET", "utf8");
    jail = new WorkspaceJail({ root: workspaceDir, maxReadBytes: 1024, maxArtifactBytes: 4096 });
    await jail.init();
  });

  afterEach(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it("supports write, append, stat, list (recursive), read (offset), and readArtifactBytes inside workspace", async () => {
    const written = await jail.write({
      path: "notes/hello.md",
      content: "# Hello ",
    });
    expect(written.path).toBe("notes/hello.md");
    expect(written.bytesWritten).toBe(8);

    const appended = await jail.write({
      path: "notes/hello.md",
      content: "ShiGuang\n",
      append: true,
    });
    expect(appended.bytesWritten).toBe(9);

    const st = await jail.stat({ path: "notes/hello.md" });
    expect(st.exists).toBe(true);
    expect(st.kind).toBe("file");
    expect(st.sizeBytes).toBe(17);
    expect(st.mode).toBeTypeOf("number");
    expect(st.modifiedAt).toBeTypeOf("string");

    const listed = await jail.list({ path: ".", recursive: true });
    expect(listed.truncated).toBe(false);
    expect(listed.entries.map((e) => e.path)).toEqual(["notes", "notes/hello.md"]);

    const readRes = await jail.read({ path: "notes/hello.md" });
    expect(readRes.content).toBe("# Hello ShiGuang\n");
    expect(readRes.encoding).toBe("utf8");
    expect(readRes.sizeBytes).toBe(17);
    expect(readRes.truncated).toBe(false);

    const slice = await jail.read({ path: "notes/hello.md", offset: 8, maxBytes: 8 });
    expect(slice.content).toBe("ShiGuang");
    expect(slice.truncated).toBe(true);

    const art = await jail.readArtifactBytes({ path: "notes/hello.md" });
    expect(art.filename).toBe("hello.md");
    expect(art.sizeBytes).toBe(17);
    expect(Buffer.from(art.contentBase64, "base64").toString("utf8")).toBe("# Hello ShiGuang\n");
    expect(art.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(art.mimeType).toContain("text/markdown");

    const missing = await jail.stat({ path: "does-not-exist.txt" });
    expect(missing.exists).toBe(false);
    expect(missing.kind).toBeNull();
    expect(missing.sizeBytes).toBeNull();
    expect(missing.mode).toBeNull();
    expect(missing.modifiedAt).toBeNull();
  });

  it("supports base64 write and truncates oversized reads", async () => {
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await jail.write({ path: "img.png", content: bin.toString("base64"), encoding: "base64" });
    const art = await jail.readArtifactBytes({ path: "img.png" });
    expect(Buffer.from(art.contentBase64, "base64").equals(bin)).toBe(true);
    expect(art.mimeType).toBe("image/png");

    await jail.write({ path: "big.txt", content: "A".repeat(2048) });
    const truncated = await jail.read({ path: "big.txt" });
    expect(truncated.truncated).toBe(true);
    expect(truncated.content.length).toBe(1024);
    expect(truncated.sizeBytes).toBe(2048);
  });

  it("rejects path traversal and absolute escapes", async () => {
    const outsideFile = path.join(outsideDir, "secret.txt");
    await expect(jail.read({ path: "../outside/secret.txt" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.write({ path: "../../escape.txt", content: "nope" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.list({ path: ".." })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.read({ path: outsideFile })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.read({ path: "foo\0bar" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("rejects symlink escapes for read, stat, write, and artifact export", async () => {
    const linkFile = path.join(workspaceDir, "escape-link.txt");
    const linkDir = path.join(workspaceDir, "escape-dir");
    const linkTypeFile = process.platform === "win32" ? "file" : undefined;
    const linkTypeDir = process.platform === "win32" ? "junction" : "dir";

    try {
      await fs.symlink(path.join(outsideDir, "secret.txt"), linkFile, linkTypeFile);
      await fs.symlink(outsideDir, linkDir, linkTypeDir);
    } catch (err) {
      // On unprivileged Windows machines, file symlink creation can fail with EPERM.
      if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
        // Still verify directory junction escape rejection if possible.
        await fs.symlink(outsideDir, linkDir, "junction");
        await expect(jail.read({ path: "escape-dir/secret.txt" })).rejects.toBeInstanceOf(
          JailError,
        );
        await expect(
          jail.write({ path: "escape-dir/pwn.txt", content: "bad" }),
        ).rejects.toBeInstanceOf(JailError);
        await expect(jail.list({ path: "escape-dir" })).rejects.toBeInstanceOf(JailError);
        return;
      }
      throw err;
    }

    await expect(jail.read({ path: "escape-link.txt" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.stat({ path: "escape-link.txt" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(
      jail.write({ path: "escape-link.txt", content: "overwrite" }),
    ).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.readArtifactBytes({ path: "escape-link.txt" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.read({ path: "escape-dir/secret.txt" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
    await expect(jail.write({ path: "escape-dir/new.txt", content: "bad" })).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
  });
});

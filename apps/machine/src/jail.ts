import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  MACHINE_DEFAULT_READ_BYTES,
  MACHINE_MAX_ARTIFACT_BYTES,
  MACHINE_MAX_READ_BYTES,
  type MachineEntryKind,
  type MachineListEntry,
  type MachineListParams,
  type MachineListResult,
  type MachineReadArtifactBytesParams,
  type MachineReadArtifactBytesResult,
  type MachineReadParams,
  type MachineReadResult,
  type MachineRpcErrorCode,
  type MachineStatParams,
  type MachineStatResult,
  type MachineWriteParams,
  type MachineWriteResult,
} from "./protocol.js";

export class JailError extends Error {
  readonly code: MachineRpcErrorCode;

  constructor(code: MachineRpcErrorCode, message: string) {
    super(message);
    this.name = "JailError";
    this.code = code;
  }
}

export interface WorkspaceJailOptions {
  root: string;
  maxReadBytes?: number;
  maxArtifactBytes?: number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
};

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code;
}

function entryKindFromStats(st: Stats): MachineEntryKind {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return "other";
}

/**
 * Checks whether `candidate` equals `root` or resides strictly inside `root`.
 * Both paths must already be resolved (no trailing separator ambiguity).
 */
export function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

export class WorkspaceJail {
  private readonly configuredRoot: string;
  private readonly maxReadBytes: number;
  private readonly maxArtifactBytes: number;
  private resolvedRoot: string | null = null;

  constructor(options: WorkspaceJailOptions) {
    this.configuredRoot = path.resolve(options.root);
    this.maxReadBytes = options.maxReadBytes ?? MACHINE_MAX_READ_BYTES;
    this.maxArtifactBytes = options.maxArtifactBytes ?? MACHINE_MAX_ARTIFACT_BYTES;
  }

  async init(): Promise<string> {
    await fs.mkdir(this.configuredRoot, { recursive: true, mode: 0o750 });
    this.resolvedRoot = await fs.realpath(this.configuredRoot);
    return this.resolvedRoot;
  }

  private async getRoot(): Promise<string> {
    if (!this.resolvedRoot) {
      return this.init();
    }
    return this.resolvedRoot;
  }

  private toPosixRelative(root: string, absPath: string): string {
    const rel = path.relative(root, absPath);
    if (!rel) return ".";
    return rel.split(path.sep).join("/");
  }

  /**
   * Lexical check: rejects NUL bytes, escapes via `..`, and absolute paths outside root.
   */
  private resolveLexical(root: string, inputPath: string | undefined): string {
    const raw = (inputPath ?? ".").trim() || ".";
    if (raw.includes("\0")) {
      throw new JailError("BAD_REQUEST", "Path must not contain NUL bytes");
    }

    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    if (!isInsideRoot(root, candidate)) {
      throw new JailError("PATH_OUTSIDE_WORKSPACE", `Path escapes workspace jail: ${raw}`);
    }
    return candidate;
  }

  /**
   * Resolves an existing path strictly inside the workspace, rejecting symlink escapes.
   */
  async resolveExisting(
    inputPath: string | undefined,
  ): Promise<{ root: string; absPath: string; relPath: string }> {
    const root = await this.getRoot();
    const candidate = this.resolveLexical(root, inputPath);
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        // Check if it is a dangling symlink inside workspace.
        try {
          const lst = await fs.lstat(candidate);
          if (lst.isSymbolicLink()) {
            throw new JailError(
              "PATH_OUTSIDE_WORKSPACE",
              `Dangling or escaping symlink rejected: ${inputPath}`,
            );
          }
        } catch (lstatErr) {
          if (lstatErr instanceof JailError) throw lstatErr;
        }
        throw new JailError("NOT_FOUND", `Path not found: ${inputPath ?? "."}`);
      }
      if (isErrno(err, "EACCES") || isErrno(err, "EPERM")) {
        throw new JailError("PERMISSION_DENIED", `Permission denied: ${inputPath ?? "."}`);
      }
      throw err;
    }

    if (!isInsideRoot(root, real)) {
      throw new JailError(
        "PATH_OUTSIDE_WORKSPACE",
        `Resolved path escapes workspace jail: ${inputPath ?? "."}`,
      );
    }

    return { root, absPath: real, relPath: this.toPosixRelative(root, real) };
  }

  /**
   * Resolves a cwd for exec, strictly contained inside the workspace.
   */
  async resolveCwd(inputPath: string | undefined): Promise<string> {
    if (!inputPath || inputPath.trim() === "" || inputPath.trim() === ".") {
      return this.getRoot();
    }
    const { absPath } = await this.resolveExisting(inputPath);
    const st = await fs.stat(absPath);
    if (!st.isDirectory()) {
      throw new JailError("BAD_REQUEST", `Working directory is not a directory: ${inputPath}`);
    }
    return absPath;
  }

  /**
   * Resolves a target path for writing, verifying that every existing ancestor
   * resolves strictly inside the workspace and rejecting symlinks at the target.
   */
  async resolveForWrite(
    inputPath: string,
  ): Promise<{ root: string; absPath: string; relPath: string }> {
    const root = await this.getRoot();
    if (!inputPath || inputPath.trim() === "" || inputPath.trim() === ".") {
      throw new JailError("BAD_REQUEST", "Write path must refer to a file inside workspace");
    }
    const candidate = this.resolveLexical(root, inputPath);
    if (candidate === root) {
      throw new JailError("IS_DIRECTORY", "Cannot overwrite workspace root directory");
    }

    // Reject symlinks directly at target path so writes cannot escape via symlink.
    try {
      const targetLstat = await fs.lstat(candidate);
      if (targetLstat.isSymbolicLink()) {
        throw new JailError(
          "PATH_OUTSIDE_WORKSPACE",
          `Refusing to write through symlink: ${inputPath}`,
        );
      }
      if (targetLstat.isDirectory()) {
        throw new JailError("IS_DIRECTORY", `Target path is a directory: ${inputPath}`);
      }
    } catch (err) {
      if (err instanceof JailError) throw err;
      if (!isErrno(err, "ENOENT") && !isErrno(err, "ENOTDIR")) {
        if (isErrno(err, "EACCES") || isErrno(err, "EPERM")) {
          throw new JailError("PERMISSION_DENIED", `Permission denied: ${inputPath}`);
        }
        throw err;
      }
    }

    // Walk upwards until finding an existing ancestor and verify its realpath is jailed.
    let probe = path.dirname(candidate);
    const suffixParts: string[] = [path.basename(candidate)];

    while (true) {
      try {
        const ancestorReal = await fs.realpath(probe);
        if (!isInsideRoot(root, ancestorReal)) {
          throw new JailError(
            "PATH_OUTSIDE_WORKSPACE",
            `Parent directory escapes workspace jail: ${inputPath}`,
          );
        }
        const safeAbs = path.join(ancestorReal, ...suffixParts.reverse());
        if (!isInsideRoot(root, safeAbs)) {
          throw new JailError(
            "PATH_OUTSIDE_WORKSPACE",
            `Path escapes workspace jail: ${inputPath}`,
          );
        }
        return { root, absPath: safeAbs, relPath: this.toPosixRelative(root, safeAbs) };
      } catch (err) {
        if (err instanceof JailError) throw err;
        if (!isErrno(err, "ENOENT")) throw err;
        const parent = path.dirname(probe);
        if (parent === probe || !isInsideRoot(root, parent)) {
          throw new JailError(
            "PATH_OUTSIDE_WORKSPACE",
            `Parent directory escapes workspace jail: ${inputPath}`,
          );
        }
        suffixParts.push(path.basename(probe));
        probe = parent;
      }
    }
  }

  async list(params: MachineListParams = {}): Promise<MachineListResult> {
    const { root, absPath, relPath } = await this.resolveExisting(params.path ?? ".");
    const st = await fs.stat(absPath);
    if (!st.isDirectory()) {
      throw new JailError("BAD_REQUEST", `Path is not a directory: ${relPath}`);
    }

    const maxEntries = Math.min(
      Math.max(
        typeof params.maxEntries === "number" && Number.isFinite(params.maxEntries)
          ? Math.floor(params.maxEntries)
          : 200,
        1,
      ),
      2000,
    );
    const recursive = Boolean(params.recursive);

    const entries: MachineListEntry[] = [];
    let truncated = false;

    const walk = async (dirAbs: string): Promise<void> => {
      if (truncated) return;
      const dirents = await fs.readdir(dirAbs, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        const entryAbs = path.join(dirAbs, dirent.name);
        const lst = await fs.lstat(entryAbs);
        const kind = entryKindFromStats(lst);
        entries.push({
          name: dirent.name,
          path: this.toPosixRelative(root, entryAbs),
          kind,
          sizeBytes: lst.size,
          modifiedAt: lst.mtime.toISOString(),
        });

        // Never follow symlinks when recursing to guarantee jail containment.
        if (recursive && kind === "dir") {
          await walk(entryAbs);
        }
      }
    };

    await walk(absPath);

    entries.sort((a, b) => {
      if (a.kind === "dir" && b.kind !== "dir") return -1;
      if (a.kind !== "dir" && b.kind === "dir") return 1;
      return a.path.localeCompare(b.path);
    });

    return { path: relPath, entries, truncated };
  }

  async stat(params: MachineStatParams): Promise<MachineStatResult> {
    const root = await this.getRoot();
    const candidate = this.resolveLexical(root, params.path);
    const relPath = this.toPosixRelative(root, candidate);

    let lst: Stats;
    try {
      lst = await fs.lstat(candidate);
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        return {
          path: relPath,
          exists: false,
          kind: null,
          sizeBytes: null,
          mode: null,
          modifiedAt: null,
        };
      }
      if (isErrno(err, "EACCES") || isErrno(err, "EPERM")) {
        throw new JailError("PERMISSION_DENIED", `Permission denied: ${params.path}`);
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      try {
        const real = await fs.realpath(candidate);
        if (!isInsideRoot(root, real)) {
          throw new JailError(
            "PATH_OUTSIDE_WORKSPACE",
            `Symlink escapes workspace jail: ${params.path}`,
          );
        }
      } catch (err) {
        if (err instanceof JailError) throw err;
        throw new JailError(
          "PATH_OUTSIDE_WORKSPACE",
          `Dangling or escaping symlink: ${params.path}`,
        );
      }
    } else {
      const real = await fs.realpath(candidate);
      if (!isInsideRoot(root, real)) {
        throw new JailError(
          "PATH_OUTSIDE_WORKSPACE",
          `Path escapes workspace jail: ${params.path}`,
        );
      }
    }

    return {
      path: relPath,
      exists: true,
      kind: entryKindFromStats(lst),
      sizeBytes: lst.size,
      mode: lst.mode & 0o777,
      modifiedAt: lst.mtime.toISOString(),
    };
  }

  async read(params: MachineReadParams): Promise<MachineReadResult> {
    const { absPath, relPath } = await this.resolveExisting(params.path);
    const st = await fs.stat(absPath);
    if (st.isDirectory()) {
      throw new JailError("IS_DIRECTORY", `Path is a directory: ${relPath}`);
    }

    const encoding = params.encoding ?? "utf8";
    const offset =
      typeof params.offset === "number" && Number.isFinite(params.offset) && params.offset > 0
        ? Math.floor(params.offset)
        : 0;
    const requestedMax =
      typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes > 0
        ? Math.floor(params.maxBytes)
        : Math.min(MACHINE_DEFAULT_READ_BYTES, this.maxReadBytes);
    const cap = Math.min(requestedMax, this.maxReadBytes);

    const handle = await fs.open(absPath, "r");
    try {
      const remaining = Math.max(0, st.size - offset);
      const toRead = Math.min(remaining, cap);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } =
        toRead > 0 ? await handle.read(buf, 0, toRead, offset) : { bytesRead: 0 };
      const slice = buf.subarray(0, bytesRead);
      return {
        path: relPath,
        content: encoding === "base64" ? slice.toString("base64") : slice.toString("utf8"),
        encoding,
        sizeBytes: st.size,
        truncated: offset + bytesRead < st.size,
      };
    } finally {
      await handle.close();
    }
  }

  async write(params: MachineWriteParams): Promise<MachineWriteResult> {
    const { absPath, relPath } = await this.resolveForWrite(params.path);
    const encoding = params.encoding ?? "utf8";
    const data =
      encoding === "base64"
        ? Buffer.from(params.content, "base64")
        : Buffer.from(params.content, "utf8");

    if (data.byteLength > this.maxArtifactBytes) {
      throw new JailError(
        "TOO_LARGE",
        `Write payload (${data.byteLength} bytes) exceeds max limit (${this.maxArtifactBytes} bytes)`,
      );
    }

    const dir = path.dirname(absPath);
    if (params.createDirs !== false) {
      await fs.mkdir(dir, { recursive: true, mode: 0o750 });
    }

    if (params.append) {
      await fs.appendFile(absPath, data, { mode: 0o640 });
    } else {
      // Atomic write via sibling temp file + rename.
      const tmpName = `.shiguang-tmp-${randomBytes(8).toString("hex")}`;
      const tmpPath = path.join(dir, tmpName);
      try {
        await fs.writeFile(tmpPath, data, { mode: 0o640 });
        await fs.rename(tmpPath, absPath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
    }

    return {
      path: relPath,
      bytesWritten: data.byteLength,
    };
  }

  async readArtifactBytes(
    params: MachineReadArtifactBytesParams,
  ): Promise<MachineReadArtifactBytesResult> {
    const { absPath, relPath } = await this.resolveExisting(params.path);
    const st = await fs.stat(absPath);
    if (st.isDirectory()) {
      throw new JailError("IS_DIRECTORY", `Path is a directory: ${relPath}`);
    }

    const cap = Math.min(
      typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes > 0
        ? Math.floor(params.maxBytes)
        : this.maxArtifactBytes,
      this.maxArtifactBytes,
    );

    if (st.size > cap) {
      throw new JailError(
        "TOO_LARGE",
        `Artifact file (${st.size} bytes) exceeds max limit (${cap} bytes)`,
      );
    }

    const buf = await fs.readFile(absPath);
    const sha256 = createHash("sha256").update(buf).digest("hex");

    return {
      path: relPath,
      filename: path.basename(relPath),
      mimeType: guessMimeType(relPath),
      sizeBytes: buf.byteLength,
      sha256,
      contentBase64: buf.toString("base64"),
    };
  }
}

import type { SqliteExecutor } from "../durable/sqlite";
import { parseProfileMarkdown, type ProfileSnapshot } from "@shiguang/shared";
export {
  DEFAULT_SOUL_MD,
  DEFAULT_MEMORY_MD,
  DEFAULT_PROFILE_MD,
  buildProfileMarkdown,
  parseProfileMarkdown,
  validateCoreMarkdown,
  formatProfileContext,
  limitContext,
  removedCoreEntry,
  appendCoreEntry,
  type ProfileSnapshot,
  type CoreAppend,
} from "@shiguang/shared";

export const readProfile = async (db: SqliteExecutor): Promise<ProfileSnapshot> => {
  const row = await db.get<{ version: number; content_md: string }>(
    "SELECT version, content_md FROM memory_files WHERE path = ?",
    "PROFILE.md",
  );
  return { version: row?.version ?? 0, ...parseProfileMarkdown(row?.content_md ?? "") };
};

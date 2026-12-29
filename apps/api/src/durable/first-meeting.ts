import {
  newId,
  onboardingCompleteSchema,
  onboardingStatusSchema,
  parseProfileMarkdown,
  DEFAULT_PROFILE_MD,
  type AvatarSelection,
  type OutboxMessage,
} from "@shiguang/shared";
import { ApiError, badRequest } from "../lib/errors";
import {
  getMemoryRow,
  getMemoryFile,
  PROFILE_PATH,
  SOUL_PATH,
  saveMemoryFileByUser,
} from "./repos/memory";
import {
  getBotProfile,
  getOwnerProfile,
  getSetting,
  setSetting,
  updateBotProfile,
  updateOwnerPreferences,
} from "./repos/settings";
import { readModelConfigRevision } from "../services/model-runtime";
import { appendOutboxMessageIdempotent } from "./repos/outbox";
import { getChannelRoot } from "./repos/triggers";
import { getTaskRow } from "./repos/tasks";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

export interface WelcomeGenerationInput {
  owner_display_name: string;
  bot_name: string;
  avatar_url: string | null;
  profile_md: string;
  profile_version: number | null;
  soul_md: string | null;
  tools: readonly [];
}
interface FirstMeetingDependencies {
  db: SqliteDatabase;
  now: () => number;
  resolveAvatar(avatar: AvatarSelection): Promise<string>;
  model: {
    isAvailable(): Promise<boolean>;
    generateWelcome(input: WelcomeGenerationInput): Promise<string>;
  };
  hasStartedSession?(db: SqliteExecutor): Promise<boolean>;
  onWelcomeInserted?(message: OutboxMessage): Promise<void>;
  waitUntil?(work: Promise<void>): void;
}
export const onboardingStatus = async (db: SqliteExecutor) =>
  onboardingStatusSchema.parse((await getSetting(db, "onboarding_status")) ?? "pending");

const startedChat = async (db: SqliteExecutor) => {
  const root = await getChannelRoot(db, "web");
  return Boolean(root && (await getTaskRow(db, root.task_id))?.origin_message_id);
};

const readState = async (db: SqliteExecutor) => {
  const [owner, bot, status, decision] = await Promise.all([
    getOwnerProfile(db),
    getBotProfile(db),
    onboardingStatus(db),
    getSetting(db, "welcome_decision"),
  ]);
  return {
    owner,
    bot,
    onboarding_status: status,
    needs_onboarding: status === "pending",
    welcome_decision: decision,
  };
};

export class FirstMeetingService {
  constructor(private readonly deps: FirstMeetingDependencies) {}
  readState() {
    return readState(this.deps.db);
  }

  async complete(raw: unknown) {
    const request = onboardingCompleteSchema.safeParse(raw);
    if (!request.success) throw new ApiError(400, "INVALID_REQUEST", "初见请求格式不正确");
    const input = request.data;
    const { db, model, resolveAvatar, now, hasStartedSession = startedChat } = this.deps;
    if ((await onboardingStatus(db)) !== "pending") return this.readState();
    const config = await readModelConfigRevision(db);
    const available = input.action === "complete" && (await model.isAvailable().catch(() => false));
    const avatar = input.action === "complete" ? await resolveAvatar(input.avatar) : null;
    const result = await db.transaction(async (tx) => {
      if ((await onboardingStatus(tx)) !== "pending") return { state: await readState(tx) };
      const time = now();
      if (input.action === "skip") {
        await setSetting(tx, "onboarding_status", "skipped", time);
        await setSetting(tx, "welcome_decision", "suppressed", time);
        return { state: await readState(tx) };
      }
      if (input.profile.mode === "initialize") {
        const file = await getMemoryRow(tx, PROFILE_PATH);
        if (
          !file ||
          file.updated_by !== "system" ||
          file.content_md !== DEFAULT_PROFILE_MD ||
          file.version !== input.profile.expected_version
        ) {
          throw Object.assign(new ApiError(409, "VERSION_CONFLICT", "画像已被修改"), {
            latest_profile: await getMemoryFile(tx, PROFILE_PATH),
          });
        }
        if (parseProfileMarkdown(input.profile.content_md).observations)
          throw badRequest("初见不能代写 Bot 观察");
        const saved = await saveMemoryFileByUser(
          tx,
          {
            path: PROFILE_PATH,
            contentMd: input.profile.content_md,
            expectedVersion: file.version,
          },
          time,
        );
        if ("conflict" in saved)
          throw Object.assign(new ApiError(409, "VERSION_CONFLICT", "画像已被修改"), {
            latest_profile: saved.conflict,
          });
      }
      await updateOwnerPreferences(tx, { display_name: input.user_display_name }, time);
      await updateBotProfile(tx, { name: input.bot_name, avatar_url: avatar }, time);
      const claim =
        available &&
        !(await hasStartedSession(tx)) &&
        (await readModelConfigRevision(tx)) === config;
      await setSetting(tx, "onboarding_status", "completed", time);
      await setSetting(tx, "welcome_decision", claim ? "claimed" : "suppressed", time);
      const state = await readState(tx);
      if (!claim) return { state };
      const profile = await getMemoryRow(tx, PROFILE_PATH);
      const soul = await getMemoryRow(tx, SOUL_PATH);
      const current = async (reader: SqliteExecutor) =>
        (await getMemoryRow(reader, PROFILE_PATH))?.version === profile?.version &&
        (await getMemoryRow(reader, SOUL_PATH))?.version === soul?.version &&
        (await getBotProfile(reader)).updated_at === state.bot.updated_at &&
        (await readModelConfigRevision(reader)) === config &&
        !(await hasStartedSession(reader));
      const welcome = async () => {
        if (!(await current(db))) return;
        const text = (
          await model.generateWelcome({
            owner_display_name: state.owner.display_name,
            bot_name: state.bot.name,
            avatar_url: avatar,
            profile_md: profile?.content_md ?? "",
            profile_version: profile?.version ?? null,
            soul_md: soul?.content_md ?? null,
            tools: [],
          })
        ).trim();
        if (!text || now() - time > 15000) return;
        const out = await db.transaction(async (writer) => {
          if (!(await current(writer))) return;
          return appendOutboxMessageIdempotent(
            writer,
            {
              targetChannel: "chat:web",
              channel: "web",
              parts: [{ type: "text", text }],
              notified: true,
              runAnswerId: "onboarding:welcome",
              lineage: {
                turn_id: newId("turn"),
                trigger_type: "system",
                trigger_source: "onboarding",
                origin_message_id: null,
                source_channel: "web",
                is_final: true,
              },
            },
            now(),
          );
        });
        if (out?.inserted) await this.deps.onWelcomeInserted?.(out.message);
      };
      return { state, welcome };
    });
    if (result.welcome) {
      // The claim is final. Failure or eviction must never cause a later greeting.
      const work = result.welcome().catch(() => undefined);
      if (this.deps.waitUntil) this.deps.waitUntil(work);
      else await work;
    }
    return result.state;
  }
}

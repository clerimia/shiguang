import {
  newId,
  onboardingCompleteSchema,
  onboardingStatusSchema,
  parseProfileMarkdown,
  DEFAULT_PROFILE_MD,
  type AvatarSelection,
  type Bot,
  type MemoryFile,
  type MessageLineage,
  type OutboxMessage,
  type OwnerProfile,
} from "@shiguang/shared";
import { ApiError, badRequest } from "../lib/errors";
import { readModelConfigRevision } from "../services/model-runtime";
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

type SettingKey = "onboarding_status" | "welcome_decision";
type MemorySnapshot = Pick<MemoryFile, "content_md" | "version"> & { updated_by: string };

// 每次调用都传入当前读写器，避免在完成或投递事务中误用外层连接。
interface FirstMeetingStore {
  getSetting(db: SqliteExecutor, key: SettingKey): Promise<string | null>;
  setSetting(db: SqliteExecutor, key: SettingKey, value: string, now: number): Promise<void>;
  getOwnerProfile(db: SqliteExecutor): Promise<OwnerProfile>;
  getBotProfile(db: SqliteExecutor): Promise<Bot>;
  updateOwnerPreferences(
    db: SqliteExecutor,
    update: { display_name: string },
    now: number,
  ): Promise<OwnerProfile>;
  updateBotProfile(
    db: SqliteExecutor,
    update: { name: string; avatar_url: string | null },
    now: number,
  ): Promise<Bot>;
  readProfile(db: SqliteExecutor): Promise<MemorySnapshot | null>;
  readSoul(db: SqliteExecutor): Promise<MemorySnapshot | null>;
  latestProfile(db: SqliteExecutor): Promise<MemoryFile | null>;
  saveProfile(
    db: SqliteExecutor,
    input: { contentMd: string; expectedVersion: number },
    now: number,
  ): Promise<{ file: MemoryFile } | { conflict: MemoryFile }>;
  appendOutboxMessageIdempotent(
    db: SqliteExecutor,
    input: {
      targetChannel: "chat:web";
      channel: "web";
      parts: [{ type: "text"; text: string }];
      notified: true;
      runAnswerId: "onboarding:welcome";
      lineage: MessageLineage;
    },
    now: number,
  ): Promise<{ message: OutboxMessage; inserted: boolean }>;
}

interface FirstMeetingDependencies {
  store: FirstMeetingStore;
  db: SqliteDatabase;
  now: () => number;
  resolveAvatar(avatar: AvatarSelection): Promise<string>;
  model: {
    isAvailable(): Promise<boolean>;
    generateWelcome(input: WelcomeGenerationInput): Promise<string>;
  };
  hasStartedSession(db: SqliteExecutor): Promise<boolean>;
  onWelcomeInserted?(message: OutboxMessage): Promise<void>;
  waitUntil?(work: Promise<void>): void;
}

export const readOnboardingStatus = async (
  db: SqliteExecutor,
  getSetting: FirstMeetingStore["getSetting"],
) => onboardingStatusSchema.parse((await getSetting(db, "onboarding_status")) ?? "pending");

const readState = async (db: SqliteExecutor, store: FirstMeetingStore) => {
  const [owner, bot, status, decision] = await Promise.all([
    store.getOwnerProfile(db),
    store.getBotProfile(db),
    readOnboardingStatus(db, store.getSetting),
    store.getSetting(db, "welcome_decision"),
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
    return readState(this.deps.db, this.deps.store);
  }

  async complete(raw: unknown) {
    const request = onboardingCompleteSchema.safeParse(raw);
    if (!request.success) throw new ApiError(400, "INVALID_REQUEST", "初见请求格式不正确");
    const input = request.data;
    const { db, model, resolveAvatar, now, hasStartedSession, store } = this.deps;
    if ((await readOnboardingStatus(db, store.getSetting)) !== "pending") return this.readState();
    const config = await readModelConfigRevision(db);
    const available = input.action === "complete" && (await model.isAvailable().catch(() => false));
    const avatar = input.action === "complete" ? await resolveAvatar(input.avatar) : null;
    const result = await db.transaction(async (tx) => {
      if ((await readOnboardingStatus(tx, store.getSetting)) !== "pending")
        return { state: await readState(tx, store) };
      const time = now();
      if (input.action === "skip") {
        await store.setSetting(tx, "onboarding_status", "skipped", time);
        await store.setSetting(tx, "welcome_decision", "suppressed", time);
        return { state: await readState(tx, store) };
      }
      if (input.profile.mode === "initialize") {
        const file = await store.readProfile(tx);
        if (
          !file ||
          file.updated_by !== "system" ||
          file.content_md !== DEFAULT_PROFILE_MD ||
          file.version !== input.profile.expected_version
        ) {
          throw Object.assign(new ApiError(409, "VERSION_CONFLICT", "画像已被修改"), {
            latest_profile: await store.latestProfile(tx),
          });
        }
        if (parseProfileMarkdown(input.profile.content_md).observations)
          throw badRequest("初见不能代写 Bot 观察");
        const saved = await store.saveProfile(
          tx,
          {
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
      await store.updateOwnerPreferences(tx, { display_name: input.user_display_name }, time);
      await store.updateBotProfile(tx, { name: input.bot_name, avatar_url: avatar }, time);
      const claim =
        available &&
        !(await hasStartedSession(tx)) &&
        (await readModelConfigRevision(tx)) === config;
      await store.setSetting(tx, "onboarding_status", "completed", time);
      await store.setSetting(tx, "welcome_decision", claim ? "claimed" : "suppressed", time);
      const state = await readState(tx, store);
      if (!claim) return { state };
      const profile = await store.readProfile(tx);
      const soul = await store.readSoul(tx);
      const current = async (reader: SqliteExecutor) =>
        (await store.readProfile(reader))?.version === profile?.version &&
        (await store.readSoul(reader))?.version === soul?.version &&
        (await store.getBotProfile(reader)).updated_at === state.bot.updated_at &&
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
          return store.appendOutboxMessageIdempotent(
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

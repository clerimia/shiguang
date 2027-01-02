import { env, reset, runInDurableObject } from "cloudflare:test";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { MessagePart } from "@shiguang/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalIfAbsent, getApprovalRow } from "../../durable/repos/approvals";
import {
  BROWSER_HANDOFF_TTL_MS,
  createBrowserHandoffIfAbsent,
  pendingBrowserResumes,
} from "../../durable/repos/browser-handoffs";
import {
  appendOutboxMessage,
  findOutboxById,
  updateApprovalPart,
  updateBrowserHandoffPart,
} from "../../durable/repos/outbox";
import { compareAndSetConfig, getConfigRow } from "../../durable/repos/settings";
import type { SqliteDatabase } from "../../durable/sqlite";
import { getHub } from "../../durable/user-hub";
import type { Env } from "../../env";
import { bindApprovalPorts } from "./index";

const now = Date.parse("2027-01-02T01:00:00Z");
const ports = {
  config: { getConfigRow, compareAndSetConfig },
  syncApprovalPart: updateApprovalPart,
  syncBrowserHandoffPart: updateBrowserHandoffPart,
};

const withDb = async (check: (db: SqliteDatabase) => Promise<void>) => {
  const hub = getHub(env as unknown as Env);
  await hub.listApprovals();
  await runInDurableObject(hub, async (_, state) => {
    await check(new DurableObjectSqliteDatabase(state.storage));
  });
};

async function addCard(db: SqliteDatabase, part: MessagePart) {
  const message = await appendOutboxMessage(
    db,
    {
      targetChannel: "chat:web",
      parts: [part],
      notified: false,
      lineage: {
        turn_id: "turn_1",
        trigger_type: "background_task",
        trigger_source: "task:t_1",
        origin_message_id: null,
        source_channel: "web",
        is_final: false,
      },
    },
    now,
  );
  return async () => (await findOutboxById(db, message.id))?.parts[0];
}

async function seedHandoff(db: SqliteDatabase) {
  const metadata = {
    node_id: "node_1",
    node_name: "Home",
    space_id: 1,
    can_view: true,
    can_release: true,
  } as const;
  const expiresAt = now + BROWSER_HANDOFF_TTL_MS;
  await createBrowserHandoffIfAbsent(
    db,
    {
      ...metadata,
      id: "bh_1",
      session_id: "t_1",
      task_id: "t_1",
      run_id: "run_1",
      tool_task_id: 1,
      expires_at: expiresAt,
    },
    now,
  );
  return addCard(db, {
    ...metadata,
    type: "browser_handoff",
    handoff_id: "bh_1",
    status: "waiting",
    expires_at: new Date(expiresAt).toISOString(),
  });
}

describe("approval settlement ports", () => {
  beforeEach(async () => {
    await reset();
  });

  it("rolls back approval and card together, then only syncs the first committed decision", () =>
    withDb(async (db) => {
      const expiresAt = now + 48 * 60 * 60_000;
      await createApprovalIfAbsent(
        db,
        {
          id: "apr_1",
          sessionId: "t_1",
          toolTaskId: 1,
          toolName: "mcp_call",
          toolCallId: "call_1",
          actionSummary: "调用工具",
          riskLevel: "high",
          params: {},
          expiresAt,
        },
        now,
      );
      const card = await addCard(db, {
        type: "approval_request",
        approval_id: "apr_1",
        tool_name: "mcp_call",
        action_summary: "调用工具",
        risk_level: "high",
        status: "pending",
        editable_fields: [],
        expires_at: new Date(expiresAt).toISOString(),
      });
      const syncApprovalPart = vi
        .fn(updateApprovalPart)
        .mockImplementationOnce(async (tx, id, status) => {
          await updateApprovalPart(tx, id, status);
          expect((await getApprovalRow(tx, id))?.status).toBe("approved");
          throw new Error("approval sync failed");
        });
      const { settleApproval } = bindApprovalPorts({ ...ports, syncApprovalPart });
      await expect(settleApproval(db, "apr_1", "approved", now)).rejects.toThrow(
        "approval sync failed",
      );
      expect(await getApprovalRow(db, "apr_1")).toMatchObject({
        status: "pending",
        resolved_at: null,
      });
      expect(await card()).toMatchObject({ status: "pending" });
      syncApprovalPart.mockClear();
      expect((await settleApproval(db, "apr_1", "approved", now + 1)).changed).toBe(true);
      expect(await settleApproval(db, "apr_1", "expired", now + 2)).toMatchObject({
        changed: false,
        approval: { status: "approved", resolved_at: now + 1 },
      });
      expect(syncApprovalPart).toHaveBeenCalledTimes(1);
      expect(await card()).toMatchObject({ status: "approved" });
    }));

  it("rolls back release, resume flag and card together, then acknowledges a single release", () =>
    withDb(async (db) => {
      const card = await seedHandoff(db);
      const syncBrowserHandoffPart = vi
        .fn(updateBrowserHandoffPart)
        .mockImplementationOnce(async (tx, id, status) => {
          await updateBrowserHandoffPart(tx, id, status);
          expect(await pendingBrowserResumes(tx)).toHaveLength(1);
          throw new Error("handoff sync failed");
        });
      const { settleBrowserHandoff, getBrowserHandoff, acknowledgeBrowserResume } =
        bindApprovalPorts({ ...ports, syncBrowserHandoffPart });
      await expect(settleBrowserHandoff(db, "bh_1", "released", now)).rejects.toThrow(
        "handoff sync failed",
      );
      expect(await getBrowserHandoff(db, "bh_1")).toMatchObject({
        status: "waiting",
        resolved_at: null,
      });
      expect(await pendingBrowserResumes(db)).toHaveLength(0);
      expect(await card()).toMatchObject({ status: "waiting" });
      syncBrowserHandoffPart.mockClear();
      expect((await settleBrowserHandoff(db, "bh_1", "released", now + 1)).changed).toBe(true);
      expect(await pendingBrowserResumes(db)).toHaveLength(1);
      await acknowledgeBrowserResume(db, "bh_1", now + 2);
      expect(await settleBrowserHandoff(db, "bh_1", "cancelled", now + 3)).toMatchObject({
        changed: false,
        record: { status: "released", resume_pending: false },
      });
      expect(syncBrowserHandoffPart).toHaveBeenCalledTimes(1);
      expect(await card()).toMatchObject({ status: "released" });
    }));

  it("rereads after losing CAS and never syncs the stale release", () =>
    withDb(async (db) => {
      const card = await seedHandoff(db);
      // 首读返回旧快照，真实 CAS 应拒绝覆盖库中的新值。
      const read = vi.fn(getConfigRow).mockImplementationOnce(async (tx, key) => {
        const row = await getConfigRow(tx, key);
        return (
          row && {
            ...row,
            value_json: JSON.stringify({ ...JSON.parse(row.value_json), node_name: "Old" }),
          }
        );
      });
      const cas = vi.fn(compareAndSetConfig);
      const syncBrowserHandoffPart = vi.fn(updateBrowserHandoffPart);
      const { settleBrowserHandoff } = bindApprovalPorts({
        ...ports,
        config: { getConfigRow: read, compareAndSetConfig: cas },
        syncBrowserHandoffPart,
      });
      expect(await settleBrowserHandoff(db, "bh_1", "released", now)).toMatchObject({
        changed: false,
        record: { node_name: "Home", status: "waiting" },
      });
      expect(cas).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(syncBrowserHandoffPart).not.toHaveBeenCalled();
      expect(await pendingBrowserResumes(db)).toHaveLength(0);
      expect(await card()).toMatchObject({ status: "waiting" });
    }));
});

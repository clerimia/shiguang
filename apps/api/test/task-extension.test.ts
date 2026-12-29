import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createApprovalIfAbsent } from "../src/durable/repos/approvals";
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { UserHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { createShiguangExtensions, type ShiguangHost } from "../src/agent/pi-extension";

it("registers task lifecycle tools exactly once through the production extension set", () => {
  const extensions = createShiguangExtensions({} as ShiguangHost);
  const tasks = extensions.find((extension) => extension.name === "shiguang.tasks");
  const expected = [
    "task_start",
    "task_list",
    "task_get",
    "task_update",
    "task_cancel",
    "schedule_list",
    "schedule_get",
    "schedule_create",
    "schedule_update",
    "schedule_remove",
    "send_message",
    "report_result",
  ];
  expect(tasks?.tools?.map((tool) => tool.name).sort()).toEqual(expected.slice().sort());
  expect(
    extensions
      .flatMap((extension) => extension.tools ?? [])
      .filter((tool) => expected.includes(tool.name)),
  ).toHaveLength(expected.length);
});

const bindings = env as unknown as Env;
const production = async (
  test: (hub: UserHub, db: DurableObjectSqliteDatabase) => Promise<void>,
) => {
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    const hub = new UserHub(state, {
      ...bindings,
      APP_ENV: "production",
      LLM_PROVIDER: "openai",
      LLM_API_KEY: undefined,
    });
    await hub.bootstrap();
    await test(hub, new DurableObjectSqliteDatabase(state.storage));
  });
};

afterEach(() => vi.unstubAllGlobals());

it("audits missed system rhythms without creating a backlog or synthetic output in production", async () => {
  const provider = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", provider);
  await production(async (hub) => {
    await hub.advanceClock(2 * 24 * 60 * 60_000);
    await hub.alarm();
    await hub.alarm();
    for (const id of ["sys_morning_briefing", "sys_evening_briefing", "sys_companion_diary"]) {
      const detail = await hub.taskDetail(id);
      expect(detail?.runs.length).toBeGreaterThan(0);
      expect(detail?.runs.every((run) => run.status === "skipped")).toBe(true);
    }
    expect((await hub.healthDiagnostics()).model).toMatchObject({
      availability: "unconfigured",
      reason: "not_configured",
    });
    expect((await hub.listBriefings()).items).toEqual([]);
    expect((await hub.listDiaries()).items).toEqual([]);
    expect(provider).not.toHaveBeenCalled();
  });
});

const reply = (content: string) =>
  Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
const failureCases = [
  [
    "timeout",
    () => {
      throw new DOMException("private-provider-detail", "TimeoutError");
    },
    "unavailable",
  ],
  [
    "rate limit",
    () => Response.json({ error: { message: "private-provider-detail" } }, { status: 429 }),
    "rate_limited",
  ],
  [
    "invalid response",
    () => Response.json({ choices: [], message: "private-provider-detail" }),
    "unavailable",
  ],
] as const;

it.each(failureCases)(
  "handles %s at the provider boundary and recovers via the alarm",
  async (_name, fail, reason) => {
    const provider = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", provider);
    await production(async (hub, db) => {
      for (const task of await hub.listTaskItems({ kind: "routine" })) {
        if (task.is_system) await hub.updateTask(task.id, { schedule_status: "paused" });
      }
      const config = {
        provider: "openai" as const,
        base_url: "https://fixture.invalid/v1",
        model: "test-model",
        api_key: "fixture-only",
      };
      provider.mockResolvedValueOnce(reply("1"));
      expect(await hub.testModel(config)).toMatchObject({ ok: true });
      expect(await hub.saveModelConfig(config)).toMatchObject({ availability: "ready" });
      const id = "sys_companion_diary";
      // Temporary failures open the circuit after three observations. A 429 immediately defers work.
      const attempts = reason === "rate_limited" ? 1 : 3;
      for (let i = 0; i < attempts; i++) {
        provider.mockImplementationOnce(async () => fail());
        await hub.runTaskNow(id);
      }
      const runs = (await hub.taskDetail(id))!.runs;
      expect(runs).toHaveLength(attempts);
      expect(runs.every((run) => run.status === "failed")).toBe(true);
      expect(JSON.stringify(runs)).not.toMatch(/private-provider-detail|fixture-only/);
      expect((await hub.listDiaries()).items).toEqual([]);
      const health = await hub.healthDiagnostics();
      expect(health.model).toMatchObject({ availability: "blocked", reason });
      expect(health.recent_events).toContainEqual(
        expect.objectContaining({
          event: "task.launch_failed",
          summary: reason,
          correlation_id: runs[0]!.id,
        }),
      );
      expect(JSON.stringify(health)).not.toMatch(/private-provider-detail|fixture-only/);
      const calls = provider.mock.calls.length;
      await expect(hub.generateDiary()).rejects.toThrow();
      expect(provider).toHaveBeenCalledTimes(calls);
      expect((await hub.createMoment({ content: "离线记录" })).moment?.content).toBe("离线记录");
      expect(provider).toHaveBeenCalledTimes(calls);
      const task = await hub.createTask({
        kind: "one_off",
        title: "等待确认",
        prompt: "仅在审批后执行",
      });
      const recurring = await hub.createTask({
        kind: "routine",
        title: "每分钟检查",
        prompt: "有发现才报告",
        crons: ["* * * * *"],
        target_channel: "feishu",
      });
      const now = await hub.advanceClock(0);
      for (const id of ["expires", "cancelled"]) {
        await createApprovalIfAbsent(
          db,
          {
            id,
            taskId: task.id,
            sessionId: task.id,
            toolTaskId: null,
            toolName: "mcp_call",
            toolCallId: id,
            actionSummary: "待确认",
            riskLevel: "high",
            params: {},
            expiresAt: now + (id === "expires" ? 60_000 : 600_000),
          },
          now,
        );
      }
      await hub.advanceClock(61_000);
      await hub.alarm();
      expect(await hub.listApprovals("expired")).toHaveLength(1);
      expect(provider).toHaveBeenCalledTimes(calls);
      await expect(hub.resolveApproval("expires", { decision: "approve" })).rejects.toThrow();
      expect(await hub.cancelTask(task.id)).toBe(true);
      expect(await hub.listApprovals("pending")).toEqual([]);
      expect(await hub.getApproval("cancelled")).toMatchObject({
        status: "rejected",
        execution_result: null,
      });
      provider.mockImplementation(async () => reply("1"));
      await hub.advanceClock(4 * 60_000 + 1000);
      await hub.alarm();
      expect((await hub.healthDiagnostics()).model).toMatchObject({ availability: "ready" });
      const callbacks = async () =>
        (await hub.getChatHistory({ channel: "feishu" })).messages.filter(
          (message) => message.lineage.trigger_source === `task_callback:${recurring.id}`,
        );
      await vi.waitFor(async () => expect(await callbacks()).toHaveLength(1));
      const afterRecovery = provider.mock.calls.length;
      expect(afterRecovery).toBe(calls + (reason === "unavailable" ? 3 : 2));
      await hub.alarm();
      expect(provider).toHaveBeenCalledTimes(afterRecovery);
      expect((await hub.taskDetail(id))!.runs).toHaveLength(attempts);
      const recoveredRuns = (await hub.taskDetail(recurring.id))!.runs;
      expect(recoveredRuns.map((run) => run.status)).toEqual(["done", "skipped"]);
      expect(await callbacks()).toHaveLength(1);
    });
  },
);

it("routes a scheduled finding to its target root once across repeated alarms and restart", async () => {
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (hub, state) => {
    await hub.bootstrap();
    const task = await hub.createTask({
      kind: "routine",
      title: "天气",
      target_channel: "feishu",
      fire_at: new Date(Date.now() + 60_000).toISOString(),
      prompt: `[mock]${JSON.stringify({ report: { kind: "success", summary: "天气预警", user_facing_message: "今天有雨" } })}`,
    });
    await hub.advanceClock(61_000);
    await hub.alarm();
    const callbacks = async (instance: UserHub) =>
      (await instance.getChatHistory({ channel: "feishu" })).messages.filter(
        (message) => message.lineage.trigger_source === `task_callback:${task.id}`,
      );
    await vi.waitFor(async () => expect(await callbacks(hub)).toHaveLength(1));
    const restarted = new UserHub(state, bindings);
    await restarted.bootstrap();
    await restarted.alarm();
    await restarted.alarm();
    expect(await callbacks(restarted)).toHaveLength(1);
    expect(
      (await restarted.getChatHistory({ channel: "web" })).messages.some(
        (message) => message.lineage.trigger_source === `task_callback:${task.id}`,
      ),
    ).toBe(false);
    expect((await restarted.taskDetail(task.id))?.runs).toHaveLength(1);
  });
});

it("binds a delegated task card to the exact run admitted by the root tool", async () => {
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (hub) => {
    const directive = { tool: "task_start", args: { title: "校对", prompt: "检查标点" } };
    await hub.sendChat({ channel: "web", text: `[mock]${JSON.stringify(directive)}` });
    const card = await vi.waitFor(
      async () => {
        const history = await hub.getChatHistory({ channel: "web" });
        const card = history.messages
          .flatMap((message) => message.parts)
          .find((part) => part.type === "task_status");
        expect(card).toBeDefined();
        return card;
      },
      { timeout: 3000 },
    );
    if (card?.type !== "task_status") throw new Error("Missing task card");
    const detail = await hub.taskDetail(card.task_id);
    expect(detail?.runs).toHaveLength(1);
    expect(card.run_id).toBe(detail!.runs[0]!.id);
  });
});

import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  createShiguangModels,
  emptyUsage,
} from "../src/agent/pi-providers";
import { setSetting } from "../src/durable/repos/settings";
import { createFollowUpTimer } from "../src/durable/repos/routines";
import type { Env } from "../src/env";
import { localDayRange } from "../src/lib/time";
import { sendEmail } from "../src/services/email";

const isolatedHub = () => {
  const hubs = (env as unknown as Env).USER_HUB;
  return hubs.get(hubs.idFromName(crypto.randomUUID()));
};

// Start away from midnight and the scheduled briefing even on a night-time CI run.
beforeEach(() => {
  const noon = Date.parse(new Date().toISOString().slice(0, 10) + "T04:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(noon + 86_400_000);
  return () => {
    clock.mockRestore();
  };
});

type Hub = ReturnType<typeof isolatedHub>;

interface Payload {
  system: Array<{ text: string; cache_control?: { type: string } }>;
  messages: unknown[];
}

// Exercise native generation and the real adapter without allowing network traffic.
const chat = async (hub: Hub, text: string | null, status = 200) =>
  runInDurableObject(hub, async (instance) => {
    await instance.bootstrap();
    const models = createShiguangModels({
      ANTHROPIC_API_KEY: "test",
      LLM_BASE_URL: "https://model.invalid",
    });
    const model = models.getModel(ANTHROPIC_LIGHT_PROVIDER_ID, "claude-haiku-4-5")!;
    const requests: Payload[] = [];
    const stream = vi
      .spyOn(instance["models"], "streamSimple")
      .mockImplementation((_model, context, options) =>
        models.streamSimple(model, context, {
          ...options,
          fetch: async (_input, init) => {
            requests.push(JSON.parse(String(init?.body)) as Payload);
            return Response.json(
              {
                ...(status === 200
                  ? { content: [{ type: "text", text: "收到" }], stop_reason: "end_turn" }
                  : { error: { message: "private provider detail" } }),
                usage: {
                  input_tokens: 3,
                  output_tokens: 2,
                  cache_read_input_tokens: 4,
                  cache_creation_input_tokens: 1,
                },
              },
              { status },
            );
          },
        }),
      );
    try {
      if (text === null) await instance.alarm();
      else await instance.sendChat({ text });
      await instance["waitUntilQuiescent"]();
      if (status === 503 || status === 429) {
        for (const delay of [1000, 2000]) {
          const wake = instance["harness"].wake().at;
          expect(wake).toBe(instance["now"]() + delay);
          await instance.advanceClock(delay);
          await instance.alarm();
          await instance["waitUntilQuiescent"]();
        }
      }
      return requests;
    } finally {
      stream.mockRestore();
    }
  });

const notices = (hub: Hub) =>
  runInDurableObject(hub, async (instance) =>
    instance["db"].all<{ run_answer_id: string; dispatch_status: string; parts_json: string }>(
      "SELECT run_answer_id, dispatch_status, parts_json FROM outbox WHERE target_channel = 'chat' ORDER BY created_at",
    ),
  );

const withSocket = async (hub: Hub, work: () => Promise<void>) => {
  const response = await hub.fetch("https://shiguang.test/", { headers: { Upgrade: "websocket" } });
  const socket = response.webSocket!;
  const frames: string[] = [];
  const ping = () =>
    new Promise<void>((resolve) => {
      const receive = (event: MessageEvent) => {
        if (JSON.parse(String(event.data)).type !== "ping") return;
        socket.removeEventListener("message", receive);
        resolve();
      };
      socket.addEventListener("message", receive);
    });
  socket.addEventListener("message", (event) => {
    if (JSON.parse(String(event.data)).type === "outbox.message") frames.push(String(event.data));
  });
  const ready = ping();
  socket.accept();
  try {
    await ready;
    await work();
    // The pong follows all prior broadcasts on the same connection.
    const flushed = ping();
    socket.send(JSON.stringify({ type: "ping" }));
    await flushed;
    return frames;
  } finally {
    socket.close();
  }
};

describe("UserHub model availability", () => {
  it("holds once on 402 and broadcasts just one safe notice", async () => {
    const hub = isolatedHub();
    const frames = await withSocket(hub, async () => {
      expect(await chat(hub, "第一次", 402)).toHaveLength(1);
      expect(await chat(hub, "再次尝试")).toHaveLength(0);
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain("我暂时连不上模型");
    expect(frames[0]).not.toContain("private provider detail");
    expect(await notices(hub)).toMatchObject([
      { run_answer_id: expect.stringMatching(/^outage:/), dispatch_status: "sent" },
    ]);
    await hub.advanceClock(300_000);
    expect(await runDurableObjectAlarm(hub)).toBe(true);
    expect(await chat(hub, "服务恢复")).toHaveLength(1);
  });

  it("survives eviction and recovers with context after the five-minute alarm", async () => {
    const hub = isolatedHub();
    await runInDurableObject(hub, async (instance) => {
      await instance.bootstrap();
      await instance["guard"].observe(
        { stopReason: "error", errorMessage: "billing", usage: emptyUsage() },
        "chat",
      );
    });
    await evictDurableObject(hub);
    expect(await chat(hub, "驱逐后")).toHaveLength(0);
    await hub.advanceClock(300_000);
    expect(await runDurableObjectAlarm(hub)).toBe(true);
    const requests = await chat(hub, "恢复后");
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]?.messages)).toContain("模型服务中断已恢复");
    expect(await notices(hub)).toHaveLength(2);
    const used = await runInDurableObject(hub, (instance) =>
      instance["db"].get<{ total: number }>(
        "SELECT SUM(tokens_used) AS total FROM run_traces WHERE trigger_source <> 'outage_probe'",
      ),
    );
    expect(used?.total).toBe(10);
  });

  it("limits 503 retries to three attempts before holding", async () => {
    const hub = isolatedHub();
    expect(await chat(hub, "失败", 503)).toHaveLength(3);
    expect(await chat(hub, "再试")).toHaveLength(0);
    expect(await notices(hub)).toHaveLength(1);
    const used = await runInDurableObject(hub, (instance) =>
      instance["db"].get<{ total: number }>("SELECT SUM(tokens_used) AS total FROM run_traces"),
    );
    expect(used?.total).toBe(30);
  });

  it("recovers manually after the entire six-hour window was blocked by the daily budget", async () => {
    const hub = isolatedHub();
    await runInDurableObject(hub, async (instance) => {
      await instance.bootstrap();
      await setSetting(instance["db"], "daily_token_limit", 10, Date.now());
    });
    expect(await chat(hub, "首次请求", 402)).toHaveLength(1);
    await runInDurableObject(hub, async (instance) => {
      const guard = instance["guard"];
      for (let i = 0; i < 72; i++) {
        await instance.advanceClock(300_000);
        await guard.probe();
      }
      expect(await guard.nextProbe()).toBeUndefined();
      expect(await guard.isHeld()).toBe(true);
      expect(
        await instance["db"].all("SELECT id FROM run_traces WHERE trigger_source='outage_probe'"),
      ).toEqual([]);
    });
    expect(await hub.probeModel()).toEqual({ status: "daily_limit" });
    expect(await chat(hub, "今天仍然超额")).toHaveLength(0);
    await hub.advanceClock(18 * 3600_000);
    await runInDurableObject(hub, async (instance) => {
      await instance["guard"].probe();
      expect(await instance["guard"].isHeld()).toBe(true);
      const mock = vi
        .spyOn(instance["models"], "completeSimple")
        .mockImplementationOnce(async (model) => ({
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: "text", text: "1" }],
          stopReason: "stop",
          timestamp: Date.now(),
          usage: { ...emptyUsage(), input: 2, output: 1, totalTokens: 3 },
        }));
      try {
        expect(await instance.probeModel()).toEqual({ status: "recovered" });
        expect(mock).toHaveBeenCalledOnce();
        expect(
          await instance["db"].all(
            "SELECT tokens_used FROM run_traces WHERE trigger_source='outage_probe'",
          ),
        ).toEqual([{ tokens_used: 3 }]);
      } finally {
        mock.mockRestore();
      }
    });
    const requests = await chat(hub, "新的一天");
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]?.messages)).toContain("模型服务中断已恢复");
    expect(await chat(hub, "本次返回后已超额")).toHaveLength(0);
  });

  it("backs off on 429 without tripping the billing breaker", async () => {
    const hub = isolatedHub();
    expect(await chat(hub, "限流", 429)).toHaveLength(3);
    expect(await chat(hub, "恢复")).toHaveLength(1);
    const used = await runInDurableObject(hub, (instance) =>
      instance["db"].get<{ total: number }>("SELECT SUM(tokens_used) AS total FROM run_traces"),
    );
    expect(used?.total).toBe(40);
  });

  it("keeps the cached prefix stable, counts cache tokens and blocks further main and background requests until tomorrow", async () => {
    const hub = isolatedHub();
    await runInDurableObject(hub, async (instance) => {
      await instance.bootstrap();
      await setSetting(instance["db"], "daily_token_limit", 20, Date.now());
    });
    const [first] = await chat(hub, "第一轮事件");
    await hub.advanceClock(60_000);
    const [second] = await chat(hub, "第二轮事件");
    const cached = (payload: Payload) => payload.system.find((block) => block.cache_control);
    expect(cached(first!)).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(cached(second!)).toEqual(cached(first!));
    expect(cached(first!)?.text).not.toMatch(/第一轮事件|进行中的后台任务|本轮触发|\d{2}:\d{2}/);
    expect(first?.system[0]).toEqual(cached(first!));
    expect(second?.system).not.toEqual(first?.system);
    const frames = await withSocket(hub, async () => {
      expect(await chat(hub, "超额")).toHaveLength(0);
      expect(await chat(hub, "再试")).toHaveLength(0);
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain("今天的用量已到上限");
    expect(await notices(hub)).toHaveLength(3);
    const routine = await hub.createRoutineItem({
      title: "例程",
      prompt: "静默检查",
      cron_expr: "* * * * *",
    });
    await hub.advanceClock(65_000);
    expect(await chat(hub, null)).toHaveLength(0);
    const traces = await runInDurableObject(hub, (instance) =>
      instance["db"].all(
        "SELECT outcome,tokens_used FROM run_traces WHERE trigger_source = ?",
        routine.id,
      ),
    );
    expect(traces).toEqual([{ outcome: "failed", tokens_used: 0 }]);
    expect(await notices(hub)).toHaveLength(3);
    await hub.advanceClock(86_400_000);
    expect(await chat(hub, "新的一天")).toHaveLength(1);
    const daily = await runInDurableObject(hub, (instance) =>
      instance["db"].get<{ total: number }>("SELECT SUM(tokens_used) AS total FROM run_traces"),
    );
    expect(daily?.total).toBe(30);
  });

  it("retains the full context if the guard cannot authorize a summary", async () => {
    const hub = isolatedHub();
    await chat(hub, "未完成的花园设计");
    await chat(hub, "x".repeat(85_000));
    await runInDurableObject(hub, async (instance) => {
      const harness = instance["harness"];
      const root = await harness.root(BACKGROUND_CONTEXT);
      const summary = vi
        .spyOn(instance["guard"], "text")
        .mockRejectedValue(new Error("unavailable"));
      const fallback = vi.spyOn(instance["models"], "completeSimple");
      try {
        const task = await root.compact("保留目标", BACKGROUND_CONTEXT);
        await harness.waitForTask(task, BACKGROUND_CONTEXT);
        await harness.waitForIdle(BACKGROUND_CONTEXT);
        expect(summary).toHaveBeenCalledOnce();
        expect(fallback.mock.calls.length).toBe(0);
      } finally {
        fallback.mockRestore();
        summary.mockRestore();
      }
    });
    const [payload] = await chat(hub, "继续");
    expect(JSON.stringify(payload?.messages).includes("未完成的花园设计")).toBe(true);
  });

  it("passes the semantic handoff and the recent turn to the next generation", async () => {
    const hub = isolatedHub();
    await chat(hub, "交接目标是蓝桥，邮件已经发送");
    await chat(hub, "保留最近一轮" + "x".repeat(85_000));
    const summary = "蓝桥项目：邮件已发，无需重发";
    const inputs: string[] = [];
    await runInDurableObject(hub, async (instance) => {
      const harness = instance["harness"];
      const root = await harness.root(BACKGROUND_CONTEXT);
      const complete = vi
        .spyOn(instance["guard"], "text")
        .mockImplementation(async (_source, _system, input) => {
          inputs.push(input);
          return summary;
        });
      try {
        const task = await root.compact("保留审批结果", BACKGROUND_CONTEXT);
        await harness.waitForTask(task, BACKGROUND_CONTEXT);
        await harness.waitForIdle(BACKGROUND_CONTEXT);
      } finally {
        complete.mockRestore();
      }
    });
    expect(inputs[0]).toContain("交接目标是蓝桥");
    expect(inputs[0]).toContain("保留审批结果");
    const [payload] = await chat(hub, "继续");
    const history = JSON.stringify(payload?.messages);
    expect(history).toContain(summary);
    expect(history).toContain("保留最近一轮");
    expect(history).not.toContain("交接目标是蓝桥");
  });
});

it("marks late routine and follow-up inputs with both times only beyond five minutes", async () => {
  const hub = isolatedHub();
  const routine = await hub.createRoutineItem({
    title: "检查",
    prompt: "例程检查",
    cron_expr: "* * * * *",
  });
  const planned = Date.parse(routine.next_run_at!);
  const actual = planned + 300_001;
  await runInDurableObject(hub, async (instance) => {
    await createFollowUpTimer(instance["db"], { dueAt: planned, note: "超时提醒" }, Date.now());
    await createFollowUpTimer(instance["db"], { dueAt: planned + 1, note: "准点边界" }, Date.now());
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(actual);
  try {
    const requests = await chat(hub, null);
    const inputs = requests.map((r) => JSON.stringify(r.messages));
    const late = `Late: scheduled=${routine.next_run_at} actual=${new Date(actual).toISOString()}`;
    expect(inputs).toHaveLength(3);
    for (const text of ["例程检查", "超时提醒"])
      expect(inputs.find((input) => input.includes(text))).toContain(late);
    const boundary = inputs.find((input) => input.includes("准点边界"));
    expect(boundary).toBeDefined();
    expect(boundary).not.toContain("Late:");
  } finally {
    clock.mockRestore();
  }
});

it("dispatches one approved email with its approval ID across a replay", async () => {
  const hub = isolatedHub();
  await runInDurableObject(hub, async (instance) => {
    await instance.bootstrap();
    const args = { to: "a@example.com", subject: "通知", body: "测试" };
    const keys: (string | null)[] = [];
    const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== "https://api.resend.com/emails") throw new Error("unexpected endpoint");
      keys.push(request.headers.get("Idempotency-Key"));
      return Response.json({ id: "sent" });
    });
    const original = instance["env"];
    instance["env"] = { ...original, RESEND_API_KEY: "test" };
    try {
      await instance.sendChat({
        text: `[mock]${JSON.stringify({ tools: [{ tool: "send_email", args }], report: { kind: "success", summary: "已完成" } })}`,
      });
      await instance["waitUntilQuiescent"]();
      expect(keys).toEqual([]);
      const approval = await instance["db"].get<{ id: string }>(
        "SELECT id FROM approvals WHERE status='pending'",
      );
      const id = approval!.id;
      await instance.resolveApproval(id, { decision: "approve" });
      await instance["waitUntilQuiescent"]();
      await expect(instance.resolveApproval(id, { decision: "approve" })).rejects.toMatchObject({
        status: 409,
      });
      expect(keys).toEqual([`approval:${id}`]);
    } finally {
      instance["env"] = original;
      mock.mockRestore();
    }
  });
});

it.each([
  ["Asia/Shanghai", "2026-12-18", "2026-12-17T16:00Z", "2026-12-18T16:00Z"],
  ["America/New_York", "2026-03-08", "2026-03-08T05:00Z", "2026-03-09T04:00Z"],
  ["America/New_York", "2026-11-01", "2026-11-01T04:00Z", "2026-11-02T05:00Z"],
  ["America/Sao_Paulo", "2018-11-04", "2018-11-04T03:00Z", "2018-11-05T02:00Z"],
])("resolves the local day in %s on %s", (zone, day, start, end) => {
  const range = [Date.parse(start), Date.parse(end)];
  for (const at of [Date.parse(day + "T12:00Z"), Date.parse(start), Date.parse(end) - 1]) {
    expect(localDayRange(zone, at)).toEqual(range);
  }
  expect(localDayRange(zone, Date.parse(end))[0]).toBe(Date.parse(end));
});

it("sends the approval key only in Resend headers and simulates locally without a key", async () => {
  const requests: Request[] = [];
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ id: "mock" });
  });
  const input = {
    to: "a@example.com",
    subject: "测试",
    body: "已审批",
    idempotencyKey: "approval:a" as const,
  };
  try {
    await sendEmail({} as Env, input);
    expect(requests).toHaveLength(0);
    for (const id of ["a", "a", "b"]) {
      await sendEmail({ RESEND_API_KEY: "test" } as Env, {
        ...input,
        idempotencyKey: `approval:${id}`,
      });
    }
    expect(requests.map((request) => request.headers.get("Idempotency-Key"))).toEqual([
      "approval:a",
      "approval:a",
      "approval:b",
    ]);
    expect(requests[0]?.url).toBe("https://api.resend.com/emails");
    expect(requests[0]?.method).toBe("POST");
    expect(await requests[0]?.json()).toEqual({
      from: "ShiGuang <hello@example.com>",
      to: [input.to],
      subject: input.subject,
      text: input.body,
    });
  } finally {
    mock.mockRestore();
  }
});

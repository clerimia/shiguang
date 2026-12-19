import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  api,
  isMemberHubPath,
  mediaUrl,
  setCareDeniedHandler,
  setCareMemberId,
} from "../lib/api";
import { defaultHomeRoute, scopedKey, settingsKeys } from "../lib/care";

const okJson = (data: unknown) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("care API scope and query isolation", () => {
  const memberId = "u_abcdefghijklmnopqrstu";

  beforeEach(() => {
    setCareMemberId(null);
    setCareDeniedHandler(null);
  });

  afterEach(() => {
    setCareMemberId(null);
    setCareDeniedHandler(null);
    vi.unstubAllGlobals();
  });

  it("attaches X-Care-Member only to member hub endpoints and never to auth/household/me", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => okJson({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    setCareMemberId(memberId);

    await api.bootstrap();
    await api.chatHistory();
    await api.listAtoms({});
    await api.listRoutines();
    await api.memoryTree();
    await api.briefings();
    await api.diaries();
    await api.profileSettings();
    await api.inspector();
    await api.updateCompanion({ name: "妈妈的小助手" });

    await api.authConfig();
    await api.login("secret");
    await api.startEmailOtp("mom@example.test");
    await api.verifyEmailOtp("mom@example.test", "123456");
    await api.logout();
    await api.listMembers();
    await api.inviteMember({ email: "mom@example.test" });
    await api.updateMember(memberId, { display_name: "妈妈" });
    await api.revokeMember(memberId);
    await api.updateMyPreferences({ care_visible: false });

    const calls = fetchMock.mock.calls.map(([path, init]) => ({
      path: String(path),
      careHeader: new Headers(init?.headers).get("X-Care-Member"),
    }));

    const hubCalls = calls.slice(0, 10);
    const controlPlaneCalls = calls.slice(10);

    for (const call of hubCalls) {
      expect(call.careHeader, call.path).toBe(memberId);
    }
    for (const call of controlPlaneCalls) {
      expect(call.careHeader, call.path).toBeNull();
    }
  });

  it("scopes only usage to the selected member across the seven settings endpoints", async () => {
    const mock = vi.fn<typeof fetch>(async () => okJson({}));
    vi.stubGlobal("fetch", mock);
    setCareMemberId(memberId);
    await api.modelConfig();
    await api.updateModelConfig({ provider: "mock" });
    await api.testModel();
    await api.connectorsConfig();
    await api.updateConnectorsConfig({ search: { enabled: false } });
    await api.testConnector({ connector: "email" });
    await api.settingsUsage();
    expect(
      mock.mock.calls.map(([path, init]) => [
        path,
        init?.method ?? "GET",
        new Headers(init?.headers).get("X-Care-Member"),
      ]),
    ).toEqual([
      ["/api/settings/model", "GET", null],
      ["/api/settings/model", "PUT", null],
      ["/api/settings/model/test", "POST", null],
      ["/api/settings/connectors", "GET", null],
      ["/api/settings/connectors", "PUT", null],
      ["/api/settings/connectors/test", "POST", null],
      ["/api/settings/usage", "GET", memberId],
    ]);
    expect(settingsKeys.usage(memberId)).not.toEqual(settingsKeys.usage("self"));
  });

  it("matches member hub paths accurately", () => {
    expect(isMemberHubPath("/api/bootstrap")).toBe(true);
    expect(isMemberHubPath("/api/push/config")).toBe(true);
    expect(isMemberHubPath("/api/push/subscribe")).toBe(true);
    expect(isMemberHubPath("/api/corridor/atoms?limit=30")).toBe(true);
    expect(isMemberHubPath("/api/media/media/u_1/a.png")).toBe(true);
    expect(isMemberHubPath("/api/auth/login")).toBe(false);
    expect(isMemberHubPath("/api/household/members")).toBe(false);
    expect(isMemberHubPath("/api/me/preferences")).toBe(false);
    expect(isMemberHubPath("/api/model/probe")).toBe(false);
  });

  it("appends ?as_member= to media URLs only in care view", () => {
    expect(mediaUrl(null, memberId)).toBeUndefined();
    expect(mediaUrl("/api/media/media/u_1/a.png", null)).toBe("/api/media/media/u_1/a.png");
    expect(mediaUrl("/api/media/media/u_1/a.png", memberId)).toBe(
      `/api/media/media/u_1/a.png?as_member=${memberId}`,
    );
    expect(mediaUrl("/api/media/media/u_1/a.png?v=2", memberId)).toBe(
      `/api/media/media/u_1/a.png?v=2&as_member=${memberId}`,
    );
    expect(mediaUrl("https://cdn.example.test/photo.png", memberId)).toBe(
      "https://cdn.example.test/photo.png",
    );
  });

  it("notifies care denied handler on non-read-only 403 but ignores CARE_READ_ONLY", async () => {
    const denied = vi.fn();
    setCareDeniedHandler(denied);
    setCareMemberId(memberId);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { code: "CARE_READ_ONLY", message: "仅查看" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await expect(api.sendChat({ text: "hi" })).rejects.toMatchObject({
      status: 403,
      code: "CARE_READ_ONLY",
    });
    expect(denied).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "无权限" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await expect(api.chatHistory()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(denied).toHaveBeenCalledWith(memberId);
  });

  it("isolates query keys per viewMemberId and clears all cached views on queryClient.clear()", () => {
    const client = new QueryClient();
    const adminId = "u_admin1234567890123456";
    const momId = memberId;

    client.setQueryData(scopedKey("chat", adminId), { messages: ["admin"], user_messages: [] });
    client.setQueryData(scopedKey("chat", momId), { messages: ["mom"], user_messages: [] });

    expect(client.getQueryData(scopedKey("chat", adminId))).toEqual({
      messages: ["admin"],
      user_messages: [],
    });
    expect(client.getQueryData(scopedKey("chat", momId))).toEqual({
      messages: ["mom"],
      user_messages: [],
    });

    client.clear();
    expect(client.getQueryData(scopedKey("chat", adminId))).toBeUndefined();
    expect(client.getQueryData(scopedKey("chat", momId))).toBeUndefined();
  });

  it("routes mobile simple mode users to /chat and others to /", () => {
    expect(defaultHomeRoute({ ui_density: "simple" }, false)).toBe("/chat");
    expect(defaultHomeRoute({ ui_density: "simple" }, true)).toBe("/");
    expect(defaultHomeRoute({ ui_density: "standard" }, false)).toBe("/");
    expect(defaultHomeRoute({ ui_density: "standard" }, true)).toBe("/");
  });

  it("converts non-JSON HTML 502/200 responses to ApiRequestError instead of JSON.parse SyntaxError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", {
            status: 502,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      ),
    );
    const err502 = await api.startEmailOtp("mom@example.test").catch((e: unknown) => e);
    expect(err502).toBeInstanceOf(ApiRequestError);
    expect(err502).toMatchObject({
      status: 502,
      code: "REQUEST_FAILED",
      message: "请求失败（502）",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<!DOCTYPE html><html><body>SPA fallback</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      ),
    );
    const err200 = await api.authConfig().catch((e: unknown) => e);
    expect(err200).toBeInstanceOf(ApiRequestError);
    expect(err200).toMatchObject({
      status: 200,
      code: "INVALID_RESPONSE",
      message: "服务返回了无效响应",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    await expect(api.logout()).resolves.toBeNull();
  });
});

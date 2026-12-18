import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, isMemberHubPath, mediaUrl, setCareDeniedHandler, setCareMemberId } from "../lib/api";
import { defaultHomeRoute, scopedKey } from "../lib/care";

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

  it("matches member hub paths accurately", () => {
    expect(isMemberHubPath("/api/bootstrap")).toBe(true);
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
});

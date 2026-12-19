import { Hono } from "hono";
import { inviteMemberSchema, preferencesSchema, updateMemberSchema } from "@shiguang/shared";
import { getRegistry } from "../../durable/household-registry";
import { getHub } from "../../durable/user-hub";
import { conflict, forbidden, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson } from "../validate";

export const householdRoutes = new Hono<AppEnv>();

householdRoutes.get("/api/household/members", async (c) => {
  return c.json({ members: await getRegistry(c.env).listMembers() });
});

householdRoutes.post("/api/household/invite", async (c) => {
  const input = await readJson(c, inviteMemberSchema);
  const result = await getRegistry(c.env).invite(c.var.caller.id, input);
  if (!result) throw conflict("该邮箱已加入家庭");
  return c.json(result, 201);
});

householdRoutes.patch("/api/household/members/:id", async (c) => {
  const input = await readJson(c, updateMemberSchema);
  const member = await getRegistry(c.env).update(c.req.param("id"), input);
  if (member === false) throw forbidden("不能停用管理员");
  if (!member) throw notFound("成员不存在");
  if (input.display_name && member.status === "active") {
    await getHub(c.env, member.id).refreshMemberSettings();
  }
  return c.json(member);
});

householdRoutes.post("/api/household/members/:id/revoke", async (c) => {
  if (!(await getRegistry(c.env).revoke(c.req.param("id")))) throw notFound("成员不存在");
  return c.json({ ok: true });
});

householdRoutes.patch("/api/me/preferences", async (c) => {
  const input = await readJson(c, preferencesSchema);
  const member = await getRegistry(c.env).update(c.var.caller.id, input);
  if (!member) throw notFound("成员不存在");
  if (input.display_name && member.status === "active") {
    await getHub(c.env, member.id).refreshMemberSettings();
  }
  return c.json(member);
});

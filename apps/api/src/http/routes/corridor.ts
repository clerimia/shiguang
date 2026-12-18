import { Hono } from "hono";
import { corridorListQuerySchema, createAtomSchema, updateAtomSchema } from "@shiguang/shared";
import { getHub } from "../../durable/user-hub";
import { notFound } from "../../lib/errors";
import { assertMemberImage } from "../../services/media";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const corridorRoutes = new Hono<AppEnv>();

corridorRoutes.get("/api/corridor/atoms", async (c) => {
  const query = readQuery(c, corridorListQuerySchema);
  const result = await getHub(c.env, c.var.targetHubId).listCorridorAtoms(query);
  return c.json(result);
});

corridorRoutes.post("/api/corridor/atoms", async (c) => {
  const body = await readJson(c, createAtomSchema);
  if (body.image_r2_key) assertMemberImage(body.image_r2_key, c.var.targetHubId);
  const atom = await getHub(c.env, c.var.targetHubId).createCorridorAtom(body);
  return c.json(atom, 201);
});

corridorRoutes.patch("/api/corridor/atoms/:id", async (c) => {
  const body = await readJson(c, updateAtomSchema);
  const atom = await getHub(c.env, c.var.targetHubId).updateCorridorAtom(c.req.param("id"), body);
  if (!atom) throw notFound("记录不存在");
  return c.json(atom);
});

corridorRoutes.delete("/api/corridor/atoms/:id", async (c) => {
  const ok = await getHub(c.env, c.var.targetHubId).deleteCorridorAtom(c.req.param("id"));
  return c.json({ ok });
});

corridorRoutes.get("/api/corridor/atoms/:rootId/replies", async (c) => {
  const thread = await getHub(c.env, c.var.targetHubId).readThread(c.req.param("rootId"));
  if (!thread) throw notFound("线索不存在");
  return c.json(thread);
});

corridorRoutes.post("/api/corridor/atoms/:rootId/replies", async (c) => {
  const body = await readJson(c, createAtomSchema);
  if (body.image_r2_key) assertMemberImage(body.image_r2_key, c.var.targetHubId);
  const reply = await getHub(c.env, c.var.targetHubId).createThreadReply(
    c.req.param("rootId"),
    body,
  );
  return c.json(reply, 201);
});

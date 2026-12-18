import { Hono } from "hono";
import { memorySaveSchema } from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const pathQuerySchema = z.object({ path: z.string().min(1).max(200) });

export const memoryRoutes = new Hono<AppEnv>();

memoryRoutes.get("/api/memories", async (c) => {
  const tree = await getHub(c.env, c.var.targetHubId).memoryTree();
  return c.json(tree);
});

memoryRoutes.get("/api/memories/file", async (c) => {
  const { path } = readQuery(c, pathQuerySchema);
  const file = await getHub(c.env, c.var.targetHubId).memoryFile(path);
  if (!file) throw notFound("记忆文件不存在");
  return c.json(file);
});

memoryRoutes.put("/api/memories/file", async (c) => {
  const body = await readJson(c, memorySaveSchema);
  const result = await getHub(c.env, c.var.targetHubId).saveMemory(body);
  if (!result.ok) {
    return c.json(
      {
        error: { code: "VERSION_CONFLICT", message: "文件已被其他操作更新" },
        file: result.conflict,
      },
      409,
    );
  }
  return c.json({ file: result.file });
});

memoryRoutes.delete("/api/memories/file", async (c) => {
  const { path } = readQuery(c, pathQuerySchema);
  if (!path.endsWith(".md")) throw badRequest("只能删除 Markdown 记忆文件");
  const ok = await getHub(c.env, c.var.targetHubId).removeMemory(path);
  return c.json({ ok });
});

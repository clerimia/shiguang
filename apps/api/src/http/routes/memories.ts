import { Hono } from "hono";
import {
  memorySaveSchema,
  memoryFolderNameSchema,
  memoryFolderCreateSchema,
} from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import { badRequest, conflict, notFound } from "../../lib/errors";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

const pathQuerySchema = z.object({ path: z.string().min(1).max(200) });

export const memoryRoutes = new Hono<AppEnv>();

memoryRoutes.get("/api/memories", async (c) => {
  const tree = await getHub(c.env, c.var.targetHubId).memoryTree();
  return c.json(tree);
});

memoryRoutes.post("/api/memories/folders", async (c) => {
  const { name } = await readJson(c, memoryFolderCreateSchema);
  if (!(await getHub(c.env, c.var.targetHubId).createFolder(name))) throw conflict("文件夹已存在");
  return c.json({ ok: true }, 201);
});

memoryRoutes.delete("/api/memories/folders/:name", async (c) => {
  const parsed = memoryFolderNameSchema.safeParse(c.req.param("name"));
  if (!parsed.success) throw badRequest("文件夹名称不可用");
  const result = await getHub(c.env, c.var.targetHubId).deleteFolder(parsed.data);
  if (result === "nonempty") throw conflict("只能删除空文件夹");
  if (result === "missing") throw notFound("文件夹不存在");
  return c.json({ ok: true });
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

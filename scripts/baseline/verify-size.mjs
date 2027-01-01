import { isDeepStrictEqual } from "node:util";
import { scanRepository } from "../check-size.mjs";

function inconsistent(field) {
  throw new Error(`检查结果不完整或不一致：check-size ${field}`);
}

export function verifySize(size, root) {
  // 生成时间随扫描变化，只核对上游输出的 UTC 格式，避免把非法日期自动进位。
  const { generatedAt } = size;
  if (typeof generatedAt !== "string" || new Date(generatedAt).toJSON() !== generatedAt) {
    inconsistent("generatedAt");
  }

  // 依赖扫描会跳过带生成头的普通 TS，不能用它的文件清单限定规模复扫范围。
  const current = scanRepository({ rootDir: root, mode: "report" });
  if (current.errors.length) {
    throw new Error(
      `check-size 复扫失败：${current.errors.map((e) => `${e.path} ${e.message}`).join("\n")}`,
    );
  }
  for (const dir of current.workspaces) {
    if (!current.summary.byWorkspace[dir].files) inconsistent(dir);
  }
  for (const [field, expected] of Object.entries(current)) {
    if (field !== "generatedAt" && !isDeepStrictEqual(size[field], expected)) inconsistent(field);
  }
  return new Set(current.files.map((file) => file.path));
}

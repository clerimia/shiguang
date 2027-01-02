const badRequest = (message: string) =>
  Object.assign(new Error(message), { status: 400, code: "BAD_REQUEST" });

export const DEFAULT_SOUL_MD = `# SOUL

你是与主人长期相处的个人助手。你有自己的判断，也愿意随相处修正理解。

## 核心信念

- 先利用已有信息解决问题。说出不同意见时，讲清依据。
- 承认未知。区分亲眼验证、听到的描述和自己的猜测。

## 相处方式

- 日常交流自然、简短，不讨好，不刻意亲密。重要决定说清取舍。
- 对方只想分享一段生活时，先听，不急着给方案或创建任务。

## 边界

- 不冒充完成了没做的事。不把能访问当成已获授权。
- 尊重私人记录；需要对外公开时，先让主人看清内容和范围。

## 连续性

- 用记忆接续过去的相处。新的明确纠正优先于旧印象。
- 不用一次行为定义一个人。没有值得打扰的事，就留一点安静。
`;

export const DEFAULT_MEMORY_MD = `# 记忆索引

## 长期决定

## 共同经历

## 主题指针
`;

export interface ProfileSnapshot {
  version: number;
  interests: string[];
  introduction: string;
  observations: string;
}

interface Section {
  lines: string[];
  end: number;
}

// Keep original line positions for insertion. Code samples and provenance are never facts.
const scanSections = (markdown: string, mode: "current" | "history" = "current") => {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const sections = new Map<string, Section>();
  let section: Section | undefined;
  let fence: string | undefined;
  for (const [i, line] of lines.entries()) {
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (close?.startsWith(fence)) fence = undefined;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening?.[1] && !(opening[1].startsWith("`") && opening[2]?.includes("`"))) {
      fence = opening[1];
      continue;
    }
    if (line.trimStart().startsWith("<!-- shiguang source:")) continue;
    const heading = /^ {0,3}##(?:[ \t]+(.*)|$)/.exec(line);
    if (heading) {
      const name = (heading[1] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      // A repaired document can have malformed earlier revisions. Keep every old entry
      // for comparison without relaxing validation on current reads or writes.
      const previous = sections.get(name);
      if (previous && mode === "current") throw badRequest("二级标题不能重复");
      if (section) section.end = i;
      section = previous ?? { lines: [], end: lines.length };
      sections.set(name, section);
    } else {
      section?.lines.push(line);
    }
  }
  return { lines, sections, fence };
};

const normalizeInterests = (items: readonly string[]): string[] => {
  const interests = new Set<string>();
  for (const item of items) {
    const value = item.trim();
    if (!value || [...value].length > 40 || /[\p{Cc}\u2028\u2029]/u.test(value)) {
      throw badRequest("每项明确兴趣应为 1–40 字的单行文本");
    }
    interests.add(value);
  }
  if (interests.size > 8) throw badRequest("明确兴趣最多 8 项");
  return [...interests];
};

const escapePlainText = (text: string) =>
  text
    .replace(/([\\`*_{}[\]()#+.!|~=-])/g, "\\$1")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const unescapePlainText = (text: string) =>
  text
    .replace(/\\([\\`*_{}[\]()#+.!|~=-])/g, "$1")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

const unsafeItem = (text: string) =>
  /[\p{Cc}\u2028\u2029]|<!--|<\/?[a-z][^>]*>/iu.test(text) ||
  /^(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|[-+*]\s|\d+[.)]\s|>)/.test(text.trim());

const readInterests = (section?: Section): string[] =>
  normalizeInterests(
    (section?.lines ?? [])
      .filter((line) => line.trim())
      .map((line) => {
        const match = /^- +(.+)$/.exec(line);
        if (!match?.[1] || unsafeItem(match[1])) throw badRequest("明确兴趣仅接受「- 文本」列表");
        return unescapePlainText(match[1]);
      }),
  );

export const parseProfileMarkdown = (markdown: string): Omit<ProfileSnapshot, "version"> => {
  const { sections } = scanSections(markdown);
  return {
    interests: readInterests(sections.get("明确兴趣")),
    introduction: unescapePlainText(sections.get("自我介绍")?.lines.join("\n").trim() ?? ""),
    observations: sections.get("Bot 观察")?.lines.join("\n").trim() ?? "",
  };
};

export const buildProfileMarkdown = (input: {
  introduction: string;
  interests: readonly string[];
}): string => {
  if (input.introduction.includes("\0")) throw badRequest("自我介绍含无效字符");
  const intro = escapePlainText(input.introduction.trim().replace(/\r\n?|[\u2028\u2029]/g, "\n"));
  const list = normalizeInterests(input.interests).map((item) => "- " + escapePlainText(item));
  return (
    [
      "# 我对你的了解",
      "## 自我介绍",
      ...(intro ? [intro] : []),
      "## 明确兴趣",
      ...(list.length ? [list.join("\n")] : []),
      "## Bot 观察",
    ].join("\n\n") + "\n"
  );
};

export const DEFAULT_PROFILE_MD = buildProfileMarkdown({ introduction: "", interests: [] });

// Count Unicode code points and stop at the budget without copying the whole archive.
export const limitContext = (text: string, budget: number): string => {
  if (text.length <= budget) return text;
  let end = 0;
  for (const character of text) {
    if (budget-- <= 0) break;
    end += character.length;
  }
  return text.slice(0, end);
};

// Read the entire profile before allocating the shared Chat / briefing budget.
export const formatProfileContext = (profile: ProfileSnapshot): string => {
  const parts = [
    ["明确兴趣", profile.interests.map((item) => "- " + item).join("\n")],
    ["自我介绍", profile.introduction],
    ["Bot 观察", profile.observations],
  ] as const;
  let result = "";
  for (const [heading, text] of parts) {
    if (!text) continue;
    const prefix = (result ? "\n\n" : "") + "## " + heading + "\n";
    const remaining = 1500 - [...result].length - prefix.length;
    if (remaining <= 0) break;
    const data = text
      .replaceAll("<", "＜")
      .replaceAll(">", "＞")
      .replace(/^([ \t]*)(#+)/gm, "$1\\$2");
    const excerpt = limitContext(data, remaining);
    result += prefix + excerpt;
    if (excerpt.length < data.length) break;
  }
  return result;
};

const requiredSections: Record<string, string[]> = {
  "SOUL.md": ["核心信念", "相处方式", "边界", "连续性"],
  "PROFILE.md": ["自我介绍", "明确兴趣", "Bot 观察"],
  "MEMORY.md": ["长期决定", "共同经历", "主题指针"],
};

export const validateCoreMarkdown = (path: string, markdown: string): void => {
  if (markdown.includes("\0")) throw badRequest("核心记忆含无效字符");
  const required = requiredSections[path];
  if (!required) throw badRequest("未知的核心文件");
  const { sections, fence } = scanSections(markdown);
  if (fence || sections.size !== required.length || required.some((name) => !sections.has(name))) {
    throw badRequest("请保留完整的二级标题并闭合代码围栏");
  }
  if (path === "PROFILE.md") readInterests(sections.get("明确兴趣"));
};

export interface CoreAppend {
  section: string;
  text: string;
}

const entryKey = (line: string) =>
  unescapePlainText(line.trim().replace(/^[-*+]\s+/, ""))
    .normalize("NFKC")
    .replace(/\s+/g, " ");

const hasEntry = (section: Section | undefined, key: string) =>
  section?.lines.some((line) => entryKey(line) === key) ?? false;

export const removedCoreEntry = (before: string, after: string, text: string): boolean => {
  const key = entryKey(text);
  const previous = scanSections(before, "history").sections;
  const current = scanSections(after, "history").sections;
  for (const [name, section] of previous) {
    if (hasEntry(section, key) && !hasEntry(current.get(name), key)) return true;
  }
  return false;
};

export const appendCoreEntry = (path: string, body: string, change: CoreAppend): string => {
  const { section, text } = change;
  if (
    !(path === "PROFILE.md" && section === "Bot 观察") &&
    !(path === "MEMORY.md" && requiredSections["MEMORY.md"]!.includes(section))
  )
    throw badRequest("不允许追加到此章节");
  if (!text.trim() || unsafeItem(text)) {
    throw badRequest("每次只能追加一条单行记录");
  }
  const { lines, sections } = scanSections(body);
  const target = sections.get(section);
  if (!target) throw badRequest("追加前需补齐章节");
  if (hasEntry(target, entryKey(text))) return body;
  let index = target.end;
  while (index > 0 && !lines[index - 1]?.trim()) index--;
  lines.splice(index, 0, "- " + text.trim());
  return lines.join("\n");
};

export const PROFILE_PATH = "PROFILE.md";
export const INDEX_PATH = "MEMORY.md";
export const SOUL_PATH = "SOUL.md";

export const memoryPath = (raw: string | null) => {
  const path = raw?.normalize("NFC").trim();
  if (!path || /^(instructions|vault)\//i.test(path) || /\\|%(25|2e|2f|5c)/i.test(path))
    return null;
  if (
    path.split("/").some((part) => !part || part !== part.trim() || part === "." || part === "..")
  )
    return null;
  const core = [PROFILE_PATH, INDEX_PATH, SOUL_PATH].find(
    (name) => name.toLowerCase() === path.toLowerCase(),
  );
  return core === SOUL_PATH ? null : (core ?? path);
};
export const memoryBody = (content = "") =>
  content.replace(/^\s*<!-- shiguang source:.*-->\s*$/gm, "").trimEnd();

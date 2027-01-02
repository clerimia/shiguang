export const safeArtifactFilename = (
  title: string,
  version: number,
  fallback = "artifact",
): string => {
  const clean =
    Array.from(title.replace(/[^\p{L}\p{N}_.-]+/gu, "_"))
      .slice(0, 80)
      .join("") || fallback;
  return `${clean}-v${version}`;
};

export const safeDownloadMime = (mimeType: string, mode: "private" | "public"): string => {
  if (mode === "private") {
    return /^(?:text\/(?:plain|markdown|csv)|application\/(?:json|pdf)|image\/(?:png|jpeg|gif|webp))$/i.test(
      mimeType,
    )
      ? mimeType
      : "application/octet-stream";
  }
  const active =
    /^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|application\/xml|text\/xml)$/i.test(
      mimeType,
    );
  if (active) return "application/octet-stream";
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/.test(normalized)
    ? normalized
    : "application/octet-stream";
};

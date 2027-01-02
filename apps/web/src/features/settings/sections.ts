export type SettingsSection = "account" | "model" | "capabilities" | "general" | "other";

export const SETTINGS_SECTIONS: SettingsSection[] = [
  "account",
  "model",
  "capabilities",
  "general",
  "other",
];

export const settingsKeys = {
  overview: ["settings", "overview"] as const,
  model: ["settings", "model"] as const,
  usage: ["settings", "usage"] as const,
  systemStatus: ["settings", "system-status"] as const,
  capabilities: ["settings", "capabilities"] as const,
  mcp: ["settings", "mcp"] as const,
  skills: ["settings", "skills"] as const,
  machine: ["settings", "machine"] as const,
  soul: ["settings", "soul"] as const,
};

export function resolveSettingsSection(
  raw: string | null | undefined,
): SettingsSection | "briefing" | null {
  switch (raw) {
    case "account":
    case "model":
    case "capabilities":
    case "general":
    case "other":
      return raw;
    case "connectors":
    case "feishu":
    case "mcp":
    case "skills":
    case "machine":
    case "devices":
    case "apps":
    case "channels":
      return "capabilities";
    case "usage":
      return "model";
    case "inspector":
    case "system-status":
    case "shortcuts":
    case "about":
      return "other";
    case "soul":
    case "instructions":
    case "companion":
    case "notifications":
    case "display":
      return "general";
    case "briefing":
      return "briefing";
    default:
      return null;
  }
}

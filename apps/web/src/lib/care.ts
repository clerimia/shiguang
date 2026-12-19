import type { Member } from "@shiguang/shared";
import { createContext, useContext } from "react";

export type SettingsSection = "account" | "model" | "connectors" | "general";

type Viewer = Pick<Member, "role" | "ui_density">;

export const visibleSettingsSections = (me: Viewer): SettingsSection[] =>
  me.role === "admin" ? ["account", "model", "connectors", "general"] : ["account", "general"];

export function resolveSettingsSection(
  raw: string | null,
  me: Viewer,
): SettingsSection | "briefing" | null {
  switch (raw) {
    case "account":
    case "household":
      return "account";
    case "general":
    case "companion":
      return "general";
    case "shortcuts":
      return me.ui_density === "simple" ? null : "general";
    case "inspector":
    case "model":
      return me.role === "admin" ? "model" : null;
    case "connectors":
      return me.role === "admin" ? "connectors" : null;
    case "briefing":
      return "briefing";
    default:
      return null;
  }
}

export const defaultHomeRoute = (
  me: Pick<Member, "ui_density"> | undefined,
  isDesktop: boolean,
): string => (!isDesktop && me?.ui_density === "simple" ? "/chat" : "/");

export const scopedKey = (name: string, viewMemberId: string, ...rest: unknown[]) =>
  [name, viewMemberId, ...rest] as const;

export const settingsKeys = {
  model: ["settings", "model"] as const,
  connectors: ["settings", "connectors"] as const,
  usage: (viewMemberId: string) => scopedKey("settings-usage", viewMemberId),
};

export interface CareContextValue {
  careMemberId: string | null;
  viewMemberId: string;
  viewScope: string;
  isCareView: boolean;
  careMember: Member | null;
  setCareMember: (memberId: string | null) => void;
}

export const CareContext = createContext<CareContextValue>({
  careMemberId: null,
  viewMemberId: "self",
  viewScope: "self",
  isCareView: false,
  careMember: null,
  setCareMember: () => undefined,
});

export const useCare = (): CareContextValue => useContext(CareContext);

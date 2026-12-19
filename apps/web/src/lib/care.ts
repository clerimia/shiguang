import type { Member } from "@shiguang/shared";
import { createContext, useContext } from "react";

export type SettingsSection =
  "account" | "household" | "companion" | "briefing" | "model" | "inspector" | "shortcuts";

const ADMIN_SECTIONS: SettingsSection[] = [
  "account",
  "household",
  "companion",
  "briefing",
  "model",
  "inspector",
  "shortcuts",
];

const SIMPLE_MEMBER_SECTIONS: SettingsSection[] = ["account", "companion", "briefing"];

const STANDARD_MEMBER_SECTIONS: SettingsSection[] = [
  "account",
  "companion",
  "briefing",
  "shortcuts",
];

export const visibleSettingsSections = (
  me: Pick<Member, "role" | "ui_density">,
): SettingsSection[] => {
  if (me.role === "admin") return ADMIN_SECTIONS;
  return me.ui_density === "simple" ? SIMPLE_MEMBER_SECTIONS : STANDARD_MEMBER_SECTIONS;
};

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

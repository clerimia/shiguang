import { lazy } from "react";
export { MachineInstallationDialog } from "./MachineInstallationDialog";
export const SettingsPage = lazy(async () => ({
  default: (await import("./SettingsPage")).SettingsPage,
}));
export { settingsApi, type GeneralSettingsUpdate } from "./api";
export { type MachineTicket, useMachineTicketLauncher } from "./machine-onboarding-session";

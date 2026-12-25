import { createContext, useContext } from "react";

export const DESKTOP_MEDIA_QUERY = "(min-width: 960px)";

export interface ShellActions {
  openSettings: () => void;
  openProfile: () => void;
  openRightPanel: () => void;
  panelCollapsed: boolean;
  setPanelCollapsed: (collapsed: boolean) => void;
  isDesktop: boolean;
}

export const ShellActionsContext = createContext<ShellActions | null>(null);

export const useShellActions = (): ShellActions | null => useContext(ShellActionsContext);

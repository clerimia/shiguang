import { settingsApi } from "@/features/settings/api";
import { useQuery } from "@tanstack/react-query";

import { useLocation, useSearchParams } from "react-router-dom";

import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";

import { MachinesCard } from "./MachinesCard";

import { settingsKeys } from "./sections";
import { Card, LoadingRows, Retry } from "./SettingsUi";
import { FeishuCard } from "./connectors/FeishuCard";
import { McpCard } from "./connectors/McpCard";
import { SkillsCard } from "./connectors/SkillsCard";
import { SearchCard } from "./connectors/SearchCard";
type CapabilityTab = "devices" | "apps" | "skills" | "channels";

const CAPABILITY_TABS: Array<{ value: CapabilityTab; label: string }> = [
  { value: "devices", label: "设备" },
  { value: "apps", label: "应用与工具" },
  { value: "skills", label: "技能" },
  { value: "channels", label: "聊天工具" },
];

const resolveCapabilityTab = (raw: string | null | undefined): CapabilityTab | null => {
  switch (raw) {
    case "devices":
    case "machine":
      return "devices";
    case "apps":
    case "mcp":
    case "search":
      return "apps";
    case "skills":
      return "skills";
    case "channels":
    case "feishu":
    case "connectors":
      return "channels";
    default:
      return null;
  }
};

export function ConnectorSettings() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const anchor = (location.state as { anchor?: string | null } | null)?.anchor;
  const activeTab: CapabilityTab =
    resolveCapabilityTab(params.get("tab")) ?? resolveCapabilityTab(anchor) ?? "devices";
  const query = useQuery({
    queryKey: settingsKeys.overview,
    queryFn: settingsApi.settingsOverview,
  });
  const capabilities = query.data?.capabilities;

  const setTab = (next: CapabilityTab) => {
    const updated = new URLSearchParams(params);
    updated.set("tab", next);
    setParams(updated, { replace: true });
  };

  const machines = capabilities
    ? (capabilities.machines ?? (capabilities.machine ? [capabilities.machine] : []))
    : [];

  return (
    <div className="space-y-4">
      <SegmentedControl<CapabilityTab>
        aria-label="能力分组"
        value={activeTab}
        onValueChange={(next) => {
          if (next) setTab(next);
        }}
        className="w-full"
      >
        {CAPABILITY_TABS.map((item) => (
          <SegmentedControlItem key={item.value} value={item.value}>
            {item.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>

      {!capabilities ? (
        <Card>
          {query.isPending ? <LoadingRows /> : <Retry onRetry={() => void query.refetch()} />}
        </Card>
      ) : (
        <div className="space-y-4">
          {activeTab === "devices" && <MachinesCard nodes={machines} />}

          {activeTab === "apps" && (
            <>
              <McpCard servers={capabilities.mcp_servers} />
              <SearchCard config={capabilities.search} />
            </>
          )}

          {activeTab === "skills" && <SkillsCard skills={capabilities.skills} />}

          {activeTab === "channels" && <FeishuCard config={capabilities.feishu} />}
        </div>
      )}
    </div>
  );
}

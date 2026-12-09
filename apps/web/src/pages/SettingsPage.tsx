import type { CostTier, ModelTier } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Cpu,
  Keyboard,
  LogOut,
  Plus,
  Sparkles,
  Sun,
  Telescope,
  User,
  X,
} from "lucide-react";
import { useShortcutHint } from "@ui-sdk/react/shortcuts";
import { useEffect, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { Spinner } from "../components/ui";
import { api } from "../lib/api";
import { useBootstrap } from "../lib/auth";
import { useShellActions } from "../lib/shell-actions";
import { InspectorPage } from "./InspectorPage";

type SettingsSection =
  | "account"
  | "companion"
  | "briefing"
  | "model"
  | "inspector"
  | "shortcuts";

const SECTION_TITLE: Record<SettingsSection, string> = {
  account: "账号与安全",
  companion: "助手资料",
  briefing: "每日简报",
  model: "模型与预算",
  inspector: "透明视界",
  shortcuts: "快捷键",
};

const MODEL_TIERS: Array<{ value: ModelTier; label: string }> = [
  { value: "fast", label: "快" },
  { value: "balanced", label: "均衡" },
  { value: "deep", label: "深" },
];

const COST_TIERS: Array<{ value: CostTier; label: string }> = [
  { value: "economy", label: "省" },
  { value: "standard", label: "标准" },
  { value: "premium", label: "足" },
];

const parseSection = (raw: string | null): SettingsSection | null => {
  switch (raw) {
    case "account":
    case "companion":
    case "briefing":
    case "model":
    case "inspector":
    case "shortcuts":
      return raw;
    default:
      return null;
  }
};

const tierLabel = <T extends string>(
  value: T | null | undefined,
  options: Array<{ value: T; label: string }>,
): string => options.find((o) => o.value === value)?.label ?? "默认";

const ShortcutsList = () => {
  const sendHint = useShortcutHint("mod+enter");
  const saveHint = useShortcutHint("mod+s");
  const items = [
    { label: "发送消息 / 提交编辑", keys: sendHint.text, aria: sendHint.ariaKeyshortcuts },
    { label: "保存记忆或日记", keys: saveHint.text, aria: saveHint.ariaKeyshortcuts },
    { label: "回廊范围多选", keys: "Shift + 点击" },
    { label: "退出编辑 / 关闭搜索", keys: "Esc" },
  ];

  return (
    <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
      {items.map((item) => (
        <div key={item.label} className="flex items-center justify-between gap-4 px-4 py-3.5">
          <span className="text-[14px] text-heading">{item.label}</span>
          <kbd
            aria-keyshortcuts={item.aria}
            className="rounded-lg bg-muted px-2 py-1 font-mono text-xs text-muted-foreground"
          >
            {item.keys}
          </kbd>
        </div>
      ))}
    </section>
  );
};

const SettingsRowButton = ({
  icon,
  label,
  value,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value?: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    onClick={onClick}
    className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/60"
  >
    <span className="flex min-w-0 items-center gap-3">
      <span className="shrink-0 text-foreground/75">{icon}</span>
      <span className="truncate text-[14px] text-heading">{label}</span>
    </span>
    <span className="flex shrink-0 items-center gap-2 text-[13px] text-muted-foreground">
      {value && <span className="max-w-40 truncate">{value}</span>}
      <ChevronRight size={15} className="text-muted-foreground/60" />
    </span>
  </button>
);

const readFromState = (state: unknown): string | null => {
  if (!state || typeof state !== "object" || !("from" in state)) return null;
  const from = (state as { from?: unknown }).from;
  return typeof from === "string" && from.startsWith("/") && !from.startsWith("/settings")
    ? from
    : null;
};

export const SettingsPage = () => {
  const [params, setParams] = useSearchParams();
  const section = parseSection(params.get("section"));
  const location = useLocation();
  const navigate = useNavigate();
  const shell = useShellActions();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const bootstrap = useBootstrap();
  const companion = bootstrap.data?.companion;
  const companionName = companion?.name.trim() || "拾光";

  const profileQuery = useQuery({
    queryKey: ["profile"],
    queryFn: api.profileSettings,
  });
  const briefingsQuery = useQuery({
    queryKey: ["briefings"],
    queryFn: api.briefings,
  });
  const inspectorSummary = useQuery({
    queryKey: ["inspector"],
    queryFn: () => api.inspector(20),
  });

  const [nameDraft, setNameDraft] = useState(companion?.name ?? "");
  const [quietDraft, setQuietDraft] = useState(companion?.quiet_mode ?? true);
  const [focusAreasDraft, setFocusAreasDraft] = useState<string[]>(companion?.focus_areas ?? []);
  const [focusInput, setFocusInput] = useState("");

  const [briefingTimeDraft, setBriefingTimeDraft] = useState(
    companion?.briefing_time ?? "07:30",
  );
  const [prefDraft, setPrefDraft] = useState("");

  const [modelTier, setModelTier] = useState<ModelTier | null>(null);
  const [costTier, setCostTier] = useState<CostTier | null>(null);

  useEffect(() => {
    if (!companion) return;
    setNameDraft(companion.name);
    setQuietDraft(companion.quiet_mode);
    setFocusAreasDraft(companion.focus_areas);
    setBriefingTimeDraft(companion.briefing_time);
  }, [companion]);

  useEffect(() => {
    if (briefingsQuery.data) {
      setPrefDraft(briefingsQuery.data.preference);
    }
  }, [briefingsQuery.data]);

  useEffect(() => {
    if (profileQuery.data) {
      setModelTier(profileQuery.data.model_tier);
      setCostTier(profileQuery.data.cost_tier);
    }
  }, [profileQuery.data]);

  const saveCompanion = useMutation({
    mutationFn: () =>
      api.updateCompanion({
        name: nameDraft.trim(),
        quiet_mode: quietDraft,
        focus_areas: focusAreasDraft,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const saveBriefing = useMutation({
    mutationFn: async () => {
      await api.updateCompanion({ briefing_time: briefingTimeDraft });
      await api.updateBriefingPreference(prefDraft.trim());
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["bootstrap"] }),
        queryClient.invalidateQueries({ queryKey: ["briefings"] }),
      ]);
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const saveProfile = useMutation({
    mutationFn: () =>
      api.updateProfileSettings({
        model_tier: modelTier,
        cost_tier: costTier,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["profile"] });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      queryClient.clear();
      navigate("/login", { replace: true });
    },
    onError: () => toast("退出失败，请重试", "error"),
  });

  const openSection = (next: SettingsSection) =>
    setParams({ section: next }, { replace: true, state: location.state });

  const goBack = () => {
    if (section) {
      setParams({}, { replace: true, state: location.state });
      return;
    }
    const target = readFromState(location.state) ?? (shell?.isDesktop ? "/" : "/chat");
    navigate(target);
  };

  const addFocusArea = () => {
    const trimmed = focusInput.trim();
    if (!trimmed) return;
    if (focusAreasDraft.length >= 8) {
      toast("最多添加 8 个关注领域", "error");
      return;
    }
    if (!focusAreasDraft.includes(trimmed)) {
      setFocusAreasDraft((prev) => [...prev, trimmed]);
    }
    setFocusInput("");
  };

  const modelSummary = `${tierLabel(profileQuery.data?.model_tier, MODEL_TIERS)} · ${tierLabel(
    profileQuery.data?.cost_tier,
    COST_TIERS,
  )}`;

  const inspectorBadge = inspectorSummary.data
    ? inspectorSummary.data.stats.pending_approvals > 0
      ? `${inspectorSummary.data.stats.pending_approvals} 待确认`
      : inspectorSummary.data.stats.active_tasks > 0
        ? `${inspectorSummary.data.stats.active_tasks} 运行中`
        : "正常"
    : undefined;

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-modal-surface px-3 py-3 pb-10 sm:px-4">
      <div className="single-col">
        <header className="mb-5 flex items-center justify-between gap-3">
          <button
            type="button"
            aria-label="返回"
            onClick={goBack}
            className="flex size-9 items-center justify-center rounded-full border border-glass-border bg-white text-foreground shadow-soft transition-colors hover:bg-white/80"
          >
            <ChevronLeft size={17} />
          </button>
          <h1 className="text-[17px] leading-6 font-medium text-heading">
            {section ? SECTION_TITLE[section] : "设置"}
          </h1>
          <span className="size-9 shrink-0" aria-hidden="true" />
        </header>

        {!section && (
          <div className="space-y-5">
            <section className="overflow-hidden rounded-[20px] bg-white shadow-soft">
              <SettingsRowButton
                icon={<User size={17} />}
                label="账号与安全"
                onClick={() => openSection("account")}
              />
            </section>

            <section>
              <h2 className="mb-2 pl-2 text-[12px] font-medium text-muted-foreground">助手</h2>
              <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
                <SettingsRowButton
                  icon={<Sparkles size={17} />}
                  label="助手资料"
                  value={companionName}
                  onClick={() => openSection("companion")}
                />
                <SettingsRowButton
                  icon={<Sun size={17} />}
                  label="每日简报"
                  value={companion?.briefing_time ?? "07:30"}
                  onClick={() => openSection("briefing")}
                />
                <SettingsRowButton
                  icon={<Cpu size={17} />}
                  label="模型与预算"
                  value={modelSummary}
                  onClick={() => openSection("model")}
                />
              </div>
            </section>

            <section>
              <h2 className="mb-2 pl-2 text-[12px] font-medium text-muted-foreground">系统</h2>
              <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
                <SettingsRowButton
                  icon={<Telescope size={17} />}
                  label="透明视界"
                  value={inspectorBadge}
                  onClick={() => openSection("inspector")}
                />
                <SettingsRowButton
                  icon={<Keyboard size={17} />}
                  label="快捷键"
                  onClick={() => openSection("shortcuts")}
                />
              </div>
            </section>
          </div>
        )}

        {section === "account" && (
          <div className="space-y-4">
            <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <span className="text-[14px] text-heading">运行模式</span>
                <span className="text-[13px] text-muted-foreground">单人常驻</span>
              </div>
              <button
                type="button"
                onClick={() => openSection("companion")}
                className="flex w-full items-center justify-between gap-4 px-4 py-3.5 text-left transition-colors hover:bg-muted/60"
              >
                <span className="text-[14px] text-heading">助手名称</span>
                <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                  <span>{companionName}</span>
                  <ChevronRight size={15} className="text-muted-foreground/60" />
                </span>
              </button>
            </section>

            <button
              type="button"
              disabled={logout.isPending}
              onClick={() => logout.mutate()}
              className="flex w-full items-center justify-center gap-2 rounded-[20px] bg-white py-3.5 text-[14px] font-medium text-destructive shadow-soft transition-colors hover:bg-white/80 disabled:opacity-45"
            >
              <LogOut size={15} />
              <span>{logout.isPending ? "正在退出…" : "退出登录"}</span>
            </button>
          </div>
        )}

        {section === "companion" && (
          <div className="space-y-4">
            <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
              <label className="flex items-center justify-between gap-4 px-4 py-3.5">
                <span className="shrink-0 text-[14px] text-heading">名字</span>
                <Input
                  value={nameDraft}
                  maxLength={40}
                  placeholder="拾光"
                  className="h-8 max-w-48 border-0 bg-transparent px-0 text-right shadow-none focus-visible:bg-transparent focus-visible:ring-0"
                  onChange={(event) => setNameDraft(event.target.value)}
                />
              </label>

              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <label htmlFor="settings-quiet-mode" className="text-[14px] text-heading">
                  默认保持安静
                </label>
                <Switch
                  id="settings-quiet-mode"
                  checked={quietDraft}
                  onCheckedChange={setQuietDraft}
                />
              </div>

              <div className="px-4 py-3.5">
                <div className="mb-2.5 text-[14px] text-heading">关注领域</div>
                {focusAreasDraft.length > 0 && (
                  <div className="mb-2.5 flex flex-wrap gap-1.5">
                    {focusAreasDraft.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-1 text-xs text-heading"
                      >
                        <span>{tag}</span>
                        <button
                          type="button"
                          aria-label={`移除${tag}`}
                          onClick={() =>
                            setFocusAreasDraft((prev) => prev.filter((item) => item !== tag))
                          }
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <Input
                    value={focusInput}
                    maxLength={40}
                    placeholder="添加关注领域"
                    className="h-8 flex-1"
                    onChange={(event) => setFocusInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addFocusArea();
                      }
                    }}
                  />
                  <Button type="button" variant="secondary" size="sm" onClick={addFocusArea}>
                    <Plus size={14} />
                  </Button>
                </div>
              </div>
            </section>

            <div className="flex justify-end">
              <Button
                variant="brand"
                className="rounded-full px-5"
                disabled={!nameDraft.trim() || saveCompanion.isPending}
                onClick={() => saveCompanion.mutate()}
              >
                {saveCompanion.isPending ? <Spinner /> : null} 保存
              </Button>
            </div>
          </div>
        )}

        {section === "briefing" && (
          <div className="space-y-4">
            <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
              <label className="flex items-center justify-between gap-4 px-4 py-3.5">
                <span className="shrink-0 text-[14px] text-heading">推送时间</span>
                <Input
                  type="time"
                  value={briefingTimeDraft}
                  className="h-8 w-auto border-0 bg-transparent px-0 text-right shadow-none focus-visible:bg-transparent focus-visible:ring-0"
                  onChange={(event) => setBriefingTimeDraft(event.target.value)}
                />
              </label>

              <div className="px-4 py-3.5">
                <div className="mb-2 text-[14px] text-heading">内容偏好</div>
                <Textarea
                  rows={4}
                  value={prefDraft}
                  placeholder="例如：只保留最重要的两三件事，不要堆长清单。"
                  className="min-h-28 resize-y bg-muted"
                  onChange={(event) => setPrefDraft(event.target.value)}
                />
              </div>
            </section>

            <div className="flex justify-end">
              <Button
                variant="brand"
                className="rounded-full px-5"
                disabled={saveBriefing.isPending}
                onClick={() => saveBriefing.mutate()}
              >
                {saveBriefing.isPending ? <Spinner /> : null} 保存
              </Button>
            </div>
          </div>
        )}

        {section === "model" && (
          <div className="space-y-4">
            <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <span className="shrink-0 text-[14px] text-heading">模型档</span>
                <RadioChipGroup
                  aria-label="模型档"
                  defaultLabel="默认"
                  value={modelTier}
                  options={MODEL_TIERS}
                  onChange={setModelTier}
                />
              </div>
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <span className="shrink-0 text-[14px] text-heading">成本档</span>
                <RadioChipGroup
                  aria-label="成本档"
                  defaultLabel="默认"
                  value={costTier}
                  options={COST_TIERS}
                  onChange={setCostTier}
                />
              </div>
            </section>

            <div className="flex justify-end">
              <Button
                variant="brand"
                className="rounded-full px-5"
                disabled={saveProfile.isPending}
                onClick={() => saveProfile.mutate()}
              >
                {saveProfile.isPending ? <Spinner /> : null} 保存
              </Button>
            </div>
          </div>
        )}

        {section === "inspector" && <InspectorPage embedded />}

        {section === "shortcuts" && <ShortcutsList />}
      </div>
    </div>
  );
};

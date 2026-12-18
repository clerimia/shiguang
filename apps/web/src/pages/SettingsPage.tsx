import type {
  CostTier,
  InviteMemberRequest,
  Member,
  MemberPreferences,
  ModelTier,
  UpdateMemberRequest,
} from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useShortcutHint } from "@ui-sdk/react/shortcuts";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Cpu,
  Keyboard,
  LogOut,
  Plus,
  Sparkles,
  Sun,
  Telescope,
  User,
  Users,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "../components/toast";
import { ConfirmDialog, Field, Modal, Spinner } from "../components/ui";
import { api, setCareMemberId } from "../lib/api";
import { useBootstrap, useSelfBootstrap } from "../lib/auth";
import {
  defaultHomeRoute,
  scopedKey,
  useCare,
  visibleSettingsSections,
  type SettingsSection,
} from "../lib/care";
import { clearPendingHandoff } from "../lib/handoff";
import { useShellActions } from "../lib/shell-actions";
import { cn } from "../lib/utils";
import { InspectorPage } from "./InspectorPage";

const SECTION_TITLE: Record<SettingsSection, string> = {
  account: "账号与安全",
  household: "家庭成员",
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

const DENSITY_OPTIONS: Array<{ value: "simple" | "standard"; label: string }> = [
  { value: "simple", label: "简洁" },
  { value: "standard", label: "标准" },
];

const FONT_SCALE_OPTIONS: Array<{ value: "normal" | "large"; label: string }> = [
  { value: "normal", label: "标准" },
  { value: "large", label: "偏大" },
];

const MEMBER_STATUS_META: Record<Member["status"], { label: string; dot: string; text: string }> = {
  active: { label: "已启用", dot: "bg-success", text: "text-success" },
  invited: { label: "待登录", dot: "bg-warning", text: "text-warning" },
  disabled: { label: "已停用", dot: "bg-muted-foreground/45", text: "text-muted-foreground" },
};

const DELEGATED_SECTIONS = new Set<SettingsSection>([
  "companion",
  "briefing",
  "model",
  "inspector",
]);

const parseSection = (raw: string | null): SettingsSection | null => {
  switch (raw) {
    case "account":
    case "household":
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

const parseTokenLimitInput = (raw: string): number | null | "invalid" => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0) return "invalid";
  return num;
};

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
  const rawSection = parseSection(params.get("section"));
  const location = useLocation();
  const navigate = useNavigate();
  const shell = useShellActions();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const selfBootstrap = useSelfBootstrap();
  const viewBootstrap = useBootstrap();
  const { viewMemberId, viewScope, isCareView, careMember, setCareMember } = useCare();

  const me = selfBootstrap.data?.me;
  const isAdmin = me?.role === "admin";
  const allowedSections = useMemo(() => (me ? visibleSettingsSections(me) : []), [me]);
  const section = rawSection && me && allowedSections.includes(rawSection) ? rawSection : null;

  useEffect(() => {
    if (me && rawSection && !allowedSections.includes(rawSection)) {
      setParams({}, { replace: true, state: location.state });
    }
  }, [me, rawSection, allowedSections, setParams, location.state]);

  const companion = viewBootstrap.data?.companion;
  const companionName = companion?.name.trim() || "拾光";

  const profileQuery = useQuery({
    queryKey: scopedKey("profile", viewMemberId),
    queryFn: api.profileSettings,
    enabled: Boolean(isAdmin),
  });
  const briefingsQuery = useQuery({
    queryKey: scopedKey("briefings", viewMemberId),
    queryFn: api.briefings,
  });
  const inspectorSummary = useQuery({
    queryKey: scopedKey("inspector", viewMemberId),
    queryFn: () => api.inspector(20),
    enabled: Boolean(isAdmin),
  });
  const membersQuery = useQuery({
    queryKey: ["household", "members"],
    queryFn: api.listMembers,
    enabled: Boolean(isAdmin),
  });

  const [nameDraft, setNameDraft] = useState(companion?.name ?? "");
  const [quietDraft, setQuietDraft] = useState(companion?.quiet_mode ?? true);
  const [focusAreasDraft, setFocusAreasDraft] = useState<string[]>(companion?.focus_areas ?? []);
  const [focusInput, setFocusInput] = useState("");

  const [briefingTimeDraft, setBriefingTimeDraft] = useState(companion?.briefing_time ?? "07:30");
  const [prefDraft, setPrefDraft] = useState("");

  const [modelTier, setModelTier] = useState<ModelTier | null>(null);
  const [costTier, setCostTier] = useState<CostTier | null>(null);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteDensity, setInviteDensity] = useState<"simple" | "standard">("simple");
  const [inviteFontScale, setInviteFontScale] = useState<"normal" | "large">("large");
  const [inviteLimit, setInviteLimit] = useState("");
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);

  const [editTarget, setEditTarget] = useState<Member | null>(null);
  const [editName, setEditName] = useState("");
  const [editDensity, setEditDensity] = useState<"simple" | "standard">("simple");
  const [editFontScale, setEditFontScale] = useState<"normal" | "large">("large");
  const [editLimit, setEditLimit] = useState("");
  const [editEnabled, setEditEnabled] = useState(true);

  const [revokeTarget, setRevokeTarget] = useState<Member | null>(null);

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
      await queryClient.invalidateQueries({ queryKey: ["bootstrap", viewScope] });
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
        queryClient.invalidateQueries({ queryKey: ["bootstrap", viewScope] }),
        queryClient.invalidateQueries({ queryKey: scopedKey("briefings", viewMemberId) }),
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
      await queryClient.invalidateQueries({ queryKey: scopedKey("profile", viewMemberId) });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const updatePrefs = useMutation({
    mutationFn: (input: MemberPreferences) => api.updateMyPreferences(input),
    onSuccess: async (updatedMember) => {
      queryClient.setQueryData(["bootstrap", "self"], (current: typeof selfBootstrap.data) =>
        current ? { ...current, me: updatedMember } : current,
      );
      await queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const inviteMember = useMutation({
    mutationFn: (payload: InviteMemberRequest) => api.inviteMember(payload),
    onSuccess: async (res) => {
      setCreatedInviteUrl(`${window.location.origin}${res.invite_url}`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["household", "members"] }),
        queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] }),
      ]);
      toast("邀请已生成", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "邀请失败", "error"),
  });

  const updateMember = useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpdateMemberRequest }) =>
      api.updateMember(id, input),
    onSuccess: async () => {
      setEditTarget(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["household", "members"] }),
        queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] }),
      ]);
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "更新失败", "error"),
  });

  const revokeMember = useMutation({
    mutationFn: (id: string) => api.revokeMember(id),
    onSuccess: () => {
      setRevokeTarget(null);
      toast("已强制下线", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "操作失败", "error"),
  });

  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      setCareMember(null);
      setCareMemberId(null);
      clearPendingHandoff();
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
    const target = readFromState(location.state) ?? defaultHomeRoute(me, Boolean(shell?.isDesktop));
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

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制邀请链接", "success");
    } catch {
      toast("请手动复制邀请链接", "error");
    }
  };

  const openInviteModal = () => {
    setInviteEmail("");
    setInviteName("");
    setInviteDensity("simple");
    setInviteFontScale("large");
    setInviteLimit("");
    setCreatedInviteUrl(null);
    setInviteOpen(true);
  };

  const submitInvite = () => {
    const email = inviteEmail.trim().toLowerCase();
    if (!email) return;
    const parsedLimit = parseTokenLimitInput(inviteLimit);
    if (parsedLimit === "invalid") {
      toast("每日配额需为非负整数", "error");
      return;
    }
    inviteMember.mutate({
      email,
      ...(inviteName.trim() ? { display_name: inviteName.trim() } : {}),
      ui_density: inviteDensity,
      font_scale: inviteFontScale,
      ...(parsedLimit !== null ? { daily_token_limit: parsedLimit } : {}),
    });
  };

  const openEditMember = (member: Member) => {
    setEditTarget(member);
    setEditName(member.display_name);
    setEditDensity(member.ui_density);
    setEditFontScale(member.font_scale);
    setEditLimit(member.daily_token_limit !== null ? String(member.daily_token_limit) : "");
    setEditEnabled(member.status !== "disabled");
  };

  const submitEditMember = () => {
    if (!editTarget || !editName.trim()) return;
    const parsedLimit = parseTokenLimitInput(editLimit);
    if (parsedLimit === "invalid") {
      toast("每日配额需为非负整数", "error");
      return;
    }
    const statusUpdate: UpdateMemberRequest["status"] =
      editTarget.role === "admin"
        ? undefined
        : editTarget.status === "disabled"
          ? editEnabled
            ? "active"
            : "disabled"
          : editEnabled
            ? undefined
            : "disabled";
    updateMember.mutate({
      id: editTarget.id,
      input: {
        display_name: editName.trim(),
        ui_density: editDensity,
        font_scale: editFontScale,
        daily_token_limit: parsedLimit,
        ...(statusUpdate ? { status: statusUpdate } : {}),
      },
    });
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

  const members = membersQuery.data?.members ?? selfBootstrap.data?.members ?? [];
  const showSystemGroup =
    allowedSections.includes("inspector") || allowedSections.includes("shortcuts");

  const headerTitle = section
    ? isCareView && careMember && DELEGATED_SECTIONS.has(section)
      ? `${SECTION_TITLE[section]} · ${careMember.display_name}`
      : SECTION_TITLE[section]
    : "设置";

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
          <h1 className="truncate text-[17px] leading-6 font-medium text-heading">{headerTitle}</h1>
          <span className="size-9 shrink-0" aria-hidden="true" />
        </header>

        {!section && (
          <div className="space-y-5">
            <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
              <SettingsRowButton
                icon={<User size={17} />}
                label="账号与安全"
                onClick={() => openSection("account")}
              />
              {allowedSections.includes("household") && (
                <SettingsRowButton
                  icon={<Users size={17} />}
                  label="家庭成员"
                  value={members.length > 0 ? `${members.length} 人` : undefined}
                  onClick={() => openSection("household")}
                />
              )}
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
                {allowedSections.includes("model") && (
                  <SettingsRowButton
                    icon={<Cpu size={17} />}
                    label="模型与预算"
                    value={modelSummary}
                    onClick={() => openSection("model")}
                  />
                )}
              </div>
            </section>

            {showSystemGroup && (
              <section>
                <h2 className="mb-2 pl-2 text-[12px] font-medium text-muted-foreground">系统</h2>
                <div className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
                  {allowedSections.includes("inspector") && (
                    <SettingsRowButton
                      icon={<Telescope size={17} />}
                      label="透明视界"
                      value={inspectorBadge}
                      onClick={() => openSection("inspector")}
                    />
                  )}
                  {allowedSections.includes("shortcuts") && (
                    <SettingsRowButton
                      icon={<Keyboard size={17} />}
                      label="快捷键"
                      onClick={() => openSection("shortcuts")}
                    />
                  )}
                </div>
              </section>
            )}
          </div>
        )}

        {section === "account" && (
          <div className="space-y-4">
            <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
              {me?.email && (
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <span className="shrink-0 text-[14px] text-heading">账号</span>
                  <span className="min-w-0 truncate text-[13px] text-muted-foreground">
                    {me.email}
                  </span>
                </div>
              )}

              {isAdmin && (
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <span className="text-[14px] text-heading">运行模式</span>
                  <span className="text-[13px] text-muted-foreground">
                    {selfBootstrap.data?.deployment_mode === "solo" ? "单人常驻" : "家庭实例"}
                  </span>
                </div>
              )}

              {!isAdmin && me && (
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <label htmlFor="settings-care-visible" className="text-[14px] text-heading">
                    家庭协管 · {selfBootstrap.data?.care_admin_name || "管理员"}
                  </label>
                  <Switch
                    id="settings-care-visible"
                    checked={me.care_visible}
                    disabled={updatePrefs.isPending}
                    onCheckedChange={(checked) => updatePrefs.mutate({ care_visible: checked })}
                  />
                </div>
              )}

              {me && (
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <span className="shrink-0 text-[14px] text-heading">字号</span>
                  <RadioChipGroup
                    aria-label="字号"
                    value={me.font_scale}
                    options={FONT_SCALE_OPTIONS}
                    onChange={(next) => {
                      if (next && next !== me.font_scale) {
                        updatePrefs.mutate({ font_scale: next });
                      }
                    }}
                  />
                </div>
              )}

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

        {section === "household" && isAdmin && (
          <div className="space-y-4">
            {membersQuery.isPending && members.length === 0 ? (
              <div className="flex justify-center py-14">
                <Spinner className="text-muted-foreground/50" />
              </div>
            ) : (
              <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
                {members.map((member) => {
                  const statusMeta = MEMBER_STATUS_META[member.status];
                  const inviteLink = `${window.location.origin}/login?email=${encodeURIComponent(
                    member.email,
                  )}`;
                  return (
                    <div key={member.id} className="px-4 py-3.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-baseline gap-2">
                          <span className="truncate text-[14px] font-medium text-heading">
                            {member.display_name}
                          </span>
                          {member.role === "admin" && member.display_name !== "管理员" && (
                            <span className="shrink-0 text-[12px] text-muted-foreground">
                              管理员
                            </span>
                          )}
                        </div>
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium",
                            statusMeta.text,
                          )}
                        >
                          <span className={cn("size-1.5 rounded-full", statusMeta.dot)} />
                          {statusMeta.label}
                        </span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-muted-foreground">
                        <span className="max-w-full truncate">{member.email}</span>
                        <span>· {member.ui_density === "simple" ? "简洁" : "标准"}</span>
                        <span>· 字号{member.font_scale === "large" ? "偏大" : "标准"}</span>
                        <span>
                          ·{" "}
                          {member.daily_token_limit !== null
                            ? `日配额 ${member.daily_token_limit}`
                            : "不限额"}
                        </span>
                        {member.role !== "admin" && (
                          <span>· {member.care_visible ? "协管已开" : "协管已关"}</span>
                        )}
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        {member.status === "invited" && (
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => void copyText(inviteLink)}
                          >
                            <Copy size={12} /> 复制邀请链接
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => openEditMember(member)}
                        >
                          编辑
                        </Button>
                        {member.id !== me?.id && (
                          <Button
                            variant="ghost"
                            size="xs"
                            className="text-destructive"
                            onClick={() => setRevokeTarget(member)}
                          >
                            强制下线
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </section>
            )}

            <div className="flex justify-center pt-1">
              <Button variant="brand" className="rounded-full px-5" onClick={openInviteModal}>
                <Plus size={15} /> 邀请家人
              </Button>
            </div>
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

        {section === "model" && isAdmin && (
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

        {section === "inspector" && isAdmin && <InspectorPage embedded />}

        {section === "shortcuts" && <ShortcutsList />}
      </div>

      <Modal
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        title="邀请家人"
        footer={
          createdInviteUrl ? (
            <>
              <Button variant="ghost" onClick={() => setInviteOpen(false)}>
                完成
              </Button>
              <Button variant="brand" onClick={() => void copyText(createdInviteUrl)}>
                <Copy size={14} /> 复制邀请链接
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => setInviteOpen(false)}>
                取消
              </Button>
              <Button
                variant="brand"
                disabled={!inviteEmail.trim() || inviteMember.isPending}
                onClick={submitInvite}
              >
                {inviteMember.isPending ? <Spinner /> : null} 生成邀请
              </Button>
            </>
          )
        }
      >
        {createdInviteUrl ? (
          <Field label="邀请链接">
            <Input
              readOnly
              value={createdInviteUrl}
              onFocus={(event) => event.currentTarget.select()}
            />
          </Field>
        ) : (
          <div>
            <Field label="邮箱">
              <Input
                type="email"
                autoFocus
                value={inviteEmail}
                placeholder="family@example.com"
                onChange={(event) => setInviteEmail(event.target.value)}
              />
            </Field>
            <Field label="昵称">
              <Input
                value={inviteName}
                maxLength={40}
                placeholder="妈妈"
                onChange={(event) => setInviteName(event.target.value)}
              />
            </Field>
            <div className="mb-4">
              <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
                界面模式
              </span>
              <RadioChipGroup
                aria-label="界面模式"
                value={inviteDensity}
                options={DENSITY_OPTIONS}
                onChange={(next) => {
                  if (next) setInviteDensity(next);
                }}
              />
            </div>
            <div className="mb-4">
              <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
                字号
              </span>
              <RadioChipGroup
                aria-label="字号"
                value={inviteFontScale}
                options={FONT_SCALE_OPTIONS}
                onChange={(next) => {
                  if (next) setInviteFontScale(next);
                }}
              />
            </div>
            <Field label="每日 Token 配额">
              <Input
                type="number"
                min={0}
                inputMode="numeric"
                value={inviteLimit}
                placeholder="不限"
                onChange={(event) => setInviteLimit(event.target.value)}
              />
            </Field>
          </div>
        )}
      </Modal>

      <Modal
        open={editTarget !== null}
        onClose={() => setEditTarget(null)}
        title="编辑成员"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditTarget(null)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!editName.trim() || updateMember.isPending}
              onClick={submitEditMember}
            >
              {updateMember.isPending ? <Spinner /> : null} 保存
            </Button>
          </>
        }
      >
        <div>
          <Field label="昵称">
            <Input
              value={editName}
              maxLength={40}
              onChange={(event) => setEditName(event.target.value)}
            />
          </Field>
          <div className="mb-4">
            <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
              界面模式
            </span>
            <RadioChipGroup
              aria-label="界面模式"
              value={editDensity}
              options={DENSITY_OPTIONS}
              onChange={(next) => {
                if (next) setEditDensity(next);
              }}
            />
          </div>
          <div className="mb-4">
            <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
              字号
            </span>
            <RadioChipGroup
              aria-label="字号"
              value={editFontScale}
              options={FONT_SCALE_OPTIONS}
              onChange={(next) => {
                if (next) setEditFontScale(next);
              }}
            />
          </div>
          <Field label="每日 Token 配额">
            <Input
              type="number"
              min={0}
              inputMode="numeric"
              value={editLimit}
              placeholder="不限"
              onChange={(event) => setEditLimit(event.target.value)}
            />
          </Field>
          {editTarget && editTarget.role !== "admin" && (
            <div className="flex items-center justify-between gap-4 pt-1">
              <label htmlFor="edit-member-enabled" className="text-[14px] text-heading">
                启用账号
              </label>
              <Switch
                id="edit-member-enabled"
                checked={editEnabled}
                onCheckedChange={setEditEnabled}
              />
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={revokeTarget !== null}
        onClose={() => setRevokeTarget(null)}
        title={`强制 ${revokeTarget?.display_name ?? ""} 下线？`}
        description="该成员所有设备的登录状态会立即失效。"
        confirmLabel="强制下线"
        pending={revokeMember.isPending}
        onConfirm={() => {
          if (revokeTarget) revokeMember.mutate(revokeTarget.id);
        }}
      />
    </div>
  );
};

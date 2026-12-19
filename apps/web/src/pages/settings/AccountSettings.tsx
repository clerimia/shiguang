import type { Bootstrap, InviteMemberRequest, Member, UpdateMemberRequest } from "@shiguang/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, LogOut, Plus } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RadioChipGroup } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/toast";
import { ConfirmDialog, Field, Modal, Spinner } from "@/components/ui";
import { api, setCareMemberId } from "@/lib/api";

import { useCare } from "@/lib/care";
import { clearPendingHandoff } from "@/lib/handoff";
import { cn } from "@/lib/utils";
import { FONT_SCALE_OPTIONS, usePreferences } from "./preferences";
import { SectionTitle } from "./SettingsUi";
const DENSITY_OPTIONS: Array<{ value: "simple" | "standard"; label: string }> = [
  { value: "simple", label: "简洁" },
  { value: "standard", label: "标准" },
];

const MEMBER_STATUS_META: Record<Member["status"], { label: string; dot: string; text: string }> = {
  active: { label: "已启用", dot: "bg-success", text: "text-success" },
  invited: { label: "待登录", dot: "bg-warning", text: "text-warning" },
  disabled: { label: "已停用", dot: "bg-muted-foreground/45", text: "text-muted-foreground" },
};

const parseTokenLimitInput = (raw: string): number | null | "invalid" => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0) return "invalid";
  return num;
};

export function AccountSettings({ bootstrap }: { bootstrap: Bootstrap }) {
  const { me } = bootstrap;
  const isAdmin = me.role === "admin";
  const household = isAdmin && bootstrap.deployment_mode === "household";
  const auth = useQuery({
    queryKey: ["auth-config"],
    queryFn: api.authConfig,
    enabled: isAdmin && !household,
  });
  const { setCareMember } = useCare();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const updatePrefs = usePreferences();
  const membersQuery = useQuery({
    queryKey: ["household", "members"],
    queryFn: api.listMembers,
    enabled: household,
  });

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

  const members = membersQuery.data?.members ?? bootstrap.members ?? [];
  return (
    <>
      <section className="divide-y divide-border overflow-hidden rounded-[20px] bg-white shadow-soft">
        {me.email && (
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <span className="shrink-0 text-[14px] text-heading">账号</span>
            <span className="min-w-0 truncate text-[13px] text-muted-foreground">{me.email}</span>
          </div>
        )}

        {!isAdmin && (
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <label htmlFor="settings-care-visible" className="text-[14px] text-heading">
              家庭协管 · {bootstrap.care_admin_name || "管理员"}
            </label>
            <Switch
              id="settings-care-visible"
              checked={me.care_visible}
              disabled={updatePrefs.isPending}
              onCheckedChange={(checked) => updatePrefs.mutate({ care_visible: checked })}
            />
          </div>
        )}
      </section>
      {household ? (
        <div id="household" tabIndex={-1}>
          <SectionTitle title="家庭成员">
            <span className="text-xs text-muted-foreground tabular-nums">{members.length} 人</span>
          </SectionTitle>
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
                          <span className="shrink-0 text-[12px] text-muted-foreground">管理员</span>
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
                      <Button variant="secondary" size="xs" onClick={() => openEditMember(member)}>
                        编辑
                      </Button>
                      {member.id !== me.id && (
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

          <div className="flex justify-center pt-4">
            <Button variant="brand" className="rounded-full px-5" onClick={openInviteModal}>
              <Plus size={15} /> 邀请家人
            </Button>
          </div>
        </div>
      ) : (
        isAdmin &&
        auth.data?.auth_mode === "email_otp" && (
          <Button
            id="household"
            variant="ghost"
            size="sm"
            className="px-1"
            onClick={openInviteModal}
          >
            <Plus size={15} />
            邀请家人
          </Button>
        )
      )}

      <Button
        variant="ghost"
        type="button"
        disabled={logout.isPending}
        onClick={() => logout.mutate()}
        className="flex h-auto w-full items-center justify-center gap-2 rounded-[20px] bg-white py-3.5 text-[14px] font-medium text-destructive shadow-soft transition-colors hover:bg-white/80 disabled:opacity-45"
      >
        <LogOut size={15} />
        <span>{logout.isPending ? "正在退出…" : "退出登录"}</span>
      </Button>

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
    </>
  );
}

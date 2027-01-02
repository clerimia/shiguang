import { settingsApi } from "@/features/settings/api";
import type { McpServer, McpTransport } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plug, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { useToast } from "@/components/toast";
import { ConfirmDialog, Field, Modal, Spinner } from "@/components/ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@/components/ui/password-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

import { Status } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";

import { safeFailure } from "../safeFailure";
import { settingsKeys } from "../sections";
import { Card } from "../SettingsUi";
export function McpCard({ servers }: { servers: McpServer[] }) {
  const { toast } = useToast();
  const client = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpServer | null>(null);

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState<McpTransport>("streamable_http");
  const [authHeader, setAuthHeader] = useState("");
  const [requireApproval, setRequireApproval] = useState(true);

  const openAdd = () => {
    setEditing(null);
    setName("");
    setUrl("");
    setTransport("streamable_http");
    setAuthHeader("");
    setRequireApproval(true);
    setModalOpen(true);
  };

  const openEdit = (server: McpServer) => {
    setEditing(server);
    setName(server.name);
    setUrl(server.url);
    setTransport(server.transport);
    setAuthHeader("");
    setRequireApproval(server.require_approval);
    setModalOpen(true);
  };

  const save = useMutation({
    mutationFn: () =>
      editing
        ? settingsApi.updateMcpServer(editing.id, {
            name: name.trim(),
            url: url.trim(),
            transport,
            require_approval: requireApproval,
            ...(authHeader.trim() ? { auth_header: authHeader.trim() } : {}),
          })
        : settingsApi.createMcpServer({
            name: name.trim(),
            url: url.trim(),
            transport,
            require_approval: requireApproval,
            enabled: true,
            allowed_tools: [],
            ...(authHeader.trim() ? { auth_header: authHeader.trim() } : {}),
          }),
    onSuccess: () => {
      setModalOpen(false);
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      settingsApi.updateMcpServer(id, { enabled }),
    onSuccess: () => client.invalidateQueries({ queryKey: settingsKeys.overview }),
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => settingsApi.deleteMcpServer(id),
    onSuccess: () => {
      setDeleteTarget(null);
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast("已删除", "success");
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  const testServer = useMutation({
    mutationFn: (serverId: string) =>
      settingsApi.testCapability({ capability: "mcp", server_id: serverId }),
    onSuccess: (res) => {
      void client.invalidateQueries({ queryKey: settingsKeys.overview });
      toast(
        res.ok ? `已连通 · ${res.latency_ms}ms` : safeFailure(res.error),
        res.ok ? "success" : "error",
      );
    },
    onError: (error) => toast(safeFailure(error), "error"),
  });

  return (
    <Card>
      <div className="flex items-center justify-between gap-2 px-4 py-3.5">
        <h2 className="flex items-center gap-2 text-[15px] font-medium text-heading">
          <Plug size={17} />
          MCP 服务
          <span className="text-xs font-normal text-muted-foreground tabular-nums">
            {servers.length}
          </span>
        </h2>
        <Button variant="ghost" size="sm" onClick={openAdd}>
          <Plus size={14} /> 添加
        </Button>
      </div>

      {servers.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm text-muted-foreground">暂无 MCP 服务</div>
      ) : (
        servers.map((server) => (
          <div key={server.id} className="flex items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-[14px] font-medium text-heading">{server.name}</span>
                <Status
                  tone={
                    server.last_status === "ok"
                      ? "success"
                      : server.last_status === "error"
                        ? "error"
                        : "muted"
                  }
                >
                  {server.last_status === "ok"
                    ? `${server.tools_count} 工具`
                    : server.last_status === "error"
                      ? "异常"
                      : "未测试"}
                </Status>
              </div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-muted-foreground">
                {server.url}
              </div>
            </div>
            <Switch
              aria-label={`启用 ${server.name}`}
              checked={server.enabled}
              disabled={toggle.isPending}
              onCheckedChange={(enabled) => toggle.mutate({ id: server.id, enabled })}
            />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" aria-label={`${server.name} 操作`}>
                    <MoreHorizontal size={15} />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem value="edit" onSelect={() => openEdit(server)}>
                  编辑
                </DropdownMenuItem>
                <DropdownMenuItem value="test" onSelect={() => testServer.mutate(server.id)}>
                  测试连接
                </DropdownMenuItem>
                <DropdownMenuItem
                  value="delete"
                  variant="destructive"
                  onSelect={() => setDeleteTarget(server)}
                >
                  <Trash2 /> 删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? "编辑 MCP 服务" : "添加 MCP 服务"}
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="brand"
              disabled={!name.trim() || !url.trim() || save.isPending}
              onClick={() => save.mutate()}
            >
              {save.isPending ? <Spinner /> : null} 保存
            </Button>
          </>
        }
      >
        <Field label="名称">
          <Input
            value={name}
            maxLength={80}
            placeholder="例如：GitHub"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div className="mb-4">
          <span className="mb-1.5 block text-[12px] leading-4 font-medium text-foreground/80">
            传输协议
          </span>
          <Select<McpTransport>
            value={transport}
            onValueChange={(next) => {
              if (next) setTransport(next);
            }}
          >
            <SelectTrigger aria-label="传输协议" className="w-full rounded-xl">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="streamable_http">Streamable HTTP</SelectItem>
              <SelectItem value="sse">SSE</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Field label="URL">
          <Input
            className="font-mono text-[13px]"
            value={url}
            placeholder="https://..."
            onChange={(e) => setUrl(e.target.value)}
          />
        </Field>
        <Field label="Header / Token">
          <PasswordInput
            autoComplete="off"
            value={authHeader}
            onValueChange={setAuthHeader}
            className="font-mono text-[13px]"
          >
            <PasswordInputControl
              placeholder={editing?.masked_auth_header ?? "可选，如 Bearer xxx"}
            />
            <PasswordInputToggle aria-label="显示或隐藏认证头" />
          </PasswordInput>
        </Field>
        <label className="flex items-center justify-between py-2 text-[14px] text-heading">
          调用前需审批
          <Switch
            aria-label="调用前需审批"
            checked={requireApproval}
            onCheckedChange={setRequireApproval}
          />
        </label>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title={`删除「${deleteTarget?.name ?? ""}」？`}
        confirmLabel="删除"
        pending={remove.isPending}
        onConfirm={() => {
          if (deleteTarget) remove.mutate(deleteTarget.id);
        }}
      />
    </Card>
  );
}

import { approvalsApi } from "@/features/approvals";
import type { MessagePart } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/toast";
import { Spinner, StatusPill } from "@/components/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

import { queryKeys } from "@/lib/query-keys";
import { cn, formatDateTime, riskDotClass } from "@/lib/utils";

const formatApprovalPreview = (payload?: Record<string, unknown>): string | null => {
  if (!payload || Object.keys(payload).length === 0) return null;
  if (typeof payload.command === "string") return payload.command;
  if (typeof payload.path === "string") {
    return typeof payload.content === "string"
      ? `${payload.path}\n${payload.content.slice(0, 240)}`
      : payload.path;
  }
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
};

export const ApprovalPart = ({
  part,
}: {
  part: Extract<MessagePart, { type: "approval_request" }>;
}) => {
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(part.editable_fields.map((field) => [field.key, field.value])),
  );
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const resolved = part.status !== "pending";
  const preview = formatApprovalPreview(part.payload);

  const mutation = useMutation({
    mutationFn: (decision: "approve" | "reject") =>
      approvalsApi.resolveApproval(part.approval_id, {
        decision,
        ...(decision === "approve" && part.editable_fields.length > 0
          ? { edited_params: fields }
          : {}),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (_result, decision) => {
      toast(decision === "approve" ? "已允许" : "已拒绝", "success");
      void queryClient.invalidateQueries({ queryKey: queryKeys.chat });
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      void queryClient.invalidateQueries({ queryKey: queryKeys.approvals });
      void queryClient.invalidateQueries({ queryKey: queryKeys.approval(part.approval_id) });
    },
    onError: (error) => toast(error instanceof Error ? error.message : "提交失败", "error"),
  });

  return (
    <div className="py-0.5">
      <div className="mb-2.5 flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn("size-2 shrink-0 rounded-full", riskDotClass(part.risk_level))}
        />
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-heading">
          {part.action_summary || part.tool_name}
        </span>
        <StatusPill status={part.status} className="shrink-0" />
      </div>

      <div className="space-y-2.5">
        <div className="overflow-x-auto rounded-xl bg-muted px-3.5 py-2.5">
          <div className="font-mono text-[11px] text-muted-foreground">{part.tool_name}</div>
          {preview && (
            <pre className="mt-1 font-mono text-[13px] leading-5 whitespace-pre-wrap text-heading">
              {preview}
            </pre>
          )}
        </div>

        {!resolved &&
          part.editable_fields.map((field) => (
            <div key={field.key}>
              <Label className="mb-1" htmlFor={`approval-field-${part.approval_id}-${field.key}`}>
                {field.label}
              </Label>
              {field.type === "textarea" ? (
                <Textarea
                  id={`approval-field-${part.approval_id}-${field.key}`}
                  className="min-h-20 bg-muted font-mono text-[13px]"
                  value={fields[field.key] ?? ""}
                  disabled={mutation.isPending}
                  onChange={(event) =>
                    setFields((current) => ({ ...current, [field.key]: event.target.value }))
                  }
                />
              ) : (
                <Input
                  id={`approval-field-${part.approval_id}-${field.key}`}
                  className="bg-muted font-mono text-[13px]"
                  type={field.type === "datetime" ? "datetime-local" : "text"}
                  value={fields[field.key] ?? ""}
                  disabled={mutation.isPending}
                  onChange={(event) =>
                    setFields((current) => ({ ...current, [field.key]: event.target.value }))
                  }
                />
              )}
            </div>
          ))}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {resolved ? (
            <p className="text-xs text-muted-foreground">
              {part.status === "approved" && "已允许"}
              {part.status === "rejected" && "已拒绝"}
              {part.status === "expired" && "已过期"}
            </p>
          ) : (
            <>
              <Button
                variant="brand"
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("approve")}
              >
                {mutation.isPending ? <Spinner /> : <Check size={14} />} 允许
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("reject")}
              >
                <X size={14} /> 拒绝
              </Button>
              <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                {formatDateTime(part.expires_at)}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

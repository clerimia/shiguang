import { queryKeys } from "@/lib/query-keys";
import { approvalsApi } from "@/features/approvals";
import type { MessagePart } from "@shiguang/shared";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { ApprovalPart } from "@/features/chat";
import { Spinner } from "../components/ui";

import { authErrorStatus } from "../lib/auth";
import { formatDateTime } from "../lib/utils";

export const ApprovalPage = () => {
  const { approvalId = "" } = useParams();

  const query = useQuery({
    queryKey: queryKeys.approval(approvalId),
    queryFn: () => approvalsApi.getApproval(approvalId),
    enabled: Boolean(approvalId),
    retry: false,
  });

  const approval = query.data?.approval;
  const part: Extract<MessagePart, { type: "approval_request" }> | null = approval
    ? {
        type: "approval_request",
        approval_id: approval.id,
        task_id: approval.task_id,
        run_id: approval.run_id,
        tool_name: approval.tool_name,
        action_summary: approval.action_summary,
        risk_level: approval.risk_level,
        status: approval.status,
        expires_at: approval.expires_at,
        payload: approval.payload,
        editable_fields: approval.editable_fields,
      }
    : null;

  const isNotFound = query.isError && authErrorStatus(query.error) === 404;

  return (
    <div className="scroll-pad-island h-full overflow-y-auto px-3 pt-4 sm:px-4">
      <div className="single-col space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-[20px] leading-7 font-medium tracking-[-0.02em] text-heading">
            审批
          </h1>
          <Button variant="ghost" size="sm" render={<Link to="/chat" />}>
            <ArrowLeft size={14} /> 返回聊天
          </Button>
        </div>

        {query.isPending && (
          <div className="flex justify-center py-16">
            <Spinner className="text-muted-foreground/60" />
          </div>
        )}

        {isNotFound && (
          <div className="today-card px-5 py-6 text-center text-sm text-muted-foreground">
            审批不存在
          </div>
        )}

        {query.isError && !isNotFound && (
          <div className="today-card space-y-3 px-5 py-6 text-center">
            <p className="text-sm text-destructive">
              {query.error instanceof Error ? query.error.message : "加载审批失败"}
            </p>
            <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          </div>
        )}

        {part && approval && (
          <div className="today-card space-y-3 px-5 py-4">
            <ApprovalPart part={part} />
            {approval.resolved_at && (
              <div className="text-[11px] text-muted-foreground tabular-nums">
                {formatDateTime(approval.resolved_at)}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

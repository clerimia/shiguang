import type {
  AcceptedResponse,
  Approval,
  ApprovalResolveRequest,
  ApprovalSummary,
} from "@shiguang/shared";
import { request } from "@/lib/api";
export const approvalsApi = {
  /* Approvals */
  listApprovals: () => request<{ items: ApprovalSummary[] }>("/api/approvals"),
  getApproval: (approvalId: string) =>
    request<{ approval: Approval }>(`/api/approvals/${encodeURIComponent(approvalId)}`),
  resolveApproval: (approvalId: string, input: ApprovalResolveRequest) =>
    request<AcceptedResponse>(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: input,
    }),
};

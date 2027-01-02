import { settleApproval, type SyncApprovalPart } from "../../durable/repos/approvals";
import {
  acknowledgeBrowserResume,
  getBrowserHandoff,
  settleBrowserHandoff,
  type HandoffPorts,
} from "../../durable/repos/browser-handoffs";

// 只绑定跨域操作。结算时由仓储传入当前事务，避免卡片脱离该事务写入。
export const bindApprovalPorts = ({
  syncApprovalPart,
  config,
  syncBrowserHandoffPart,
}: HandoffPorts & { syncApprovalPart: SyncApprovalPart }) => ({
  settleApproval: settleApproval.bind(null, syncApprovalPart),
  getBrowserHandoff: getBrowserHandoff.bind(null, config),
  acknowledgeBrowserResume: acknowledgeBrowserResume.bind(null, config),
  settleBrowserHandoff: settleBrowserHandoff.bind(null, { config, syncBrowserHandoffPart }),
});

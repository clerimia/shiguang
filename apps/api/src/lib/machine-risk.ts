import type { MachineRiskAssessment } from "@shiguang/shared";

const CRITICAL_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+-[a-z]*r[a-z]*f?\b|\brm\s+-[a-z]*f[a-z]*r\b/i,
    reason: "包含递归删除命令 (rm -r/-rf)",
  },
  { pattern: /\bmkfs\b|\bfdisk\b|\bparted\b|\bdd\s+if=/i, reason: "包含磁盘格式化或底层写入命令" },
  { pattern: /\bshutdown\b|\breboot\b|\bpoweroff\b|\bhalt\b/i, reason: "包含关机或重启命令" },
  {
    pattern: /\bsystemctl\s+(stop|disable|restart|reload|mask|enable)\b/i,
    reason: "修改系统服务状态",
  },
  { pattern: /\bservice\s+\S+\s+(stop|restart|reload)\b/i, reason: "修改系统服务状态" },
  { pattern: /\bkill\s+-9\b|\bpkill\b|\bkillall\b/i, reason: "强制终止进程" },
  { pattern: /\bufw\b|\biptables\b|\bnft\b|\bfirewall-cmd\b/i, reason: "修改防火墙规则" },
  {
    pattern: /\bpasswd\b|\buseradd\b|\busermod\b|\buserdel\b|\bvisudo\b/i,
    reason: "修改系统账户或权限",
  },
  {
    pattern: /\/etc\/|\/boot\/|\/root\/\.ssh|\/opt\/(?!shiguang-machine\/workspace)/i,
    reason: "访问或修改工作区外的系统路径",
  },
];

const HIGH_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\b|\bunlink\b|\bshred\b|\btruncate\b/i, reason: "删除或清空文件" },
  {
    pattern:
      /\bapt(-get)?\s+(install|remove|purge|upgrade|dist-upgrade)\b|\byum\b|\bdnf\b|\bpip3?\s+install\b|\bnpm\s+i(nstall)?\s+-g\b|\bpnpm\s+add\s+-g\b/i,
    reason: "安装或卸载软件包",
  },
  { pattern: /\bchmod\b|\bchown\b|\bchgrp\b/i, reason: "修改文件权限或归属" },
  {
    pattern: /\bcurl\b.*\|\s*(sh|bash|zsh)\b|\bwget\b.*\|\s*(sh|bash|zsh)\b/i,
    reason: "下载并直接执行脚本",
  },
  {
    pattern: /\bdocker\s+(rm|rmi|stop|kill|system\s+prune|compose\s+down)\b/i,
    reason: "修改或删除容器",
  },
  { pattern: /\bcrontab\s+-[er]\b/i, reason: "修改定时任务" },
  { pattern: /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f)\b/i, reason: "破坏性或远端 Git 操作" },
  { pattern: /\bsudo\b/i, reason: "使用 sudo 提权执行" },
];

const MEDIUM_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|[^0-9])>{1,2}\s*\S+/, reason: "输出重定向写入文件" },
  {
    pattern: /\bmv\b|\bcp\b|\btee\b|\btouch\b|\bmkdir\b|\bsed\s+-i\b/i,
    reason: "创建或修改工作区文件",
  },
  {
    pattern: /\bnpm\s+(install|ci|update)\b|\bpnpm\s+(install|add|remove)\b|\bpython3?\s+/i,
    reason: "运行脚本或管理项目依赖",
  },
  {
    pattern: /\bcurl\s+.*(-X\s*(POST|PUT|PATCH|DELETE)|-d\s|--data)/i,
    reason: "发起带副作用的 HTTP 请求",
  },
  { pattern: /[;|`]\s*|\$\(/, reason: "包含复合 Shell 管道或子命令" },
];

export const classifyCommandRisk = (command: string): MachineRiskAssessment => {
  const trimmed = command.trim();
  if (!trimmed) {
    return { level: "low", reason: "空命令", requiresApproval: false };
  }
  for (const rule of CRITICAL_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { level: "critical", reason: rule.reason, requiresApproval: true };
    }
  }
  for (const rule of HIGH_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { level: "high", reason: rule.reason, requiresApproval: true };
    }
  }
  for (const rule of MEDIUM_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { level: "medium", reason: rule.reason, requiresApproval: false };
    }
  }
  return { level: "low", reason: "只读检查或安全命令", requiresApproval: false };
};

export const classifyWriteRisk = (path: string, overwrite = false): MachineRiskAssessment => {
  const normalized = path.trim().replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    normalized.split("/").includes("..") ||
    /^\.?env(?:\.|$)/i.test(normalized.split("/").pop() ?? "") ||
    /\.sh$/i.test(normalized)
  ) {
    if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
      return { level: "critical", reason: "目标路径试图离开工作区", requiresApproval: true };
    }
    if (/^\.?env(?:\.|$)/i.test(normalized.split("/").pop() ?? "")) {
      return { level: "high", reason: "写入环境配置文件 (.env)", requiresApproval: true };
    }
    if (overwrite) {
      return { level: "high", reason: "覆盖已有可执行脚本文件", requiresApproval: true };
    }
  }
  if (overwrite) {
    return { level: "medium", reason: "覆盖工作区内已有文件", requiresApproval: false };
  }
  return { level: "low", reason: "在工作区内创建或写入文件", requiresApproval: false };
};

import type { RiskAssessment, RiskLevel } from "./protocol.js";

interface PatternRule {
  pattern: RegExp;
  level: RiskLevel;
  reason: string;
}

const CRITICAL_PATTERNS: PatternRule[] = [
  {
    pattern: /\b(mkfs|fdisk|parted|wipefs|shred)\b/,
    level: "critical",
    reason: "disk or filesystem destruction",
  },
  { pattern: /\bdd\s+.*\bof=/, level: "critical", reason: "raw block write via dd" },
  {
    pattern: /\b(shutdown|reboot|poweroff|halt|init\s+[06])\b/,
    level: "critical",
    reason: "system power state change",
  },
  {
    pattern: /\b(iptables|ufw|nft|firewall-cmd)\b/,
    level: "critical",
    reason: "firewall configuration change",
  },
  {
    pattern: /\b(useradd|userdel|usermod|groupadd|groupdel|passwd|chpasswd|visudo)\b/,
    level: "critical",
    reason: "system user or privilege mutation",
  },
  {
    pattern: /\b(curl|wget)\b[^|;]*\|\s*(sh|bash|zsh|python3?|node)\b/,
    level: "critical",
    reason: "remote script pipe execution",
  },
];

const HIGH_RISK_PATTERNS: PatternRule[] = [
  {
    pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|-rf|-fr)\b/,
    level: "high",
    reason: "recursive forced deletion",
  },
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\b/, level: "high", reason: "recursive deletion" },
  {
    pattern: /\bsystemctl\s+(stop|restart|disable|mask|enable|reload)\b/,
    level: "high",
    reason: "systemd service mutation",
  },
  { pattern: /\bsudo\b/, level: "high", reason: "privilege escalation via sudo" },
  {
    pattern: /\b(chown|chmod\s+(-R|--recursive))\b/,
    level: "high",
    reason: "recursive permission or ownership change",
  },
  { pattern: /\b(kill|pkill|killall)\b/, level: "high", reason: "process termination" },
  {
    pattern: /\/(etc|boot|usr|var\/lib|root|opt\/(?!shiguang-machine\b))\b/,
    level: "high",
    reason: "references sensitive path outside workspace",
  },
  {
    pattern: /\b(apt|apt-get|dpkg|yum|dnf|snap)\s+(install|remove|purge|upgrade|dist-upgrade)\b/,
    level: "high",
    reason: "system package mutation",
  },
];

const MEDIUM_RISK_PATTERNS: PatternRule[] = [
  {
    pattern: /\b(mv|cp|rm|unlink|truncate|mkdir|rmdir|touch|ln)\b/,
    level: "medium",
    reason: "filesystem modification",
  },
  {
    pattern: /(?:^|[^>])>{1,2}\s*\S+/,
    level: "medium",
    reason: "output redirection to file",
  },
  {
    pattern: /\b(npm|pnpm|yarn|pip|pip3|uv)\s+(install|uninstall|add|remove|update)\b/,
    level: "medium",
    reason: "package dependency modification",
  },
  {
    pattern: /\bgit\s+(push|reset|clean|rebase|checkout\s+--|restore)\b/,
    level: "medium",
    reason: "git working tree or remote mutation",
  },
  { pattern: /\b(curl|wget)\b/, level: "medium", reason: "outbound network request" },
  {
    pattern: /\b(tar|unzip|zip|gzip|gunzip)\b/,
    level: "medium",
    reason: "archive extraction or creation",
  },
  { pattern: /\b(sed\s+-i|perl\s+-pi)\b/, level: "medium", reason: "in-place file edit" },
  { pattern: /\bchmod\b/, level: "medium", reason: "file mode modification" },
  {
    pattern: /\b(python3?|node|ruby|php|bash|sh)\b/,
    level: "medium",
    reason: "script interpreter execution",
  },
];

const READ_ONLY_PREFIX =
  /^\s*(ls|ll|cat|head|tail|pwd|echo|printf|date|whoami|uname|df|du|free|wc|stat|file|grep|rg|awk|cut|sort|uniq|find|which|env|true|false|test|git\s+(status|log|diff|show|branch))\b/;

const RANK: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

/**
 * Defense-in-depth shell command risk classifier.
 * Primary human-approval gating lives on the ShiGuang Brain side;
 * this provides structured `MachineRiskAssessment` metadata on the Machine.
 */
export function classifyCommandRisk(command: string): RiskAssessment {
  const trimmed = command.trim();
  if (!trimmed) {
    return { level: "low", reason: "empty command", requiresApproval: false };
  }

  let level: RiskLevel = "low";
  const reasons: string[] = [];

  for (const rule of [...CRITICAL_PATTERNS, ...HIGH_RISK_PATTERNS, ...MEDIUM_RISK_PATTERNS]) {
    if (rule.pattern.test(trimmed)) {
      if (RANK[rule.level] > RANK[level]) level = rule.level;
      if (!reasons.includes(rule.reason)) {
        reasons.push(rule.reason);
      }
    }
  }

  if (reasons.length === 0 && !READ_ONLY_PREFIX.test(trimmed)) {
    return {
      level: "medium",
      reason: "unrecognized command pattern",
      requiresApproval: false,
    };
  }

  if (reasons.length === 0) {
    return { level: "low", reason: "read-only command", requiresApproval: false };
  }

  return {
    level,
    reason: reasons.join("; "),
    requiresApproval: level === "high" || level === "critical",
  };
}

export function classifyFileOperationRisk(
  method: "list" | "read" | "write" | "stat" | "read_artifact_bytes",
  targetPath = ".",
): RiskAssessment {
  if (method === "write") {
    const normalized = targetPath.replace(/\\/g, "/");
    if (normalized.startsWith(".") || /\/\.env\b|\.env$|\.sh$/i.test(normalized)) {
      return {
        level: "medium",
        reason: "writes dotfile or executable script inside workspace",
        requiresApproval: false,
      };
    }
    return {
      level: "medium",
      reason: "writes file inside workspace",
      requiresApproval: false,
    };
  }
  return {
    level: "low",
    reason: `read-only ${method}`,
    requiresApproval: false,
  };
}

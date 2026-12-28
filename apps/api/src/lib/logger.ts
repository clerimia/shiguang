import { truncate } from "./text";

export const APP_VERSION = "0.1.0";

export type LogLevel = "info" | "warn" | "error";

export type ErrorCategory =
  | "none"
  | "auth"
  | "validation"
  | "not_found"
  | "conflict"
  | "rate_limit"
  | "quota"
  | "upstream_model"
  | "upstream_feishu"
  | "storage_r2"
  | "storage_sqlite"
  | "machine"
  | "network"
  | "config"
  | "internal";

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  correlationId: string;
  version: string;
  event: string;
  durationMs: number;
  errorCategory: ErrorCategory;
  errorCode?: string;
  status?: number;
  method?: string;
  path?: string;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface LogOptions {
  durationMs?: number;
  errorCategory?: ErrorCategory;
  errorCode?: string;
  status?: number;
  method?: string;
  path?: string;
  detail?: string;
  meta?: Record<string, unknown>;
}

export type LogSink = (entry: StructuredLogEntry) => void;

const logSinks = new Set<LogSink>();

export const addLogSink = (sink: LogSink): (() => void) => {
  logSinks.add(sink);
  return () => {
    logSinks.delete(sink);
  };
};

export interface VersionEnv {
  APP_VERSION?: string;
  CF_VERSION_METADATA?: {
    id?: string;
    tag?: string;
  };
}

export const resolveAppVersion = (env?: VersionEnv | null): string => {
  const cfTag = env?.CF_VERSION_METADATA?.tag?.trim();
  if (cfTag) return cfTag;
  const cfId = env?.CF_VERSION_METADATA?.id?.trim();
  if (cfId) return cfId;
  const envVer = env?.APP_VERSION?.trim();
  if (envVer) return envVer;
  return APP_VERSION;
};

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,64}$/;

export const resolveCorrelationId = (headers?: Headers | null): string => {
  const candidate =
    headers?.get("x-correlation-id")?.trim() || headers?.get("x-request-id")?.trim() || "";
  if (candidate && CORRELATION_ID_PATTERN.test(candidate)) {
    return candidate;
  }
  return `req_${crypto.randomUUID()}`;
};

const SENSITIVE_SECRET_KEY =
  /(?:token|secret|password|passcode|api_?key|encrypt_?key|auth(?:orization)?|cookie|session|credential|bearer|private_?key|signature|pairing_?code|vapid)/i;

const SENSITIVE_BODY_KEY =
  /^(?:content|text|body|prompt|message|messages|display|content_md|content_text|summary|user_facing_message|raw|raw_?response|payload|payload_json|html|snippet|input|output|arguments|arguments_json|delta_text|note|comment|challenge|question|response|response_?body|upstream_?response|stack)$/i;

const SENSITIVE_TAKEOVER_KEY =
  /^(?:jpeg|jpg|png|image|frame|frames|pixels|bitmap|screenshot|data_?url|base64|keyboard|key_?event|mouse|pointer|text_input|keystroke|clipboard)$/i;

const URL_KEY = /^(?:url|base_?url|endpoint|webhook|share_?url|download_?url|redirect_?url)$/i;

export const redactPath = (rawPath: string): string => {
  const [pathname = ""] = rawPath.split(/[?#]/, 1);
  return pathname
    .replace(/\/share\/[^/]+\/download\/[^/]+/g, "/share/[REDACTED]/download/[REDACTED]")
    .replace(/\/share\/[^/]+/g, "/share/[REDACTED]");
};

export const redactUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    const hasQueryOrHash = Boolean(parsed.search || parsed.hash);
    const cleanHost = parsed.host;
    const cleanPath = redactPath(parsed.pathname);
    return `${parsed.protocol}//${cleanHost}${cleanPath}${hasQueryOrHash ? "?[REDACTED]" : ""}`;
  } catch {
    return "[REDACTED_URL]";
  }
};

export const redactString = (raw: string): string => {
  let out = raw;
  // Data URLs (images/audio/binary)
  out = out.replace(
    /data:(?:image|audio|video|application)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi,
    "data:[REDACTED]",
  );
  // Bearer / Basic authorization headers
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]");
  // Session cookie values
  out = out.replace(/\b(shiguang_session)=([^;\s]+)/gi, "$1=[REDACTED]");
  // JWTs
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
    "[REDACTED_JWT]",
  );
  // Known token prefixes (OpenAI, Anthropic, GitHub, Slack, Feishu, ShiGuang capture)
  out = out.replace(
    /\b(?:sk-(?:ant-|proj-|live-|test-)?|sg_cap_|gh[pousr]_|xox[baprs]-|cli_)[A-Za-z0-9_-]{6,}\b/g,
    "[REDACTED_TOKEN]",
  );
  // Share paths inside text
  out = out.replace(
    /\/share\/[A-Za-z0-9_-]{8,}(?:\/download\/[A-Za-z0-9_-]+)?/g,
    "/share/[REDACTED]",
  );
  // Full HTTP(S) URLs with userinfo, query strings, or share tokens
  out = out.replace(/https?:\/\/[^\s"'<>()]+/gi, (match) => redactUrl(match));
  // Inline key=value secret patterns
  out = out.replace(
    /\b(token|api_?key|secret|password|passcode|signature|encrypt_?key|authorization)=([^\s&"'<>]+)/gi,
    "$1=[REDACTED]",
  );
  return out;
};

const isBinaryLike = (value: unknown): boolean =>
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value) ||
  (typeof Blob !== "undefined" && value instanceof Blob);

export const redactValue = (value: unknown, key?: string, depth = 0): unknown => {
  if (value === null || value === undefined) return value;
  if (key) {
    if (SENSITIVE_TAKEOVER_KEY.test(key)) return "[REDACTED_TAKEOVER]";
    if (SENSITIVE_SECRET_KEY.test(key)) return "[REDACTED]";
    if (SENSITIVE_BODY_KEY.test(key)) return "[REDACTED]";
    if (URL_KEY.test(key) && typeof value === "string") return redactUrl(value);
  }
  if (isBinaryLike(value)) return "[REDACTED_BINARY]";
  if (typeof value === "string") return redactString(truncate(value, 240));
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 5) return "[TRUNCATED]";

  if (value instanceof Error) {
    const errRecord: Record<string, unknown> = {
      name: value.name,
      message: redactString(truncate(value.message || "Error", 180)),
    };
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string") errRecord.code = code;
    const status = (value as { status?: unknown }).status;
    if (typeof status === "number") errRecord.status = status;
    return errRecord;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactValue(item, undefined, depth + 1));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "stack" || k === "cause") continue;
      out[k] = redactValue(v, k, depth + 1);
    }
    return out;
  }

  return String(value);
};

export const categorizeError = (
  error: unknown,
  fallback: ErrorCategory = "internal",
): ErrorCategory => {
  if (!error || typeof error !== "object") return fallback;
  const candidate = error as {
    status?: unknown;
    code?: unknown;
    reason?: unknown;
    message?: unknown;
  };
  const code = typeof candidate.code === "string" ? candidate.code : "";
  const status = typeof candidate.status === "number" ? candidate.status : undefined;
  const reason = typeof candidate.reason === "string" ? candidate.reason : "";

  if (code === "UNAUTHORIZED" || status === 401 || reason === "auth_failed") return "auth";
  if (code === "FORBIDDEN" || status === 403) return "auth";
  if (code === "NOT_FOUND" || status === 404) return "not_found";
  if (code === "VERSION_CONFLICT" || code === "SECRET_DECRYPT_FAILED" || status === 409)
    return "conflict";
  if (code === "BAD_REQUEST" || status === 400 || status === 422) return "validation";
  if (code === "CONFIG_ERROR") return "config";
  if (code === "R2_UNAVAILABLE") return "storage_r2";
  if (
    code === "MACHINE_OFFLINE" ||
    code === "MACHINE_DISCONNECTED" ||
    code === "MACHINE_TIMEOUT" ||
    code.startsWith("MACHINE_")
  ) {
    return "machine";
  }
  if (reason === "rate_limited" || status === 429) return "rate_limit";
  if (reason === "insufficient_balance" || reason === "daily_limit") return "quota";
  if (reason === "invalid_model" || reason === "unavailable" || reason === "not_configured") {
    return "upstream_model";
  }
  if (typeof candidate.message === "string") {
    const msg = candidate.message.toLowerCase();
    if (msg.includes("r2") || msg.includes("bucket")) return "storage_r2";
    if (msg.includes("sqlite") || msg.includes("sql")) return "storage_sqlite";
    if (msg.includes("feishu") || msg.includes("飞书")) return "upstream_feishu";
  }
  return fallback;
};

export interface Logger {
  readonly correlationId: string;
  readonly version: string;
  log(level: LogLevel, event: string, options?: LogOptions): StructuredLogEntry;
  info(event: string, options?: LogOptions): StructuredLogEntry;
  warn(event: string, options?: LogOptions): StructuredLogEntry;
  error(event: string, options?: LogOptions): StructuredLogEntry;
}

const writeConsole = (entry: StructuredLogEntry): void => {
  const line = JSON.stringify(entry);
  if (entry.level === "error") console.error(line);
  else if (entry.level === "warn") console.warn(line);
  else console.log(line);
};

export const createLogger = (config: {
  correlationId?: string;
  version?: string;
  env?: VersionEnv | null;
  sink?: LogSink;
}): Logger => {
  const correlationId = config.correlationId || `req_${crypto.randomUUID()}`;
  const version = config.version || resolveAppVersion(config.env);

  const emit = (level: LogLevel, event: string, options: LogOptions = {}): StructuredLogEntry => {
    const sanitizedMeta =
      options.meta && Object.keys(options.meta).length > 0
        ? (redactValue(options.meta) as Record<string, unknown>)
        : undefined;
    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      correlationId,
      version,
      event,
      durationMs: Math.max(0, Math.round(options.durationMs ?? 0)),
      errorCategory: options.errorCategory ?? "none",
      ...(options.errorCode ? { errorCode: options.errorCode } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.method ? { method: options.method } : {}),
      ...(options.path ? { path: redactPath(options.path) } : {}),
      ...(options.detail ? { detail: redactString(truncate(options.detail, 200)) } : {}),
      ...(sanitizedMeta ? { meta: sanitizedMeta } : {}),
    };

    if (config.sink) {
      config.sink(entry);
    } else {
      writeConsole(entry);
    }
    for (const sink of logSinks) {
      try {
        sink(entry);
      } catch {
        // Never allow an observer sink to break request handling.
      }
    }
    return entry;
  };

  return {
    correlationId,
    version,
    log: emit,
    info: (event, options) => emit("info", event, options),
    warn: (event, options) => emit("warn", event, options),
    error: (event, options) => emit("error", event, options),
  };
};

export interface PreservedDraftSnapshot {
  saved_at: string;
  chat?: string;
  moment?: string;
}

const PRESERVED_DRAFTS_KEY = "shiguang_preserved_drafts";

export const preserveUnsentDrafts = (): PreservedDraftSnapshot | null => {
  if (typeof document === "undefined" || typeof sessionStorage === "undefined") return null;
  const momentEl = document.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder*="记下此刻的想法"]',
  );
  const chatEl = document.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder*="聊天"], textarea[placeholder*="想聊什么"]',
  );
  const moment = momentEl?.value.trim() ? momentEl.value : undefined;
  const chat = chatEl?.value.trim() ? chatEl.value : undefined;
  if (!moment && !chat) return readPreservedDrafts();
  const snapshot: PreservedDraftSnapshot = {
    saved_at: new Date().toISOString(),
    ...(moment ? { moment } : {}),
    ...(chat ? { chat } : {}),
  };
  try {
    sessionStorage.setItem(PRESERVED_DRAFTS_KEY, JSON.stringify(snapshot));
  } catch {
    // 忽略 sessionStorage 配额限制，避免打断版本更新提示流程。
  }
  return snapshot;
};

export const readPreservedDrafts = (): PreservedDraftSnapshot | null => {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(PRESERVED_DRAFTS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PreservedDraftSnapshot;
    if (!parsed || (!parsed.chat && !parsed.moment)) return null;
    return parsed;
  } catch {
    return null;
  }
};

export const clearPreservedDrafts = (): void => {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.removeItem(PRESERVED_DRAFTS_KEY);
  } catch {
    // 忽略存储清理异常。
  }
};

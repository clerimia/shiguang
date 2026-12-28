import { useQueryClient } from "@tanstack/react-query";
import {
  Component,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { Navigate, Route, Routes, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { AppLayout } from "./components/Layout";
import { ApiRequestError } from "./lib/api";
import { emitChatDraft } from "./lib/handoff";
import {
  clearPreservedDrafts,
  preserveUnsentDrafts,
  readPreservedDrafts,
  type PreservedDraftSnapshot,
} from "./lib/moment-stream-store";
import { ChatPage } from "./pages/ChatPage";
import { LoginPage } from "./pages/LoginPage";
import { MomentStreamPage } from "./pages/MomentStreamPage";
import { WelcomePage } from "./pages/WelcomePage";

const BriefingPage = lazy(async () => ({
  default: (await import("./pages/BriefingPage")).BriefingPage,
}));
const ApprovalPage = lazy(async () => ({
  default: (await import("./pages/ApprovalPage")).ApprovalPage,
}));
const ArtifactsPage = lazy(async () => ({
  default: (await import("./pages/ArtifactsPage")).ArtifactsPage,
}));
const ArtifactDetailPage = lazy(async () => ({
  default: (await import("./pages/ArtifactDetailPage")).ArtifactDetailPage,
}));
const MemoriesPage = lazy(async () => ({
  default: (await import("./pages/MemoriesPage")).MemoriesPage,
}));
const TaskDetailPage = lazy(async () => ({
  default: (await import("./pages/TaskDetailPage")).TaskDetailPage,
}));
const TasksPage = lazy(async () => ({
  default: (await import("./pages/TasksPage")).TasksPage,
}));
const RoutineDetailPage = lazy(async () => ({
  default: (await import("./pages/RoutineDetailPage")).RoutineDetailPage,
}));
const DiaryDetailPage = lazy(async () => ({
  default: (await import("./pages/DiaryDetailPage")).DiaryDetailPage,
}));
const SettingsPage = lazy(async () => ({
  default: (await import("./pages/SettingsPage")).SettingsPage,
}));

const isChunkLoadError = (error: unknown): boolean => {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    name === "ChunkLoadError" ||
    /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk \S+ failed|unexpected token '<'/i.test(
      message,
    )
  );
};

const isIncompatibleApiError = (error: unknown): boolean =>
  error instanceof ApiRequestError &&
  (error.status === 426 ||
    error.code === "CLIENT_UPDATE_REQUIRED" ||
    error.code === "INCOMPATIBLE_API_VERSION" ||
    error.code === "INVALID_RESPONSE");

const RoutineSetupRedirect = () => {
  const [params] = useSearchParams();
  const prompt = params.get("prompt");
  useEffect(() => {
    if (prompt?.trim()) emitChatDraft(`帮我安排定时任务：${prompt.trim()}`);
  }, [prompt]);
  return <Navigate to="/chat?draft=1" replace />;
};

interface RecoveryBoundaryState {
  hasError: boolean;
  updateRequired: boolean;
}

class AppErrorBoundary extends Component<
  {
    children: ReactNode;
    onUpdateRequired: () => void;
    onReload: () => void;
  },
  RecoveryBoundaryState
> {
  override state: RecoveryBoundaryState = { hasError: false, updateRequired: false };

  static getDerivedStateFromError(error: unknown): RecoveryBoundaryState {
    return {
      hasError: true,
      updateRequired: isChunkLoadError(error) || isIncompatibleApiError(error),
    };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    preserveUnsentDrafts();
    if (isChunkLoadError(error) || isIncompatibleApiError(error)) {
      this.props.onUpdateRequired();
    }
  }

  override render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="flex min-h-dvh items-center justify-center px-6">
        <div
          role="alert"
          className="floating-island flex w-full max-w-sm flex-col items-center gap-4 rounded-2xl px-6 py-6 text-center"
        >
          <p className="text-[15px] font-medium text-heading">
            {this.state.updateRequired ? "发现新版本" : "页面加载失败"}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="brand" size="sm" onClick={this.props.onReload}>
              立即更新
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                this.setState({ hasError: false, updateRequired: false });
                if (typeof window !== "undefined") {
                  window.history.replaceState(null, "", "/stream");
                }
              }}
            >
              返回拾光
            </Button>
          </div>
        </div>
      </div>
    );
  }
}

const UpdatePromptBanner = ({
  updateAvailable,
  preservedDrafts,
  onApplyUpdate,
  onDismissUpdate,
  onClearDrafts,
}: {
  updateAvailable: boolean;
  preservedDrafts: PreservedDraftSnapshot | null;
  onApplyUpdate: () => void;
  onDismissUpdate: () => void;
  onClearDrafts: () => void;
}) => {
  const [copied, setCopied] = useState(false);

  if (!updateAvailable && !preservedDrafts) return null;

  const draftText = [preservedDrafts?.moment, preservedDrafts?.chat].filter(Boolean).join("\n\n");

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-50 flex flex-col items-center gap-2 px-3">
      {updateAvailable && (
        <div
          role="status"
          aria-live="polite"
          className="floating-island pointer-events-auto flex max-w-md items-center gap-3 rounded-full px-4 py-2 text-[13px] text-heading"
        >
          <span className="size-2 shrink-0 rounded-full bg-brand" aria-hidden="true" />
          <span className="truncate font-medium">发现新版本</span>
          <Button variant="brand" size="xs" onClick={onApplyUpdate}>
            更新
          </Button>
          <Button variant="ghost" size="xs" aria-label="稍后" onClick={onDismissUpdate}>
            稍后
          </Button>
        </div>
      )}

      {!updateAvailable && preservedDrafts && draftText && (
        <div
          role="status"
          aria-live="polite"
          className="floating-island pointer-events-auto flex max-w-md items-center gap-2.5 rounded-full px-4 py-2 text-[13px] text-heading"
        >
          <span className="size-2 shrink-0 rounded-full bg-warm" aria-hidden="true" />
          <span className="truncate">已保留未发送草稿</span>
          <Button
            variant="secondary"
            size="xs"
            onClick={() => {
              void navigator.clipboard?.writeText(draftText).catch(() => {});
              setCopied(true);
            }}
          >
            {copied ? "已复制" : "复制"}
          </Button>
          <Button variant="ghost" size="xs" aria-label="清除草稿" onClick={onClearDrafts}>
            清除
          </Button>
        </div>
      )}
    </div>
  );
};

export const App = () => {
  const queryClient = useQueryClient();
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [preservedDrafts, setPreservedDrafts] = useState<PreservedDraftSnapshot | null>(() =>
    readPreservedDrafts(),
  );
  const waitingWorkerRef = useRef<ServiceWorker | null>(null);

  const flagUpdateAvailable = useCallback(() => {
    const saved = preserveUnsentDrafts();
    if (saved) setPreservedDrafts(saved);
    setUpdateAvailable(true);
  }, []);

  const applyUpdate = useCallback(() => {
    const saved = preserveUnsentDrafts();
    if (saved) setPreservedDrafts(saved);
    const waiting = waitingWorkerRef.current;
    if (waiting && "serviceWorker" in navigator) {
      let reloaded = false;
      const reloadOnce = () => {
        if (reloaded) return;
        reloaded = true;
        window.location.reload();
      };
      navigator.serviceWorker.addEventListener("controllerchange", reloadOnce, { once: true });
      waiting.postMessage({ type: "SKIP_WAITING" });
      window.setTimeout(reloadOnce, 800);
      return;
    }
    window.location.reload();
  }, []);

  useEffect(() => {
    const onPreloadError = (event: Event) => {
      event.preventDefault();
      flagUpdateAvailable();
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (isChunkLoadError(event.reason) || isIncompatibleApiError(event.reason)) {
        event.preventDefault();
        flagUpdateAvailable();
      }
    };
    const onClientUpdateEvent = () => {
      flagUpdateAvailable();
    };

    window.addEventListener("vite:preloadError", onPreloadError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    window.addEventListener("shiguang:client-update-required", onClientUpdateEvent);

    const unsubscribeQuery = queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "error" &&
        isIncompatibleApiError(event.action.error)
      ) {
        flagUpdateAvailable();
      }
    });
    const unsubscribeMutation = queryClient.getMutationCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "error" &&
        isIncompatibleApiError(event.action.error)
      ) {
        flagUpdateAvailable();
      }
    });

    let activeRegistration: ServiceWorkerRegistration | null = null;
    const onUpdateFound = () => {
      const installing = activeRegistration?.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          waitingWorkerRef.current = installing;
          flagUpdateAvailable();
        }
      });
    };

    if ("serviceWorker" in navigator) {
      void navigator.serviceWorker
        .getRegistration("/")
        .then((reg) => {
          if (!reg) return;
          activeRegistration = reg;
          if (reg.waiting && navigator.serviceWorker.controller) {
            waitingWorkerRef.current = reg.waiting;
            flagUpdateAvailable();
          }
          reg.addEventListener("updatefound", onUpdateFound);
        })
        .catch(() => {});
    }

    return () => {
      window.removeEventListener("vite:preloadError", onPreloadError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("shiguang:client-update-required", onClientUpdateEvent);
      unsubscribeQuery();
      unsubscribeMutation();
      activeRegistration?.removeEventListener("updatefound", onUpdateFound);
    };
  }, [flagUpdateAvailable, queryClient]);

  return (
    <>
      <UpdatePromptBanner
        updateAvailable={updateAvailable}
        preservedDrafts={preservedDrafts}
        onApplyUpdate={applyUpdate}
        onDismissUpdate={() => setUpdateAvailable(false)}
        onClearDrafts={() => {
          clearPreservedDrafts();
          setPreservedDrafts(null);
        }}
      />
      <AppErrorBoundary onUpdateRequired={flagUpdateAvailable} onReload={applyUpdate}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/welcome" element={<WelcomePage />} />
          <Route element={<AppLayout />}>
            <Route path="/" element={<MomentStreamPage />} />
            <Route path="/stream" element={<MomentStreamPage />} />
            <Route path="/stream/threads/:threadId" element={<MomentStreamPage />} />
            <Route path="/stream/moments/:momentId" element={<MomentStreamPage />} />
            <Route path="/briefing" element={<BriefingPage />} />
            <Route path="/artifacts" element={<ArtifactsPage />} />
            <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/approvals/:approvalId" element={<ApprovalPage />} />
            <Route path="/tasks" element={<TasksPage />} />
            <Route path="/tasks/:id" element={<TaskDetailPage />} />
            <Route path="/routines/setup" element={<RoutineSetupRedirect />} />
            <Route path="/routines/setup/:id" element={<Navigate to="/chat?draft=1" replace />} />
            <Route path="/routines/:id" element={<RoutineDetailPage />} />
            <Route path="/diaries/:date" element={<DiaryDetailPage />} />
            <Route path="/memories" element={<MemoriesPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/inspector" element={<Navigate to="/settings?section=other" replace />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AppErrorBoundary>
    </>
  );
};

import { lazy, useEffect } from "react";
import { Navigate, Route, Routes, useParams, useSearchParams } from "react-router-dom";
import { AppLayout } from "./components/Layout";
import { emitChatDraft } from "./lib/handoff";
import { ChatPage } from "./pages/ChatPage";
import { LoginPage } from "./pages/LoginPage";
import { StreamPage } from "./pages/StreamPage";

const BriefingPage = lazy(async () => ({
  default: (await import("./pages/BriefingPage")).BriefingPage,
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

const RoutineSetupRedirect = () => {
  const [params] = useSearchParams();
  const prompt = params.get("prompt");
  useEffect(() => {
    if (prompt?.trim()) emitChatDraft(`帮我安排定时任务：${prompt.trim()}`);
  }, [prompt]);
  return <Navigate to="/chat?draft=1" replace />;
};

const LegacyCorridorRedirect = () => {
  const { rootId } = useParams();
  return <Navigate to={rootId ? `/stream/${encodeURIComponent(rootId)}` : "/stream"} replace />;
};

export const App = () => (
  <Routes>
    <Route path="/login" element={<LoginPage />} />
    <Route element={<AppLayout />}>
      <Route path="/" element={<StreamPage />} />
      <Route path="/stream" element={<StreamPage />} />
      <Route path="/stream/threads/:threadId" element={<StreamPage />} />
      <Route path="/stream/:rootId" element={<StreamPage />} />
      <Route path="/corridor" element={<LegacyCorridorRedirect />} />
      <Route path="/corridor/:rootId" element={<LegacyCorridorRedirect />} />
      <Route path="/briefing" element={<BriefingPage />} />
      <Route path="/artifacts" element={<ArtifactsPage />} />
      <Route path="/artifacts/:id" element={<ArtifactDetailPage />} />
      <Route path="/chat" element={<ChatPage />} />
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
);

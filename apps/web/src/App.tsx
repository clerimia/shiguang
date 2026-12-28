import { lazy, useEffect } from "react";
import { Navigate, Route, Routes, useSearchParams } from "react-router-dom";
import { AppLayout } from "./components/Layout";
import { emitChatDraft } from "./lib/handoff";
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

const RoutineSetupRedirect = () => {
  const [params] = useSearchParams();
  const prompt = params.get("prompt");
  useEffect(() => {
    if (prompt?.trim()) emitChatDraft(`帮我安排定时任务：${prompt.trim()}`);
  }, [prompt]);
  return <Navigate to="/chat?draft=1" replace />;
};

export const App = () => (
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
);

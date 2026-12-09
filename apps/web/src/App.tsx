import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AppLayout } from "./components/Layout";
import { ChatPage } from "./pages/ChatPage";
import { CorridorPage } from "./pages/CorridorPage";
import { LoginPage } from "./pages/LoginPage";

const BriefingPage = lazy(async () => ({
  default: (await import("./pages/BriefingPage")).BriefingPage,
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
const RoutineSetupPage = lazy(async () => ({
  default: (await import("./pages/RoutineSetupPage")).RoutineSetupPage,
}));
const DiaryDetailPage = lazy(async () => ({
  default: (await import("./pages/DiaryDetailPage")).DiaryDetailPage,
}));
const SettingsPage = lazy(async () => ({
  default: (await import("./pages/SettingsPage")).SettingsPage,
}));

export const App = () => (
  <Routes>
    <Route path="/login" element={<LoginPage />} />
    <Route element={<AppLayout />}>
      <Route path="/" element={<CorridorPage />} />
      <Route path="/corridor/:rootId" element={<CorridorPage />} />
      <Route path="/briefing" element={<BriefingPage />} />
      <Route path="/chat" element={<ChatPage />} />
      <Route path="/tasks" element={<TasksPage />} />
      <Route path="/tasks/:id" element={<TaskDetailPage />} />
      <Route path="/routines/setup" element={<RoutineSetupPage />} />
      <Route path="/routines/setup/:id" element={<RoutineSetupPage />} />
      <Route path="/routines/:id" element={<RoutineDetailPage />} />
      <Route path="/diaries/:date" element={<DiaryDetailPage />} />
      <Route path="/memories" element={<MemoriesPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/inspector" element={<Navigate to="/settings?section=inspector" replace />} />
    </Route>
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes>
);

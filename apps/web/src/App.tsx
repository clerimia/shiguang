import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AppLayout } from "./components/Layout";
import { LoginPage } from "./pages/LoginPage";

const ChatPage = lazy(async () => ({ default: (await import("./pages/ChatPage")).ChatPage }));
const CorridorPage = lazy(async () => ({
  default: (await import("./pages/CorridorPage")).CorridorPage,
}));
const InspectorPage = lazy(async () => ({
  default: (await import("./pages/InspectorPage")).InspectorPage,
}));
const MemoriesPage = lazy(async () => ({
  default: (await import("./pages/MemoriesPage")).MemoriesPage,
}));
const TaskDetailPage = lazy(async () => ({
  default: (await import("./pages/TaskDetailPage")).TaskDetailPage,
}));
const TasksPage = lazy(async () => ({ default: (await import("./pages/TasksPage")).TasksPage }));
const RoutineSetupPage = lazy(async () => ({
  default: (await import("./pages/RoutineSetupPage")).RoutineSetupPage,
}));

export const App = () => (
  <Routes>
    <Route path="/login" element={<LoginPage />} />
    <Route element={<AppLayout />}>
      <Route path="/" element={<CorridorPage />} />
      <Route path="/corridor/:rootId" element={<CorridorPage />} />
      <Route path="/chat" element={<ChatPage />} />
      <Route path="/tasks" element={<TasksPage />} />
      <Route path="/tasks/:id" element={<TaskDetailPage />} />
      <Route path="/routines/setup" element={<RoutineSetupPage />} />
      <Route path="/routines/setup/:id" element={<RoutineSetupPage />} />
      <Route path="/memories" element={<MemoriesPage />} />
      <Route path="/inspector" element={<InspectorPage />} />
    </Route>
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes>
);

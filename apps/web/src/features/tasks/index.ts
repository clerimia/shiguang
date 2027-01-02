import { lazy } from "react";
export { tasksApi } from "./api";
export const TasksPage = lazy(async () => ({ default: (await import("./TasksPage")).TasksPage }));

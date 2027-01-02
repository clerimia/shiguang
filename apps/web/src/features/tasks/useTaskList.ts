import { queryKeys } from "@/lib/query-keys";
import { tasksApi } from "./api";
import { briefingApi } from "@/features/briefing";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/components/toast";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
export function useTaskList(showDiary: boolean) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskPrompt, setTaskPrompt] = useState("");

  const tasks = useQuery({
    queryKey: queryKeys.tasks,
    queryFn: () => tasksApi.listTasks(),
  });
  const diaries = useQuery({
    queryKey: queryKeys.diaries,
    queryFn: briefingApi.diaries,
    enabled: showDiary,
  });

  const createTask = useMutation({
    mutationFn: () =>
      tasksApi.createTask({
        kind: "one_off",
        title: taskTitle.trim(),
        prompt: taskPrompt.trim(),
        client_event_id: crypto.randomUUID(),
      }),
    onSuccess: (task) => {
      setCreateTaskOpen(false);
      setTaskTitle("");
      setTaskPrompt("");
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasks });
      navigate(`/tasks/${encodeURIComponent(task.id)}`);
    },
    onError: (error) => toast(error instanceof Error ? error.message : "创建失败", "error"),
  });

  return {
    tasks,
    diaries,
    createTask,
    createTaskOpen,
    setCreateTaskOpen,
    taskTitle,
    setTaskTitle,
    taskPrompt,
    setTaskPrompt,
  };
}

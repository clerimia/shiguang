import { queryKeys } from "@/lib/query-keys";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "@/app/App";
import { ToastProvider } from "./components/toast";
import { setUnauthorizedHandler } from "./lib/api";
import { clearPendingHandoff } from "@/features/chat/handoff";
import "./styles.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 4_000,
      refetchOnWindowFocus: false,
    },
  },
});

setUnauthorizedHandler(() => {
  clearPendingHandoff();
  void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ToastProvider>
          <App />
        </ToastProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);

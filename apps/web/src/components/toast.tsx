import { createContext, useCallback, useContext, type ReactNode } from "react";
import { toast as sonnerToast } from "sonner";
import { Toaster } from "@/components/ui/sonner";

type Tone = "default" | "error" | "success";

const ToastContext = createContext<{
  toast: (message: string, tone?: Tone) => void;
}>({ toast: () => undefined });

export const useToast = () => useContext(ToastContext);

export const ToastProvider = ({ children }: { children: ReactNode }) => {
  const toast = useCallback((message: string, tone: Tone = "default") => {
    if (tone === "error") sonnerToast.error(message);
    else if (tone === "success") sonnerToast.success(message);
    else sonnerToast(message);
  }, []);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <Toaster />
    </ToastContext.Provider>
  );
};

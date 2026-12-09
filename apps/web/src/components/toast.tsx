import { toast as sdkToast } from "@ui-sdk/react/toast";
import { createContext, useCallback, useContext, type ReactNode } from "react";
import { Toaster } from "@/components/ui/toast";

type Tone = "default" | "error" | "success";

const ToastContext = createContext<{
  toast: (message: string, tone?: Tone) => void;
}>({ toast: () => undefined });

export const useToast = () => useContext(ToastContext);

export const ToastProvider = ({ children }: { children: ReactNode }) => {
  const toast = useCallback((message: string, tone: Tone = "default") => {
    if (tone === "error") sdkToast.error(message);
    else if (tone === "success") sdkToast.success(message);
    else sdkToast(message);
  }, []);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <Toaster />
    </ToastContext.Provider>
  );
};

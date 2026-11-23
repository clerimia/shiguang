import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { cn } from "../lib/utils";

type Tone = "default" | "error" | "success";

interface ToastItem {
  id: number;
  message: string;
  tone: Tone;
}

const ToastContext = createContext<{
  toast: (message: string, tone?: Tone) => void;
}>({ toast: () => undefined });

export const useToast = () => useContext(ToastContext);

export const ToastProvider = ({ children }: { children: ReactNode }) => {
  const [items, setItems] = useState<ToastItem[]>([]);

  const toast = useCallback((message: string, tone: Tone = "default") => {
    const id = Date.now() + Math.random();
    setItems((current) => [...current, { id, message, tone }]);
    setTimeout(() => {
      setItems((current) => current.filter((item) => item.id !== id));
    }, 3800);
  }, []);

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-24 z-[60] flex flex-col items-center gap-2 px-4 md:bottom-8">
        {items.map((item) => (
          <div
            key={item.id}
            className={cn(
              "animate-rise pointer-events-auto rounded-full border px-4 py-2 text-sm shadow-[var(--shadow-float)]",
              item.tone === "error" && "border-[#e5c4ba] bg-[#fdf3ef] text-clay",
              item.tone === "success" && "border-[#cfd8c6] bg-[#f2f6ee] text-moss",
              item.tone === "default" && "border-line bg-paper-card text-ink",
            )}
          >
            {item.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
};

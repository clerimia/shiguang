import { Toast, ToastClose, ToastDescription, ToastRegion, ToastTitle } from "@ui-sdk/react/toast";
import { AlertCircle, CheckCircle2, X } from "lucide-react";

export const Toaster = () => (
  <ToastRegion side="bottom" align="center" aria-label="通知" className="bottom-(--toast-bottom)">
    {(item) => (
      <Toast className="glass-panel-strong flex animate-rise items-center gap-2.5 rounded-2xl px-4 py-2.5 text-sm text-foreground shadow-float">
        {item.type === "success" && <CheckCircle2 size={15} className="shrink-0 text-success" />}
        {item.type === "error" && <AlertCircle size={15} className="shrink-0 text-destructive" />}
        <div className="min-w-0 flex-1">
          {item.title != null && <ToastTitle className="text-[13px] font-medium text-heading" />}
          {item.description != null && (
            <ToastDescription className="text-xs text-muted-foreground" />
          )}
        </div>
        <ToastClose
          aria-label="关闭通知"
          className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <X size={13} />
        </ToastClose>
      </Toast>
    )}
  </ToastRegion>
);

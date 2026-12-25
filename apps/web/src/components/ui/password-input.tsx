import {
  PasswordInput as BasePasswordInput,
  PasswordInputControl as BasePasswordInputControl,
  PasswordInputToggle as BasePasswordInputToggle,
} from "@ui-sdk/react/password-input";
import { Eye, EyeOff } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

function PasswordInput({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BasePasswordInput>, "className"> & {
  className?: string;
}) {
  return (
    <BasePasswordInput
      className={cn(
        "flex h-9 w-full min-w-0 items-center gap-1 rounded-xl border border-input bg-white/70 pr-1.5 pl-3 text-sm text-foreground transition-[color,box-shadow,background-color] focus-within:border-ring focus-within:bg-white focus-within:ring-[3px] focus-within:ring-ring/15 data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
        className,
      )}
      {...props}
    />
  );
}

function PasswordInputControl({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BasePasswordInputControl>, "className"> & {
  className?: string;
}) {
  return (
    <BasePasswordInputControl
      className={cn(
        "h-full min-w-0 flex-1 bg-transparent py-2 text-inherit outline-none placeholder:text-muted-foreground/70",
        className,
      )}
      {...props}
    />
  );
}

function PasswordInputToggle({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof BasePasswordInputToggle>, "className"> & {
  className?: string;
}) {
  return (
    <BasePasswordInputToggle
      aria-label="显示或隐藏口令"
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      {...props}
    >
      {children ??
        ((state) =>
          state.visible ? (
            <EyeOff size={15} aria-hidden="true" />
          ) : (
            <Eye size={15} aria-hidden="true" />
          ))}
    </BasePasswordInputToggle>
  );
}

export { PasswordInput, PasswordInputControl, PasswordInputToggle };

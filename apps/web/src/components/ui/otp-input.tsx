import {
  OTPInput as BaseOTPInput,
  OTPInputGroup as BaseOTPInputGroup,
  OTPInputSlot as BaseOTPInputSlot,
} from "@ui-sdk/react/otp-input";
import type * as React from "react";
import { cn } from "@/lib/utils";

function OTPInput({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseOTPInput>, "className"> & { className?: string }) {
  return <BaseOTPInput className={cn("relative flex w-full items-center", className)} {...props} />;
}

function OTPInputGroup({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseOTPInputGroup>, "className"> & { className?: string }) {
  return (
    <BaseOTPInputGroup className={cn("grid w-full grid-cols-6 gap-2", className)} {...props} />
  );
}

function OTPInputSlot({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseOTPInputSlot>, "className"> & { className?: string }) {
  return (
    <BaseOTPInputSlot
      className={cn(
        "relative flex h-12 items-center justify-center rounded-xl border border-input bg-white/80 font-mono text-[18px] font-medium text-heading tabular-nums transition-[border-color,box-shadow,background-color] data-[active]:border-ring data-[active]:bg-white data-[active]:ring-[3px] data-[active]:ring-ring/15 data-[disabled]:opacity-45",
        className,
      )}
      {...props}
    />
  );
}

export { OTPInput, OTPInputGroup, OTPInputSlot };

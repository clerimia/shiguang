import { Switch as BaseSwitch, SwitchThumb as BaseSwitchThumb } from "@ui-sdk/react/switch";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Switch({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseSwitch>, "className"> & { className?: string }) {
  return (
    <BaseSwitch
      className={cn(
        "peer inline-flex h-[22px] w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-[rgb(120_120_128/0.18)] p-[2px] transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[checked]:bg-brand-switch data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45",
        className,
      )}
      {...props}
    >
      <BaseSwitchThumb className="pointer-events-none block size-[18px] translate-x-0 rounded-full bg-white shadow-soft transition-transform duration-150 data-[checked]:translate-x-[14px]" />
    </BaseSwitch>
  );
}

export { Switch };

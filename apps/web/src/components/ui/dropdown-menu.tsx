import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import * as React from "react";
import { cn } from "@/lib/utils";

function DropdownMenu(props: React.ComponentProps<typeof Menu>) {
  return <Menu {...props} />;
}

function DropdownMenuTrigger(props: React.ComponentProps<typeof MenuTrigger>) {
  return <MenuTrigger {...props} />;
}

function DropdownMenuContent({
  className,
  sideOffset = 6,
  ...props
}: Omit<React.ComponentProps<typeof MenuContent>, "className"> & { className?: string }) {
  return (
    <MenuContent
      sideOffset={sideOffset}
      className={cn(
        "pointer-events-auto z-30 min-w-[9.5rem] animate-fade overflow-hidden rounded-xl border border-glass-border bg-popover p-1 text-foreground shadow-float backdrop-blur-md outline-none",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  variant = "default",
  value,
  ...props
}: Omit<React.ComponentProps<typeof MenuItem>, "className" | "value" | "destructive"> & {
  className?: string;
  value?: string;
  variant?: "default" | "destructive";
}) {
  const fallbackId = React.useId();
  return (
    <MenuItem
      value={value ?? fallbackId}
      destructive={variant === "destructive"}
      className={cn(
        "relative flex h-8 cursor-default items-center gap-2 rounded-lg px-2.5 text-[13px] outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-45 data-[highlighted]:bg-secondary [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        variant === "destructive" &&
          "text-destructive data-[highlighted]:bg-danger-soft data-[highlighted]:text-destructive",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuGroup(props: React.ComponentProps<typeof MenuGroup>) {
  return <MenuGroup {...props} />;
}

function DropdownMenuLabel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="menu-label"
      className={cn("px-2.5 py-1.5 text-xs font-medium text-muted-foreground", className)}
      {...props}
    />
  );
}

function DropdownMenuGroupLabel({
  className,
  ...props
}: Omit<React.ComponentProps<typeof MenuGroupLabel>, "className"> & { className?: string }) {
  return (
    <MenuGroupLabel
      className={cn("px-2.5 py-1.5 text-xs font-medium text-muted-foreground", className)}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: Omit<React.ComponentProps<typeof MenuSeparator>, "className"> & { className?: string }) {
  return <MenuSeparator className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />;
}

export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
};

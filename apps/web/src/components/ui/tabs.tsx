import {
  Tabs as BaseTabs,
  TabsIndicator as BaseTabsIndicator,
  TabsList as BaseTabsList,
  TabsPanel as BaseTabsPanel,
  TabsTab as BaseTabsTab,
} from "@ui-sdk/react/tabs";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Tabs<T extends string = string>({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseTabs<T>>, "className"> & { className?: string }) {
  return <BaseTabs className={cn("flex flex-col gap-3", className)} {...props} />;
}

function TabsList({
  className,
  variant,
  ...props
}: Omit<React.ComponentProps<typeof BaseTabsList>, "className"> & {
  className?: string;
  variant?: "sidebar";
}) {
  return (
    <BaseTabsList
      className={cn(
        "inline-flex h-[34px] w-fit items-center justify-center gap-0.5 rounded-full border border-glass-border bg-white/50 p-1 text-muted-foreground shadow-soft backdrop-blur-md",
        variant === "sidebar" &&
          "h-auto w-full flex-col items-stretch justify-start gap-1 rounded-none border-0 bg-transparent p-0 shadow-none backdrop-blur-none",
        className,
      )}
      {...props}
    />
  );
}

function TabsTrigger({
  className,
  variant,
  ...props
}: Omit<React.ComponentProps<typeof BaseTabsTab>, "className"> & {
  className?: string;
  variant?: "sidebar";
}) {
  return (
    <BaseTabsTab
      className={cn(
        "inline-flex h-6 flex-1 items-center justify-center gap-1.5 rounded-full px-3 text-[13px] font-medium whitespace-nowrap text-foreground/60 transition-all hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-45 data-[selected]:bg-white data-[selected]:text-heading data-[selected]:shadow-soft [&_svg]:pointer-events-none [&_svg]:size-3.5",
        variant === "sidebar" &&
          "h-11 flex-none justify-start gap-2.5 rounded-xl text-[14px] hover:bg-white/50 [&_svg]:size-[17px]",
        className,
      )}
      {...props}
    />
  );
}

function TabsIndicator({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseTabsIndicator>, "className"> & { className?: string }) {
  return <BaseTabsIndicator className={cn("pointer-events-none", className)} {...props} />;
}

function TabsContent({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseTabsPanel>, "className"> & { className?: string }) {
  return <BaseTabsPanel className={cn("flex-1 outline-none", className)} {...props} />;
}

export { Tabs, TabsContent, TabsIndicator, TabsList, TabsTrigger };

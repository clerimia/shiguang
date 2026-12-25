import { renderElement, type RenderProp } from "@ui-sdk/react/primitive";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap transition-colors [&_svg]:pointer-events-none [&_svg]:size-3",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary text-primary-foreground",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        outline: "border-border-strong bg-white/50 text-foreground/75",
        chip: "h-[30px] border-border bg-white/80 px-3 text-xs font-normal text-foreground",
        brand: "border-transparent bg-brand-soft text-info",
        success: "border-transparent bg-success-soft text-success",
        warning: "border-transparent bg-warning-soft text-warning",
        danger: "border-transparent bg-danger-soft text-destructive",
        info: "border-transparent bg-info-soft text-info",
      },
    },
    defaultVariants: {
      variant: "secondary",
    },
  },
);

function Badge({
  className,
  variant,
  render,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & {
    render?: RenderProp;
  }) {
  return renderElement(
    "span",
    {
      "data-slot": "badge",
      className: cn(badgeVariants({ variant }), className),
      ...props,
    },
    render,
  );
}

export { Badge, badgeVariants };

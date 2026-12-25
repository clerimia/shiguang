import { Button as BaseButton } from "@ui-sdk/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full text-[13px] font-medium outline-none select-none transition-all duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40 data-[disabled]:pointer-events-none data-[disabled]:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-soft hover:brightness-95 active:scale-[0.98]",
        brand:
          "bg-brand-cta text-brand-foreground shadow-soft hover:brightness-95 active:scale-[0.98]",
        secondary:
          "border border-glass-border bg-white/60 text-foreground shadow-soft hover:bg-white/85 active:scale-[0.98]",
        outline:
          "border border-border-strong bg-transparent text-foreground hover:bg-secondary active:scale-[0.98]",
        ghost: "text-foreground/75 hover:bg-secondary hover:text-foreground",
        subtle: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        destructive:
          "bg-destructive text-destructive-foreground shadow-soft hover:brightness-95 active:scale-[0.98]",
        link: "rounded-md text-brand underline-offset-4 hover:underline",
      },
      size: {
        default: "h-[34px] px-3.5 text-[13px]",
        sm: "h-7 px-2.5 text-xs",
        xs: "h-7 px-2 text-xs",
        lg: "h-11 px-5 text-sm",
        icon: "size-[34px]",
        "icon-sm": "size-8",
        "icon-xs": "size-7",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant,
  size,
  type = "button",
  ...props
}: React.ComponentProps<typeof BaseButton> & VariantProps<typeof buttonVariants>) {
  return (
    <BaseButton
      type={type}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };

import {
  Avatar as BaseAvatar,
  AvatarFallback as BaseAvatarFallback,
  AvatarImage as BaseAvatarImage,
} from "@ui-sdk/react/avatar";
import type * as React from "react";
import { cn } from "@/lib/utils";

function Avatar({ className, ...props }: React.ComponentProps<typeof BaseAvatar>) {
  return (
    <BaseAvatar
      className={cn("relative flex size-8 shrink-0 overflow-hidden rounded-full", className)}
      {...props}
    />
  );
}

function AvatarImage({ className, ...props }: React.ComponentProps<typeof BaseAvatarImage>) {
  return (
    <BaseAvatarImage className={cn("aspect-square size-full object-cover", className)} {...props} />
  );
}

function AvatarFallback({ className, ...props }: React.ComponentProps<typeof BaseAvatarFallback>) {
  return (
    <BaseAvatarFallback
      className={cn(
        "flex size-full items-center justify-center rounded-full bg-warm-soft text-xs font-medium text-warm-ink",
        className,
      )}
      {...props}
    />
  );
}

export { Avatar, AvatarFallback, AvatarImage };

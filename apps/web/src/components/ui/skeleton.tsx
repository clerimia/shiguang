import { cn } from "@/lib/utils";

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("animate-pulse rounded-xl bg-[rgb(60_59_65/0.07)]", className)}
      {...props}
    />
  );
}

export { Skeleton };

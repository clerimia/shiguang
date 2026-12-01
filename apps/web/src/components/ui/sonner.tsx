import { Toaster as Sonner, type ToasterProps } from "sonner";

const Toaster = (props: ToasterProps) => (
  <Sonner
    theme="light"
    position="bottom-center"
    offset={224}
    toastOptions={{
      classNames: {
        toast:
          "!rounded-2xl !border !border-white/60 !bg-white/92 !text-foreground !shadow-float !backdrop-blur-xl !text-sm",
        description: "!text-muted-foreground",
        actionButton: "!rounded-full !bg-primary !text-primary-foreground",
        cancelButton: "!rounded-full !bg-secondary !text-foreground",
        success: "!text-success",
        error: "!text-destructive",
      },
    }}
    {...props}
  />
);

export { Toaster };

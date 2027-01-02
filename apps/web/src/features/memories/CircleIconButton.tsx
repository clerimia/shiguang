import { Button } from "@/components/ui/button";

export const CircleIconButton = ({
  label,
  onClick,
  disabled,
  destructive,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: React.ReactNode;
}) => (
  <Button
    variant="secondary"
    size="icon"
    aria-label={label}
    disabled={disabled}
    onClick={onClick}
    className={destructive ? "text-muted-foreground hover:text-destructive" : undefined}
  >
    {children}
  </Button>
);

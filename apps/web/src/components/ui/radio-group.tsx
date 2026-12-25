import {
  Radio as BaseRadio,
  RadioGroup as BaseRadioGroup,
  RadioIndicator as BaseRadioIndicator,
} from "@ui-sdk/react/radio";
import type * as React from "react";
import { cn } from "@/lib/utils";

function RadioGroup<T extends string = string>({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseRadioGroup<T>>, "className"> & {
  className?: string;
}) {
  return <BaseRadioGroup className={cn("flex flex-wrap gap-1.5", className)} {...props} />;
}

function Radio({
  className,
  ...props
}: Omit<React.ComponentProps<typeof BaseRadio>, "className"> & {
  className?: string;
}) {
  return (
    <BaseRadio
      className={cn(
        "inline-flex h-7 cursor-pointer items-center rounded-full border border-border bg-white px-2.5 text-xs text-foreground/80 transition-colors outline-none select-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[checked]:border-primary data-[checked]:bg-primary data-[checked]:text-primary-foreground data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45",
        className,
      )}
      {...props}
    />
  );
}

function RadioIndicator(props: React.ComponentProps<typeof BaseRadioIndicator>) {
  return <BaseRadioIndicator {...props} />;
}

const DEFAULT_SENTINEL = "__default__";

function RadioChipGroup<T extends string>({
  value,
  options,
  onChange,
  defaultLabel,
  className,
  "aria-label": ariaLabel,
}: {
  value: T | null;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T | null) => void;
  defaultLabel?: string;
  className?: string;
  "aria-label"?: string;
}) {
  const mappedValue = value === null ? (defaultLabel ? DEFAULT_SENTINEL : "") : value;

  return (
    <RadioGroup
      aria-label={ariaLabel}
      value={mappedValue}
      onValueChange={(next) => {
        if (!next || next === DEFAULT_SENTINEL) onChange(null);
        else onChange(next as T);
      }}
      className={className}
    >
      {defaultLabel && <Radio value={DEFAULT_SENTINEL}>{defaultLabel}</Radio>}
      {options.map((option) => (
        <Radio key={option.value} value={option.value}>
          {option.label}
        </Radio>
      ))}
    </RadioGroup>
  );
}

export { Radio, RadioChipGroup, RadioGroup, RadioIndicator };

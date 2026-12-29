import type { ComponentProps, ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "../../lib/utils";

const tones = {
  muted: { label: "text-sidebar-muted-foreground", line: "bg-sidebar-border/50" },
  emphasized: { label: "text-sidebar-foreground/80", line: "bg-sidebar-foreground/25" },
} as const;

type HeaderButtonProps = Omit<ComponentProps<"button">, "className" | "style" | "aria-expanded">;

export function CollapsibleSectionHeader({
  children,
  expanded,
  tone = "muted",
  accessory,
  ...buttonProps
}: HeaderButtonProps & {
  expanded: boolean;
  tone?: keyof typeof tones;
  accessory?: ReactNode;
}) {
  return (
    <button
      {...buttonProps}
      type="button"
      aria-expanded={expanded}
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md ps-2 pe-2.5 text-left text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        tones[tone].label,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
      <span
        aria-hidden
        // A header with a trailing count drops its rule so it doesn't read as a leader.
        className={cn("h-px min-w-2 flex-1", tones[tone].line, accessory && "invisible")}
      />
      {accessory}
      <SectionChevron expanded={expanded} />
    </button>
  );
}

const bandTones = {
  default: {
    band: "bg-[color-mix(in_srgb,var(--sidebar-foreground)_9%,var(--sidebar))] text-sidebar-foreground dark:bg-[color-mix(in_srgb,var(--sidebar-foreground)_15%,var(--sidebar))]",
    hover:
      "hover:bg-[color-mix(in_srgb,var(--sidebar-foreground)_13%,var(--sidebar))] dark:hover:bg-[color-mix(in_srgb,var(--sidebar-foreground)_20%,var(--sidebar))]",
    count: "text-sidebar-foreground/70",
  },
  accent: {
    band: "bg-[color-mix(in_srgb,var(--primary)_16%,var(--sidebar))] text-primary",
    hover: "",
    count: "",
  },
} as const;

/** A sidebar section's full-width heading. Without `expanded` it does not toggle. */
export function SectionBand({
  children,
  expanded,
  count,
  urgent = false,
  urgentLabel,
  tone = "default",
  size = "default",
  ...buttonProps
}: HeaderButtonProps & {
  expanded?: boolean | undefined;
  count?: number;
  /** A thread in the section waits for the user, so its count stands out. */
  urgent?: boolean;
  /** Tells screen readers what the urgent color shows, when the heading does not. */
  urgentLabel?: string | undefined;
  tone?: keyof typeof bandTones;
  size?: "default" | "compact";
}) {
  const colors = bandTones[tone];
  const className = cn(
    // The lines are opaque and sit outside the band, so two bands in a row share one.
    "flex w-full items-center gap-2 px-[calc(var(--sidebar-content-inset)+var(--sidebar-row-content-inset))] text-left text-xs font-semibold shadow-[0_-1px_var(--band-line),0_1px_var(--band-line)] [--band-line:color-mix(in_srgb,var(--sidebar-foreground)_18%,var(--sidebar))] dark:[--band-line:color-mix(in_srgb,var(--sidebar-foreground)_26%,var(--sidebar))]",
    size === "compact" ? "h-6" : "h-7",
    colors.band,
    expanded === undefined
      ? "select-none"
      : cn(
          "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          colors.hover,
        ),
  );
  const content = (
    <>
      <span className="min-w-0 truncate">{children}</span>
      <span className="flex-1" />
      {count === undefined ? null : (
        <span
          className={cn(
            "shrink-0 tabular-nums",
            urgent && count > 0
              ? "rounded-full bg-needs-input px-1.5 text-2xs text-white"
              : cn("font-medium", colors.count),
          )}
        >
          {count}
          {urgent && count > 0 && urgentLabel ? (
            <span className="sr-only">, {urgentLabel}</span>
          ) : null}
        </span>
      )}
      {expanded === undefined ? null : <SectionChevron expanded={expanded} />}
    </>
  );
  return expanded === undefined ? (
    <div className={className}>{content}</div>
  ) : (
    <button {...buttonProps} type="button" aria-expanded={expanded} className={className}>
      {content}
    </button>
  );
}

function SectionChevron({ expanded }: { expanded: boolean }) {
  return (
    <ChevronDownIcon
      aria-hidden
      className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
    />
  );
}

export function SectionHeaderStatus({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 text-3xs leading-none text-destructive-foreground">{children}</span>
  );
}

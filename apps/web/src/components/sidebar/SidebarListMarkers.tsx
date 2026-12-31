import { SectionBand } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      // Electron's fallback edit menu would offer a document-wide Select All here.
      onContextMenu={(event) => event.preventDefault()}
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-8 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn(
        "pointer-events-none relative -mx-(--sidebar-content-inset)",
        props.visible ? "h-6" : "h-0",
      )}
    >
      {props.visible ? (
        <div data-drag-boundary className="sidebar-drag-boundary-label absolute inset-0">
          <SectionBand size="compact" tone={props.isDropTarget ? "accent" : "default"}>
            {props.label}
          </SectionBand>
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

const SHELF_BY_MARKER = {
  "pinned-header": "pinned",
  "input-header": "input",
  "pinned-divider": "active",
  "working-header": "working",
  "snoozed-header": "snoozed",
  "settled-header": "settled",
} as const;

export function SidebarSectionHeader(props: {
  marker: keyof typeof SHELF_BY_MARKER;
  label: string;
  count: number;
  /** One of its threads waits on the user, so the count stands out. */
  needsInput?: boolean;
  /** Which sides have a thread row, from {@link sidebarHeaderGaps}. */
  gaps: { above: boolean; below: boolean };
  className?: string;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const gt = useGT();
  const shelf = SHELF_BY_MARKER[props.marker];
  const isBoundary = shelf === "pinned" || shelf === "input" || shelf === "active";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn(
        // The clear border holds the line that two headings in a row share.
        "relative -mx-(--sidebar-content-inset) border-b border-transparent",
        props.gaps.above && "pt-1",
        props.gaps.below && "pb-1",
        props.className,
      )}
    >
      <div data-drag-boundary={isBoundary ? "" : undefined}>
        <SectionBand
          data-sidebar-row={props.count > 0 ? `shelf:${shelf}` : undefined}
          onClick={props.count > 0 ? props.toggle.onToggle : undefined}
          expanded={props.count > 0 ? props.toggle.expanded : undefined}
          tone={props.isDropTarget ? "accent" : "default"}
          data-testid={props.count > 0 ? `sidebar-${shelf}-shelf-toggle` : undefined}
          count={props.count}
          urgent={props.needsInput === true}
          urgentLabel={
            shelf === "pinned" ? gt({ context: "sidebar section" })`Input needed` : undefined
          }
        >
          {props.label}
        </SectionBand>
      </div>
    </SortableSidebarMarker>
  );
}

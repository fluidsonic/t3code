import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
});

it("keeps flat project-folder rows in timestamp order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...pinned!,
    pinnedAt: null,
    id: ThreadId.make(id),
    createdAt: sentAt,
    latestRun: null,
    unsettledAt: null,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("middle", at(2), false),
      thread("latest-grouped", at(3), true),
    ],
    now: NOW,
    flatIdle: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest-grouped", "middle", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z", group: { id: "p", name: "Pinned" } },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.key))).toEqual([
      "list-pinned-header",
      "list-group:pinned:p",
      pinned!.id,
      "list-input-header",
      active!.id,
      "list-working-shelf",
      working!.id,
      "list-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("collapses Input needed and Idle to the open thread and keeps a lone Idle header", () => {
    const idle = ["idle-1", "idle-2"].map((id) => ({
      ...pinned!,
      id: ThreadId.make(id),
      pinnedAt: null,
    }));
    const rowsOf = (threads: ReadonlyArray<typeof active>, idleShelfExpanded: boolean) => {
      const expansion = { inputShelfExpanded: false, idleShelfExpanded };
      const layout = buildThreadListItems({
        threads: threads.map((thread) => thread!),
        environmentId: null,
        searchQuery: "",
        now: NOW,
        selectedThreadKey: `${idle[1]!.environmentId}:${idle[1]!.id}`,
        ...expansion,
      });
      return buildThreadListRowItems({ ...layout, pendingTasks: [], ...expansion }).map((row) =>
        row.type === "list-thread"
          ? row.item.thread.id
          : row.type === "list-section-header"
            ? `${row.key}:${row.count}:${row.expanded}`
            : row.key,
      );
    };

    expect(rowsOf([active, ...idle], false)).toEqual([
      "list-input-header:1:false",
      "list-active-header:2:false",
      idle[1]!.id,
    ]);
    expect(rowsOf(idle, false)).toEqual(["list-active-header:2:false", idle[1]!.id]);
    expect(rowsOf(idle, true)).toHaveLength(2);
  });

  it("shows a finished thread's time in place of Done when Done markers are off", () => {
    const finished = {
      ...pinned!,
      runtime: null,
      lastVisitedAt: "2026-05-31T00:00:00.000Z",
      latestRun: { ...pinned!.latestRun!, status: "completed" as const, completedAt: NOW },
    };
    const timeLabel = (doneMarkers: boolean) => {
      const layout = buildThreadListItems({
        threads: [finished],
        environmentId: null,
        searchQuery: "",
        now: NOW,
        doneMarkers,
      });
      const rows = buildThreadListRowItems({ ...layout, pendingTasks: [] });
      return rows.flatMap((row) => (row.type === "list-thread" ? [row.timeLabel] : []))[0];
    };
    expect(timeLabel(true)).toBe("");
    expect(timeLabel(false)).not.toBe("");
  });

  it("collapses Pinned to the open thread and marks it when a pinned thread needs input", () => {
    const pins = ["pin-1", "pin-2"].map((id) => ({
      ...pinned!,
      id: ThreadId.make(id),
      pinnedAt: NOW,
      group: null,
    }));
    const rowsOf = (threads: typeof pins, pinnedShelfExpanded: boolean) => {
      const layout = buildThreadListItems({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        selectedThreadKey: `${pins[1]!.environmentId}:${pins[1]!.id}`,
        pinnedShelfExpanded,
      });
      return buildThreadListRowItems({ ...layout, pendingTasks: [], pinnedShelfExpanded });
    };

    expect(rowsOf(pins, true)).toHaveLength(3);
    const [header, ...rows] = rowsOf([{ ...pins[0]!, hasPendingApprovals: true }, pins[1]!], false);
    expect(header).toMatchObject({
      section: "pinned",
      count: 2,
      expanded: false,
      needsInput: true,
    });
    expect(rows).toMatchObject([{ item: { thread: { id: pins[1]!.id } } }]);
    expect(rowsOf(pins, false)[0]).toMatchObject({ needsInput: false });
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[1]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Group A follows its input request and is collapsed.
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.key,
      ),
    ).toEqual([
      "list-input-header",
      "group:input:group-a:true:false",
      "list-active-header",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("reuses pinned order and ignores idle order keys on a shell update", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...pinned!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          latestRun: null,
          unsettledAt: null,
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW });
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    expect(reads).toEqual({ pinned: 0, active: 0 });
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
    expect(layout.items.slice(order.length, 9).map((item) => item.thread.id)).toEqual([
      "thread-8",
      "thread-7",
      "thread-6",
      "thread-5",
      "thread-4",
    ]);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    vi.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});

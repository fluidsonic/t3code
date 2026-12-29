import { useState, type ReactNode } from "react";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";

import { THREAD_LIST_MOTION_MS } from "./threadListAnimations";

// Covers the preference write and the list's commit between a tap and the rows it adds, which
// takes most of a second on a slow Android device.
const REVEAL_WINDOW_MS = 1200;
let revealUntil = 0;

/** Rows that mount right after a section toggle fade in, while the rows below slide away. */
export function fadeInNewThreadListRows() {
  revealUntil = performance.now() + REVEAL_WINDOW_MS;
}

const isRevealing = () => performance.now() < revealUntil;

// Waits for the rows below to clear most of its place.
const ROW_REVEAL = FadeIn.delay(THREAD_LIST_MOTION_MS / 2)
  .duration(THREAD_LIST_MOTION_MS / 2)
  .reduceMotion(ReduceMotion.System);

/**
 * The list recycles row views, so a new `rowKey` is a new row in the same view. A row that fades
 * in gets a view of its own: only a mount starts transparent, and an opacity set from an effect
 * reaches Android after the row has painted.
 */
export function ThreadListRowReveal(props: {
  readonly rowKey: string;
  readonly children: ReactNode;
}) {
  const { rowKey } = props;
  const [shown, setShown] = useState(() => ({ rowKey, viewKey: rowKey, fades: isRevealing() }));
  if (shown.rowKey !== rowKey) {
    const fades = isRevealing();
    setShown({ rowKey, viewKey: fades ? rowKey : shown.viewKey, fades });
  }
  return (
    <Animated.View key={shown.viewKey} {...(shown.fades ? { entering: ROW_REVEAL } : {})}>
      {props.children}
    </Animated.View>
  );
}

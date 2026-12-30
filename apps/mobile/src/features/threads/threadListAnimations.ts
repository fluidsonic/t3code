import { LinearTransition, ReduceMotion } from "react-native-reanimated";

export const THREAD_LIST_MOTION_MS = 180;

export const THREAD_LIST_ROW_LAYOUT = LinearTransition.duration(THREAD_LIST_MOTION_MS).reduceMotion(
  ReduceMotion.System,
);

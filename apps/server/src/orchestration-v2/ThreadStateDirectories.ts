import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const REMOVING_PREFIX = ".removing-";

/** A private folder per thread for what its tools keep, such as a signed-in browser profile. */
export class ThreadStateDirectories extends Context.Service<
  ThreadStateDirectories,
  {
    /** Creates the thread's folder, readable by this OS user only, and returns its path. */
    readonly ensure: (threadId: ThreadId) => Effect.Effect<string, PlatformError.PlatformError>;
    /** Whether a tool stored something, or an earlier removal left files behind. */
    readonly hasContent: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, PlatformError.PlatformError>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly list: Effect.Effect<ReadonlyArray<ThreadId>, PlatformError.PlatformError>;
  }
>()("t3/orchestration-v2/ThreadStateDirectories") {}

export const layer = Layer.effect(
  ThreadStateDirectories,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const root = path.join(stateDir, "thread-state");
    const locate = (threadId: ThreadId) => {
      // Thread ids may hold separators; the encoding keeps each one a single, reversible name.
      const name = encodeURIComponent(threadId);
      return {
        directory: path.join(root, `thread-${name}`),
        removing: path.join(root, `${REMOVING_PREFIX}thread-${name}`),
      };
    };
    return ThreadStateDirectories.of({
      ensure: Effect.fn("ThreadStateDirectories.ensure")(function* (threadId) {
        const { directory } = locate(threadId);
        yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 });
        return directory;
      }),
      hasContent: Effect.fn("ThreadStateDirectories.hasContent")(function* (threadId) {
        const { directory, removing } = locate(threadId);
        if (yield* fileSystem.exists(removing)) return true;
        if (!(yield* fileSystem.exists(directory))) return false;
        return (yield* fileSystem.readDirectory(directory)).length > 0;
      }),
      remove: Effect.fn("ThreadStateDirectories.remove")(function* (threadId) {
        const { directory, removing } = locate(threadId);
        yield* fileSystem.remove(removing, { recursive: true, force: true });
        if (!(yield* fileSystem.exists(directory))) return;
        // Moved first, so a process still shutting down cannot leave a half-deleted folder in use.
        yield* fileSystem.rename(directory, removing);
        yield* fileSystem.remove(removing, { recursive: true, force: true });
      }),
      list: Effect.gen(function* () {
        if (!(yield* fileSystem.exists(root))) return [];
        const ids = new Set<ThreadId>();
        for (const entry of yield* fileSystem.readDirectory(root)) {
          const name = entry.startsWith(REMOVING_PREFIX)
            ? entry.slice(REMOVING_PREFIX.length)
            : entry;
          if (!name.startsWith("thread-")) continue;
          ids.add(ThreadId.make(decodeURIComponent(name.slice("thread-".length))));
        }
        return [...ids];
      }).pipe(Effect.withSpan("ThreadStateDirectories.list")),
    });
  }),
);

/** Removes folders whose thread ended while its cleanup could not finish. */
export const sweep = Effect.fn("ThreadStateDirectories.sweep")(function* () {
  const directories = yield* ThreadStateDirectories;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  yield* Effect.forEach(
    yield* directories.list,
    (threadId) =>
      projectionStore.getThread(threadId).pipe(
        Effect.map(
          (thread) =>
            thread.deletedAt !== null ||
            thread.archivedAt !== null ||
            thread.settledOverride === "settled" ||
            thread.handoff?.state === "departed",
        ),
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(true) }),
        Effect.flatMap((ended) => (ended ? directories.remove(threadId) : Effect.void)),
        Effect.catch((cause) =>
          Effect.logWarning("Could not check or remove a thread's state folder.", {
            threadId,
            cause,
          }),
        ),
      ),
    { discard: true },
  );
});

export const layerSweep = Layer.effectDiscard(
  sweep().pipe(
    Effect.catch((cause) => Effect.logWarning("Could not sweep thread state folders.", { cause })),
    forkParked,
  ),
);

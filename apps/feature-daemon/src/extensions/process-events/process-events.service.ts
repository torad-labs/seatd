import type { ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  PROCESS_EVENTS_CAPABILITY,
  PROCESS_EVENTS_VERB,
  type ProcessEventsReply,
  type ProcessEventsRequest,
  parseProcessEvents,
} from "@seatd/protocol/process-events";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { ExtensionCall, ExtensionWaits, VerbExtension } from "#server/verb-extension.port.ts";
import { ProcessWatch } from "./process-watch.service.ts";

/** What is told of a host that says nothing, or of a tree it could not read: nothing, and not that it is empty. */
const NOTHING: ProcessEventsReply = { watch: "", next: 0, there: 0, coverage: "none", events: [] };
/** A watch nobody has read for this long belongs to a launcher that is gone. */
const UNREAD_MS = 120_000;

interface ProcessEventsDeps {
  readonly clock: Pick<Clock, "now" | "setTimer" | "clearTimer">;
  readonly ids: Pick<IdSource, "uuid">;
  /** The host's own events, opened when a caller first asks; undefined where it has none. */
  open(): ProcessEvents | undefined;
}

interface Followed {
  readonly watch: ProcessWatch;
  stop(): void;
  /** Set while nobody is reading. */
  expiry: TimerId | undefined;
}

/** Waits for the watch's next event or the end of the wait, and leaves nothing behind in the watch. */
async function nextEvent(watch: ProcessWatch, waits: ExtensionWaits): Promise<void> {
  const told = Promise.withResolvers<void>();
  const leave = watch.onEvent(told.resolve);
  try {
    await Promise.race([told.promise, waits.ended()]);
  } finally {
    leave();
  }
}

class ProcessWatches {
  readonly #deps: ProcessEventsDeps;
  readonly #roots = new Map<number, Followed>();
  /** Null once the host said it has none, or the daemon closes. */
  #events: ProcessEvents | null | undefined;

  constructor(deps: ProcessEventsDeps) {
    this.#deps = deps;
  }

  #source(): ProcessEvents | undefined {
    if (this.#events === undefined) {
      const opened = this.#deps.open();
      this.#events = opened ?? null;
    }
    return this.#events ?? undefined;
  }

  #keep(followed: Followed): void {
    if (followed.expiry !== undefined) {
      this.#deps.clock.clearTimer(followed.expiry);
      followed.expiry = undefined;
    }
  }

  #forget(root: number): void {
    const followed = this.#roots.get(root);
    if (followed !== undefined) {
      this.#roots.delete(root);
      this.#keep(followed);
      followed.stop();
    }
  }

  /** Undefined when what runs there now could not be read. */
  #begin(source: ProcessEvents, root: number): Followed | undefined {
    this.#forget(root);
    const { ids, clock } = this.#deps;
    const watch = new ProcessWatch(ids.uuid());
    const { isWhole, stop } = source.follow(root, (event: ProcessEvent) =>
      watch.add({ ...event, at: clock.now() }),
    );
    if (!isWhole) {
      stop();
      return undefined;
    }
    watch.begun();
    const followed: Followed = { watch, stop, expiry: undefined };
    this.#roots.set(root, followed);
    return followed;
  }

  /** The watch a caller goes on with, or a new one when what it asks for is not to be had. */
  #found(
    source: ProcessEvents,
    request: ProcessEventsRequest,
  ): { followed: Followed | undefined; cursor: number } {
    const { root, watch, after = 0 } = request;
    const followed = this.#roots.get(root);
    if (followed !== undefined && followed.watch.id === watch && followed.watch.after(after) !== undefined) {
      return { followed, cursor: after };
    }
    return { followed: this.#begin(source, root), cursor: 0 };
  }

  async read(request: ProcessEventsRequest, waits: ExtensionWaits): Promise<ProcessEventsReply> {
    const source = this.#source();
    if (source === undefined) {
      return NOTHING;
    }
    const { followed, cursor } = this.#found(source, request);
    if (followed === undefined) {
      return NOTHING;
    }
    const { watch } = followed;
    this.#keep(followed);
    // A new watch is answered at once, so its caller knows what there is before anything happens.
    if (cursor === watch.next && request.watch === watch.id) {
      await nextEvent(watch, waits);
    }
    const events = watch.after(cursor) ?? [];
    if (this.#roots.get(request.root) === followed) {
      // Two reads can overlap, as after an answer that was lost: only the last one to end starts the count.
      this.#keep(followed);
      followed.expiry = this.#deps.clock.setTimer(UNREAD_MS, () => this.#forget(request.root));
    }
    const { id, there } = watch;
    return { watch: id, next: cursor + events.length, there, coverage: source.coverage, events };
  }

  close(): void {
    for (const root of this.#roots.keys()) {
      this.#forget(root);
    }
    this.#events?.close();
    this.#events = null;
  }
}

/** The `processEvents` verb. A daemon nobody asks opens nothing. */
function createProcessEvents(deps: ProcessEventsDeps): VerbExtension {
  const watches = new ProcessWatches(deps);
  return {
    shutdown: (): void => watches.close(),
    capabilities: [PROCESS_EVENTS_CAPABILITY],
    verbs: new Map([
      [
        PROCESS_EVENTS_VERB,
        {
          access: {
            callers: "everyone",
            attach: "never",
            mode: "observe",
            targetRelations: ["self", "owned-child", "granted"],
          },
          targetOf: () => undefined,
          parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
            const parsed = parseProcessEvents(args);
            if (!parsed.ok) {
              return err(parsed.error.reason);
            }
            return ok({
              wait: async (_caller: Principal, waits: ExtensionWaits) =>
                ok(await watches.read(parsed.value, waits)),
            });
          },
        },
      ],
    ]),
  };
}

export type { ProcessEventsDeps };
export { createProcessEvents };

import type { Place } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Batches, BatchRecord } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";
import type { HeldTool } from "../run/lifetime.types.ts";
import type { HeldRecovery } from "./held-recovery.types.ts";

const HELD_POLL_MS = 1000;

/** A place a failed cleanup occupies: the slot, why its cleanup failed and the tools that may still run. */
interface HeldPlace {
  readonly batch: string;
  readonly slot: string;
  readonly run: string;
  readonly reason: string;
  readonly tools: readonly HeldTool[];
}

interface BatchHoldsContext {
  readonly queue: Batches;
  readonly leases: Endpoints;
  readonly links: Links;
  readonly signal: AbortSignal;
  readonly recover: HeldRecovery["recover"];
  pump(): void;
  /** A look at the held places of batch `id` failed. */
  failed(id: string, error: unknown): void;
}

/** The slot run each held run stands under: itself, or the slot its parents lead up to. */
function slotOf(links: Links, run: string): string | undefined {
  let current: string | undefined = run;
  while (current !== undefined) {
    if (current.startsWith("batch:")) {
      return current;
    }
    current = links.parent(current)?.id;
  }
}

/** Failed cleanups keep their places: which slots hold them, and what a batch that cannot go on does. */
class BatchHolds {
  private readonly ctx: BatchHoldsContext;
  private readonly patient = new Set<string>();
  private readonly polls = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(ctx: BatchHoldsContext) {
    this.ctx = ctx;
    ctx.signal.addEventListener("abort", () => {
      for (const poll of this.polls.values()) {
        clearTimeout(poll);
      }
    });
  }

  /** Each slot run that still holds a place, with the settled runs under it whose tools were not stopped. */
  private holders(): Map<string, string[]> {
    const bySlot = new Map<string, string[]>();
    for (const row of this.ctx.leases.held()) {
      const slot = slotOf(this.ctx.links, row.run);
      if (slot !== undefined) {
        bySlot.set(slot, [...(bySlot.get(slot) ?? []), row.run]);
      }
    }
    return bySlot;
  }

  /** Finished slot runs whose places stay charged. */
  heldRuns(): string[] {
    return [...this.holders().keys()];
  }

  private describe(place: Place, holders: readonly string[]): HeldPlace {
    const rows = [...new Set([place.run, ...holders])].map((run) => this.ctx.leases.read(run));
    const faulted = rows.find((row) => row?.cleanupFault !== undefined || row?.fault !== undefined);
    return {
      batch: place.batch,
      slot: place.slot,
      run: place.run,
      reason: faulted?.cleanupFault?.reason ?? faulted?.fault ?? "its cleanup did not finish",
      tools: rows.flatMap((row) => row?.cleanupFault?.held ?? []),
    };
  }

  /**
   * The places failed cleanups hold against batch `id`. Empty while a slot is at work on one of
   * them, because that one comes free by itself.
   */
  heldPlaces(id: string): HeldPlace[] {
    const holders = this.holders();
    const places = this.ctx.queue.places(id, [...holders.keys()]);
    if (places.some((place) => place.state === "active" || place.state === "withdrawing")) {
      return [];
    }
    return places.map((place) => this.describe(place, holders.get(place.run) ?? []));
  }

  /** What the batch's view says of failed cleanups: each slot that holds a place, and what the batch waits on. */
  view(group: BatchRecord): { held?: readonly HeldPlace[]; waitingOn?: readonly HeldPlace[] } {
    const holders = this.holders();
    const own = group.slots.filter((slot) => holders.has(slot.run));
    const held = own.map((slot) =>
      this.describe(
        { batch: group.id, slot: slot.id, run: slot.run, state: slot.state },
        holders.get(slot.run) ?? [],
      ),
    );
    const isStuck =
      group.slots.some((slot) => slot.state === "queued") &&
      !group.slots.some((slot) => slot.state === "active" || slot.state === "withdrawing");
    let waitingOn: HeldPlace[] = [];
    if (isStuck) {
      waitingOn = this.heldPlaces(group.id);
    }
    return { ...(held.length > 0 && { held }), ...(waitingOn.length > 0 && { waitingOn }) };
  }

  /** Whether a caller chose to wait for the places, so the batch does not answer while it stands. */
  isPatient(id: string): boolean {
    return this.patient.has(id);
  }

  /**
   * Finishes the failed cleanups that hold batch `id`'s places. With `isStopAllowed` every tool is
   * stopped and a quarantined slot of this batch is closed as uncertain; without it only tools the
   * daemon proves gone are cleaned up.
   */
  async recover(id: string, isStopAllowed: boolean): Promise<void> {
    const holders = this.holders();
    const places = this.heldPlaces(id);
    const runs = places.flatMap((place) => [place.run, ...(holders.get(place.run) ?? [])]);
    await Promise.all([...new Set(runs)].map(async (run) => await this.ctx.recover(run, { isStopAllowed })));
    if (isStopAllowed) {
      for (const place of places) {
        if (place.batch === id && this.ctx.leases.read(place.run)?.isRetired === true) {
          this.ctx.queue.finish(place.run, { disposition: "uncertain", isQuarantined: false });
        }
      }
    }
    this.ctx.pump();
  }

  /** Closes a quarantined slot as uncertain, once the original run that held it is verified retired. */
  abandon(group: BatchRecord, command: { readonly slotId?: string; readonly originalRun?: string }): void {
    const slot = group.slots.find((candidate) => candidate.id === command.slotId);
    if (
      slot?.state !== "quarantined" ||
      slot.run !== command.originalRun ||
      this.ctx.leases.read(slot.run)?.isRetired !== true
    ) {
      throw new Error("Expected the original quarantined run and verified endpoint retirement");
    }
    this.ctx.queue.finish(slot.run, { disposition: "uncertain", isQuarantined: false });
  }

  /** A caller chose to wait for the places. */
  expect(id: string): void {
    this.patient.add(id);
  }

  /** Looks again shortly, so a waiting batch goes on as soon as a held tool is proven gone. */
  watch(id: string): void {
    if (this.polls.has(id) || this.ctx.signal.aborted) {
      return;
    }
    this.polls.set(
      id,
      setTimeout(() => {
        this.polls.delete(id);
        this.recover(id, false).catch((error: unknown) => this.ctx.failed(id, error));
      }, HELD_POLL_MS),
    );
  }

  /** The batch answered or went on: nobody waits on its places any more. */
  done(id: string): void {
    this.patient.delete(id);
    clearTimeout(this.polls.get(id));
    this.polls.delete(id);
  }
}

export type { HeldPlace };
export { BatchHolds };

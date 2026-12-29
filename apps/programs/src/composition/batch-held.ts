import type { Place } from "../adapters/sqlite/batch-summary.sqlite.ts";
import { BatchTakes } from "../adapters/sqlite/batch-takes.sqlite.ts";
import type { BatchRecord } from "../adapters/sqlite/batches.sqlite.ts";
import type { BatchHoldsContext, Chosen, HeldPlace } from "./batch-held.types.ts";
import { type ParentOf, parentLookup } from "./held-below.ts";
import type { StillHeld } from "./held-recovery.types.ts";

const HELD_POLL_MS = 1000;

/** The slot run each held run stands under: itself, or the slot its parents lead up to. */
function slotOf(parentOf: ParentOf, run: string): string | undefined {
  const seen = new Set<string>();
  let current: string | undefined = run;
  while (current !== undefined && !seen.has(current)) {
    if (current.startsWith("batch:")) {
      return current;
    }
    seen.add(current);
    current = parentOf(current);
  }
}

function isAtWork(place: Pick<Place, "state">): boolean {
  return place.state === "active" || place.state === "withdrawing";
}

function keyOf(blocked: readonly HeldPlace[]): string {
  return blocked
    .map((place) => `${place.slot}:${place.run}`)
    .sort()
    .join(" ");
}

/** Failed cleanups keep their places: which slots hold them, and what a batch that cannot go on does. */
class BatchHolds {
  private readonly ctx: BatchHoldsContext;
  private readonly patient = new Set<string>();
  private readonly parentOf: ParentOf;
  /** Batches whose caller chose `take`: it is applied whenever the batch cannot go on, also after a restart. */
  private readonly taking: BatchTakes;
  private readonly takingNow = new Set<string>();
  /** What stood in a batch's way when a `take` last ended, so the same is not tried twice. */
  private readonly tried = new Map<string, string>();
  /** Why the last `take` could not stop a run's tools. */
  private readonly refused = new Map<string, StillHeld>();
  private readonly polls = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(ctx: BatchHoldsContext) {
    this.ctx = ctx;
    this.parentOf = parentLookup(ctx.store);
    this.taking = new BatchTakes(ctx.store);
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
      const slot = slotOf(this.parentOf, row.run);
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

  /** A place a finished slot occupies. `under` are the runs under it whose tools were not stopped. */
  private describe(place: Place, under: readonly string[]): HeldPlace {
    const runs = [...new Set([place.run, ...under])];
    const rows = runs.map((run) => this.ctx.leases.read(run));
    const refusal = runs.flatMap((run) => this.refused.get(run) ?? []).at(0);
    const faulted = rows.find((row) => row?.cleanupFault !== undefined || row?.fault !== undefined);
    const recorded = refusal?.reason ?? faulted?.cleanupFault?.reason ?? faulted?.fault;
    const base = { batch: place.batch, slot: place.slot, run: place.run };
    const tools = refusal?.tools ?? rows.flatMap((row) => row?.cleanupFault?.held ?? []);
    if (under.length === 0) {
      // Every tool under it is stopped. The slot stays because nobody can say what its work did.
      return { ...base, reason: recorded ?? "its result is uncertain", tools, isAnswerNeeded: true };
    }
    return { ...base, reason: recorded ?? "its cleanup did not finish", tools };
  }

  /** A slot at work whose run has not started: the earlier runs whose failed cleanups hold its workspace. */
  private standing(place: Place): HeldPlace[] {
    if (place.state !== "active") {
      return [];
    }
    return this.ctx.standsBehind(place.run).map(
      ({ run, workspace, reason, isAnswerNeeded }): HeldPlace => ({
        batch: place.batch,
        slot: place.slot,
        run,
        reason,
        tools: [],
        workspace,
        ...(isAnswerNeeded && { isAnswerNeeded }),
      }),
    );
  }

  /**
   * What keeps batch `id` from going on by itself. Empty while a slot is really at work on one of
   * its places, because that one comes free by itself.
   */
  blocked(id: string): HeldPlace[] {
    const holders = this.holders();
    const found: HeldPlace[] = [];
    for (const place of this.ctx.queue.places(id, [...holders.keys()])) {
      if (isAtWork(place)) {
        const behind = this.standing(place);
        if (behind.length === 0) {
          return [];
        }
        found.push(...behind);
      } else {
        found.push(this.describe(place, holders.get(place.run) ?? []));
      }
    }
    return found;
  }

  /** What the batch's view says: each slot of it whose failed cleanup holds a place, and what the batch waits on. */
  view(group: BatchRecord): { held?: readonly HeldPlace[]; waitingOn?: readonly HeldPlace[] } {
    const holders = this.holders();
    const held = group.slots.flatMap((slot): HeldPlace[] => {
      const under = holders.get(slot.run);
      if (under === undefined) {
        return [];
      }
      return [this.describe({ batch: group.id, slot: slot.id, run: slot.run, state: slot.state }, under)];
    });
    let waitingOn: HeldPlace[] = [];
    if (group.slots.some((slot) => slot.state === "queued" || isAtWork(slot))) {
      waitingOn = this.blocked(group.id);
    }
    return { ...(held.length > 0 && { held }), ...(waitingOn.length > 0 && { waitingOn }) };
  }

  /** Takes a caller's choice for batch `id`. A request from inside names none and waits. */
  choose(id: string, chosen: Chosen): void {
    if (chosen === "take") {
      this.taking.add(id);
      this.tried.delete(id);
    } else if (chosen !== "ask") {
      this.patient.add(id);
    }
  }

  /**
   * What a batch does that cannot go on because of `blocked`: `wait` while a caller's choice is
   * carried out, `answer` when the next move is the caller's.
   */
  onBlocked(id: string, blocked: readonly HeldPlace[]): "wait" | "answer" {
    if (this.takingNow.has(id)) {
      return "wait";
    }
    // A take that already ended on exactly this is not tried again; a caller that waits still waits.
    if (this.taking.has(id) && this.tried.get(id) !== keyOf(blocked)) {
      this.recover(id, true).catch((error: unknown) => this.ctx.failed(id, error));
      return "wait";
    }
    if (this.patient.has(id) && blocked.some((place) => place.isAnswerNeeded !== true)) {
      this.watch(id);
      return "wait";
    }
    return "answer";
  }

  /**
   * Applies each kept `take` whose batch nobody waits on, as after a restart: `attended` are the batches a
   * caller waits on, which are looked at with their callers. A batch with no slot left needs it no more.
   */
  unattended(attended: ReadonlyMap<string, unknown>): void {
    for (const id of this.taking.all().filter((taker) => !attended.has(taker))) {
      const slots = this.ctx.queue.read(id)?.slots ?? [];
      const blocked = this.blocked(id);
      if (!slots.some((slot) => slot.state === "queued" || isAtWork(slot))) {
        this.forget(id);
      } else if (blocked.length > 0) {
        this.onBlocked(id, blocked);
      }
    }
  }

  /** The runs whose cleanup stands between batch `id` and its next slot, whether or not a slot is at work. */
  private inTheWay(id: string): { readonly finished: readonly Place[]; readonly runs: readonly string[] } {
    const holders = this.holders();
    const places = this.ctx.queue.places(id, [...holders.keys()]);
    const finished = places.filter((place) => !isAtWork(place));
    const runs = new Set(finished.flatMap((place) => [place.run, ...(holders.get(place.run) ?? [])]));
    for (const behind of places.flatMap((place) => this.standing(place))) {
      runs.add(behind.run);
    }
    return { finished, runs: [...runs] };
  }

  /**
   * Finishes the failed cleanups that hold batch `id`'s places. With `isStopAllowed` every tool is
   * stopped and a quarantined slot of this batch is closed as uncertain; without it only tools the
   * daemon proves gone are cleaned up.
   */
  async recover(id: string, isStopAllowed: boolean): Promise<void> {
    if (isStopAllowed) {
      this.takingNow.add(id);
    }
    try {
      const { finished, runs } = this.inTheWay(id);
      const answers = await Promise.all(
        runs.map(async (run) => ({ run, still: await this.ctx.recover(run, { isStopAllowed }) })),
      );
      if (isStopAllowed) {
        this.close(id, finished, answers);
      }
    } finally {
      this.takingNow.delete(id);
    }
    this.ctx.pump();
  }

  /** After a `take`: keeps why a run could not be stopped, and closes the slots whose runs are retired. */
  private close(
    id: string,
    finished: readonly Place[],
    answers: readonly { readonly run: string; readonly still: StillHeld | undefined }[],
  ): void {
    for (const { run, still } of answers) {
      if (still === undefined) {
        this.refused.delete(run);
      } else {
        this.refused.set(run, still);
      }
    }
    for (const place of finished) {
      if (place.batch === id && this.ctx.leases.read(place.run)?.isRetired === true) {
        this.ctx.queue.finish(place.run, { disposition: "uncertain", isQuarantined: false });
      }
    }
    this.tried.set(id, keyOf(this.blocked(id)));
  }

  /** Closes a quarantined slot as uncertain, once the original run that held it is verified retired. */
  abandon(group: BatchRecord, command: { readonly slotId?: string; readonly originalRun?: string }): void {
    const slot = group.slots.find((candidate) => candidate.id === command.slotId);
    const said = `Slot ${command.slotId} of batch ${group.id}`;
    if (slot?.state !== "quarantined") {
      const state = slot?.state ?? "not one of its slots";
      throw new Error(`${said} is ${state}: only a slot that ended uncertain is abandoned`);
    }
    if (slot.run !== command.originalRun) {
      const now = `seatd abandon ${group.id} ${slot.id} ${slot.run}`;
      throw new Error(`${said} is held by run ${slot.run}, not ${command.originalRun}. To close it: ${now}`);
    }
    if (this.ctx.leases.read(slot.run)?.isRetired !== true) {
      const take = `seatd take ${group.id}`;
      throw new Error(
        `${said}: the tools of run ${slot.run} are not confirmed stopped. ${take} stops them and closes the slot`,
      );
    }
    this.ctx.queue.finish(slot.run, { disposition: "uncertain", isQuarantined: false });
  }

  /** Looks again shortly, so a waiting batch goes on as soon as a held tool is proven gone. */
  private watch(id: string): void {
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

  /** The batch has no slot left to start or finish: a `take` chosen for it has nothing more to apply to. */
  forget(id: string): void {
    this.taking.delete(id);
    this.tried.delete(id);
    this.done(id);
  }
}

export { BatchHolds };

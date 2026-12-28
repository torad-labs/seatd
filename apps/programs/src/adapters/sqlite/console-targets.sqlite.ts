import { isSeatEpisodeId } from "@seatd/protocol/seat-episode-id";
import type { Lifetime } from "../../run/lifetime.types.ts";
import type { AwakeableRecord, Cut } from "../../run/reactions.types.ts";
import { consoleReader } from "./console-reader.sqlite.ts";

interface Callback {
  port: string;
  epoch: number;
  occurrence: number;
  deadline: number;
  token: string;
}

interface Terminal {
  name: string;
  episode: string;
}

interface Targets {
  callbacks: Callback[];
  seats: Terminal[];
}

function available(cut: Cut, record: AwakeableRecord, now: number): boolean {
  const { scopeId, submission } = record;
  if (record.status !== "pending" || record.deadline <= now) {
    return false;
  }
  if (scopeId !== undefined && cut.keyedScopes?.[scopeId]?.epoch !== record.epoch) {
    return false;
  }
  return (
    submission === undefined ||
    (cut.phase === "waiting" &&
      cut.receipt?.request.operation === submission.operation &&
      cut.receipt.request.action === submission.action &&
      cut.receipt.outcome === submission.accepted)
  );
}

function callbacks(cut: Cut, now: number): Callback[] {
  const pending: Callback[] = [];
  // A loop can issue the same port again without a keyed epoch change. Count
  // settled records too, so a stale form can never answer the next occurrence.
  const counts = new Map<string, number>();
  for (const record of Object.values(cut.awakeables ?? {})) {
    const { port, epoch, deadline, token } = record;
    const key = JSON.stringify([port, epoch]);
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    if (available(cut, record, now)) {
      pending.push({ port, epoch, occurrence, deadline, token });
    }
  }
  return pending;
}

function terminals(row: Lifetime): Terminal[] {
  const seats: Terminal[] = [];
  for (const [cap, live] of Object.entries(row.capLives ?? {})) {
    if (live.kind === "terminal" && isSeatEpisodeId(live.episode)) {
      const { realm, launch, child } = live.binding;
      if (realm.run === row.run && realm.id === cap && launch === row.key && child === live.seat) {
        seats.push({ name: live.seat, episode: live.episode });
      }
    }
  }
  return seats;
}

function active(row: Lifetime, id: string, launch: string): boolean {
  return (
    row.run === id &&
    row.key === launch &&
    !row.cancelled &&
    !row.settled &&
    row.isRetired !== true &&
    row.fault === undefined
  );
}

function consoleTargets(root: string, id: string): Targets {
  using db = consoleReader(root);
  return db.transaction((): Targets => {
    const empty: Targets = { callbacks: [], seats: [] };
    const now = Date.now();
    const run = db
      .query<{ snapshot: string; launch: string }, [string, number]>(
        "SELECT snapshot,launch_key AS launch FROM reaction_runs WHERE run=? AND phase!='closed' AND deadline>?",
      )
      .get(id, now);
    if (!run) {
      return empty;
    }
    const cut: Cut = JSON.parse(run.snapshot);
    const hasEndpoints =
      db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='endpoints'").get() !== null;
    const saved =
      hasEndpoints &&
      db.query<{ record: string }, [string]>("SELECT record FROM endpoints WHERE run=?").get(id);
    if (!saved) {
      return { callbacks: callbacks(cut, now), seats: [] };
    }
    const row: Lifetime = JSON.parse(saved.record);
    if (!active(row, id, run.launch)) {
      return empty;
    }
    return { callbacks: callbacks(cut, now), seats: terminals(row) };
  })();
}

export { active, available, consoleTargets };

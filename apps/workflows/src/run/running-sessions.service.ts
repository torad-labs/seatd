import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { fail } from "./advance.machine.ts";
import { currentEffect, type Ingress, ingest } from "./ingress.service.ts";
import { command } from "./managed.adapter.ts";

/*
 * The sessions of steps that are running, by what they write in their journals. A session that was killed outright, or
 * lost with the power, writes no end of it, so when a journal has been quiet for a while the daemon is asked.
 */

/** How long a journal may say nothing before the daemon is asked whether its session is still there. */
const QUIET_MS = 2000;
/** What a launch has come to once nothing of it runs any more. */
const OVER: ReadonlySet<ManagedLaunch["status"]> = new Set(["failed", "exited", "settled"]);

function failureOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "workflow effect failed";
}

/** A reading cut short because this coordinator stops says nothing of the session. The next one reads it again. */
function requireGoing({ signal }: Pick<Ingress, "signal">): void {
  signal.throwIfAborted();
}

class RunningSessions {
  readonly store: WorkflowStore;
  readonly root: string;
  readonly quietMs: number;
  /** When each step was last heard of: its journal said something, or the daemon was asked. */
  readonly heard = new Map<string, number>();
  constructor(store: WorkflowStore, root: string, quietMs: number = QUIET_MS) {
    this.store = store;
    this.root = root;
    this.quietMs = quietMs;
  }

  forget(effect: string): void {
    this.heard.delete(effect);
  }

  /** Reads what a step's journal has gained, and says whether its session is still there to be spoken to. */
  async read(ingress: Ingress): Promise<boolean> {
    let failure: unknown;
    let hasMore: boolean;
    try {
      hasMore = await ingest(ingress);
    } catch (error) {
      requireGoing(ingress);
      failure = error;
      hasMore = false;
    }
    if (hasMore) {
      this.heard.set(ingress.effect.id, Date.now());
      return true;
    }
    const end = await this.#endIfQuiet(ingress.effect.id);
    if (end !== undefined) {
      await this.#readLast(ingress, end);
      return false;
    }
    if (failure !== undefined) {
      throw failure;
    }
    return true;
  }

  /** How the session ended, by the daemon, if it is time to ask and it has. */
  async #endIfQuiet(effect: string): Promise<string | undefined> {
    const now = Date.now();
    const since = this.heard.get(effect);
    if (since !== undefined && now - since < this.quietMs) {
      return undefined;
    }
    this.heard.set(effect, now);
    if (since === undefined) {
      return undefined;
    }
    const { status, reason } = await command(this.root, { op: "inspect", launchKey: effect });
    if (!OVER.has(status)) {
      return undefined;
    }
    return reason ?? "it did not say why";
  }

  /** The session is gone. All it wrote is there by now, and the step fails once that has no reply. */
  async #readLast({ id, effect, ...rest }: Ingress, end: string): Promise<void> {
    let why = end;
    try {
      if (await ingest({ id, effect, ...rest })) {
        return;
      }
    } catch (error) {
      requireGoing(rest);
      // A power cut can cost a journal what was already read from it. Nobody is left to write the rest.
      why = `${end}; its journal cannot be read: ${failureOf(error)}`;
    }
    this.store.update(id, (graph) => {
      const target = currentEffect(graph, effect.id);
      if (target.state === "actuated") {
        const reason = `session ended without closing its journal: ${why}`;
        fail(graph, target, { at: Date.now(), reason, isUncertain: true });
      }
    });
  }
}

export { failureOf, RunningSessions };

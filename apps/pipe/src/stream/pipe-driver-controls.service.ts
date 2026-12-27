import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";

/** What each request to end something names in its payload. */
const ENDS: ReadonlyMap<string, string> = new Map([
  ["interrupt", "turn"],
  ["stop_task", "task"],
]);

/** What came of a request: it did what it asked, or it will not. */
interface Settled {
  readonly outcome: "applied" | "refused";
  readonly detail?: string;
}

/** Requests to end a turn or a task, each settled by the end of what it names and never by the program's yes. */
class DriverControls {
  readonly settle: (action: PipeAction, settled: Settled) => void;
  readonly waiting = new Map<string, PipeAction[]>();
  constructor(settle: (action: PipeAction, settled: Settled) => void) {
    this.settle = settle;
  }
  track(action: PipeAction): boolean {
    const { kind, payload } = action;
    const named = ENDS.get(kind);
    if (named === undefined || !isJsonObjectValue(payload)) {
      return false;
    }
    const id = payload[named];
    if (typeof id !== "string") {
      return false;
    }
    const key = `${named}:${id}`;
    this.waiting.set(key, [...(this.waiting.get(key) ?? []), action]);
    return true;
  }
  /** The turn ended. One that ended otherwise says nothing of the interrupt. */
  turnEnded(turn: string, status: string): void {
    for (const action of this.#take(`turn:${turn}`)) {
      if (status === "interrupted") {
        this.settle(action, { outcome: "applied" });
      }
    }
  }
  taskEnded(task: string, status: string): void {
    if (status === "lost") {
      // It is not known how it ended, and the program may still answer the stop.
      return;
    }
    for (const action of this.#take(`task:${task}`)) {
      if (status === "stopped") {
        this.settle(action, { outcome: "applied" });
      } else {
        this.settle(action, { outcome: "refused", detail: `the task ended by itself: ${status}` });
      }
    }
  }
  /** The program said no to one stop. Another of the same task still waits. */
  stopRefused({ payload }: AdapterFact): void {
    const { task, action: id, detail } = payload;
    const key = `task:${String(task)}`;
    const asked = this.#take(key);
    this.waiting.set(
      key,
      asked.filter((action) => action.id !== id),
    );
    for (const action of asked.filter((one) => one.id === id)) {
      this.settle(action, { outcome: "refused", detail: String(detail) });
    }
  }
  #take(key: string): PipeAction[] {
    const actions = this.waiting.get(key) ?? [];
    this.waiting.delete(key);
    return actions;
  }
}

export { DriverControls };

import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { accepted, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed } from "./pipe-lines.policy.ts";

/** What a task is, by the name Claude Code gives its kind. Any other runs a command. */
const KINDS: ReadonlyMap<unknown, string> = new Map([
  ["local_agent", "subagent"],
  ["local_workflow", "workflow"],
]);
const ENDS: ReadonlyMap<unknown, string> = new Map([
  ["completed", "succeeded"],
  ["failed", "failed"],
  ["stopped", "stopped"],
]);

/** The work a session runs beside its turns, from its start to its end, and the request that one of them stop. */
class ClaudeTasks {
  readonly source: Evidence;
  readonly owner: string;
  /** The fact that started each task still running, by the program's own id for it. */
  readonly running = new Map<string, AdapterFact>();
  /** Commands the turn itself waits for, by task id. Each is a tool call, and a task only once it is let go. */
  readonly foreground = new Map<string, Fields>();
  /** The task each stop still unanswered was asked of, by the stop's id. */
  readonly stops = new Map<string, AdapterFact>();
  constructor(source: Evidence, owner: string) {
    this.source = source;
    this.owner = owner;
  }
  observe(frame: Fields, turn: string | undefined): AdapterFact[] {
    const native = frame.task_id;
    if (!isName(native)) {
      return [];
    }
    const facts: AdapterFact[] = [];
    const opened = this.foreground.get(native) ?? frame;
    const isKnown = frame.subtype === "task_started" || this.foreground.has(native);
    if (!this.running.has(native) && isKnown) {
      if (frame.is_backgrounded === false) {
        this.foreground.set(native, opened);
      } else if (frame.subtype === "task_started" || frame.is_backgrounded === true) {
        facts.push(this.#start(native, opened, turn));
      }
    }
    if (frame.subtype === "task_notification") {
      this.foreground.delete(native);
      facts.push(...this.#end(native, ENDS.get(frame.status)));
    }
    return facts;
  }
  #start(native: string, opened: Fields, turn: string | undefined): AdapterFact {
    this.foreground.delete(native);
    const title = opened.description;
    const start = this.source.fact("taskStarted", {
      task: `${this.source.generation}:task:${native}`,
      owner: this.owner,
      parent: turn ?? this.owner,
      kind: KINDS.get(opened.task_type) ?? "background",
      ...(isName(title) && { title }),
    });
    this.running.set(native, start);
    return start;
  }
  #end(native: string, status: string | undefined): AdapterFact[] {
    const start = this.running.get(native);
    if (start === undefined || status === undefined) {
      return [];
    }
    this.running.delete(native);
    return [this.source.fact("taskEnded", { task: start.payload.task, status }, { parents: [start.id] })];
  }
  stop({ id, payload }: DriverAction): DriverResult {
    const found = [...this.running].find(([, begun]) => begun.payload.task === payload.task);
    if (found === undefined) {
      return refused("task not running");
    }
    const [native, start] = found;
    this.stops.set(id, start);
    return accepted([
      framed({
        type: "control_request",
        ...Object.fromEntries([["request_id", id]]),
        request: { subtype: "stop_task", ...Object.fromEntries([["task_id", native]]) },
      }),
    ]);
  }
  /** The program's answer to a stop. A yes proves nothing: the task's own end does. */
  answered(response: unknown): AdapterFact[] {
    if (!(isObject(response) && isName(response.request_id))) {
      return [];
    }
    const { request_id: action, error } = response;
    const start = this.stops.get(action);
    this.stops.delete(action);
    if (start === undefined || response.subtype === "success") {
      return [];
    }
    let detail = "the program refused to stop the task";
    if (isName(error)) {
      detail = error;
    }
    const { task } = start.payload;
    return [this.source.fact("taskStopRefused", { task, action, detail }, { parents: [start.id] })];
  }
  lost(): AdapterFact[] {
    return [...this.running.keys()].flatMap((native) => this.#end(native, "lost"));
  }
}

export { ClaudeTasks };

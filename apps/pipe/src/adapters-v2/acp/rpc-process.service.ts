import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { Evidence } from "../pipe-evidence.service.ts";

// Only the launcher supplies these observations. EOF and a JSON-RPC shutdown
// are neither an exit code nor proof that every descriptor was captured.
type ProcessEvent =
  | { kind: "start"; process: string; parent: string | null }
  | { kind: "exit"; process: string; code: number }
  | { kind: "output"; process: string; isComplete: boolean }
  | { kind: "close" };
interface Child {
  id: string;
  hasExited: boolean;
  isComplete?: boolean;
}
class Processes {
  readonly children = new Map<string, Child>();
  readonly lifetime = new AbortController();
  get hasLive(): boolean {
    return Array.from(this.children.values()).some((c) => !c.hasExited || c.isComplete === undefined);
  }
  start(source: Evidence, event: Extract<ProcessEvent, { kind: "start" }>): AdapterFact[] {
    const { parent, process } = event;
    const parents: string[] = [];
    if (this.children.has(process)) {
      return [];
    }
    if (parent !== null) {
      const root = this.children.get(parent);
      if (root === undefined || root.hasExited) {
        return [];
      }
      parents.push(root.id);
    }
    const start = source.fact("processStarted", { process, parent }, { parents, evidence: "process" });
    this.children.set(process, { id: start.id, hasExited: false });
    return [start];
  }
  record(source: Evidence, event: ProcessEvent): AdapterFact[] {
    if (this.lifetime.signal.aborted) {
      return [];
    }
    if (event.kind === "close") {
      if (this.children.size === 0 || this.hasLive) {
        return [];
      }
      this.lifetime.abort();
      const isComplete = Array.from(this.children.values()).every((c) => c.isComplete === true);
      return [source.fact("launcherClosed", { isComplete }, { evidence: "process" })];
    }
    const { process } = event;
    if (!isName(process)) {
      return [];
    }
    const child = this.children.get(process);
    if (event.kind === "start") {
      return this.start(source, event);
    }
    if (child === undefined) {
      return [];
    }
    const parents = [child.id];
    if (event.kind === "exit" && !child.hasExited && Number.isSafeInteger(event.code)) {
      child.hasExited = true;
      return [source.fact("processExited", { process, code: event.code }, { parents, evidence: "process" })];
    }
    if (event.kind === "output" && child.isComplete === undefined) {
      child.isComplete = event.isComplete;
      return [
        source.fact(
          "outputClosed",
          { process, isComplete: event.isComplete },
          { parents, evidence: "process" },
        ),
      ];
    }
    return [];
  }
}

export type { ProcessEvent };
export { Processes };

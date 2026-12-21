import type { CoreFact } from "./pipe-interfaces.types.ts";

type ProcessStart = Extract<CoreFact, { name: "processStarted" }>;
interface Child {
  start: ProcessStart;
  hasExited: boolean;
  isComplete?: boolean;
}
class Processes {
  readonly children: Map<string, Child> = new Map<string, Child>();
  closedBy: string | undefined;
  get isClosed(): boolean {
    return this.closedBy !== undefined;
  }
  get hasSurvivor(): boolean {
    return Array.from(this.children.values()).some((child) => !child.hasExited);
  }
  close(isComplete: boolean, id: string): void {
    const children = Array.from(this.children.values());
    if (
      children.length === 0 ||
      children.some((child) => !child.hasExited || child.isComplete === undefined)
    ) {
      throw new Error("launcher closed before exit and output");
    }
    if (isComplete !== children.every((child) => child.isComplete === true)) {
      throw new Error("false output completeness");
    }
    this.closedBy = id;
  }
  start(fact: ProcessStart): void {
    const key = fact.payload.process;
    const child = this.children.get(key);
    const { parent } = fact.payload;
    const owner = this.children.get(parent ?? "");
    if (
      child !== undefined ||
      (parent !== null && (owner === undefined || owner.hasExited || !fact.parents.includes(owner.start.id)))
    ) {
      throw new Error("invalid process identity or parent");
    }
    this.children.set(key, { start: fact, hasExited: false });
  }
  check(
    fact: Extract<CoreFact, { name: "processStarted" | "processExited" | "outputClosed" | "launcherClosed" }>,
  ): void {
    if (this.isClosed) {
      throw new Error("process after launcher closed");
    }
    if (fact.name === "launcherClosed") {
      this.close(fact.payload.isComplete, fact.id);
      return;
    }
    const key = fact.payload.process;
    const child = this.children.get(key);
    if (fact.name === "processStarted") {
      this.start(fact);
      return;
    }
    if (child === undefined || !fact.parents.includes(child.start.id)) {
      throw new Error("no matching process start");
    }
    if (fact.name === "processExited") {
      if (child.hasExited) {
        throw new Error("duplicate exit");
      }
      child.hasExited = true;
    } else {
      if (child.isComplete !== undefined) {
        throw new Error("duplicate output closure");
      }
      child.isComplete = fact.payload.isComplete;
    }
  }
}

export { Processes };

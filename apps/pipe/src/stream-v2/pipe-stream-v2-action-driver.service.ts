import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { ActionReceipt, PipeAction, TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { PipeControlCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { ActionDriver, ActionReply, DaemonBridge } from "../actions-v2/action-server.port.ts";
import type { DrainState } from "../actions-v2/drain-barriers.machine.ts";
import type { CurrentEntity } from "../actions-v2/pipe-capability.policy.ts";
import type { Insertion } from "../pipe/pipe-relay.types.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";

type DriverOutcome = Awaited<ReturnType<ActionDriver["actuate"]>>;
type ControlExecutor = Parameters<NonNullable<PipeRunDeps["runManagedControl"]>>[1];
type ManagedLine = Parameters<NonNullable<PipeRunDeps["putManagedLine"]>>[0];
type RelayInserter = (line: string, isCurrent?: () => boolean) => Promise<Insertion>;
interface LiveChild {
  readonly generation: number;
  signal(name: string): void;
}
interface Pending {
  readonly promptId?: string;
  execute(): Promise<DriverOutcome>;
  finish(receipt: ActionReply): void;
}
interface Destination {
  readonly source: string;
  readonly owner: string;
  readonly token: string;
  readonly daemon: DaemonBridge;
}

function controlFields(
  command: PipeControlCommand,
): Pick<PipeAction, "kind" | "class" | "payload" | "targetEntity"> {
  if (command.kind === "answerQuestion") {
    return {
      kind: "answer_question",
      class: "control",
      targetEntity: { kind: "prompt", id: command.toolUseId ?? command.id },
      payload: JSON.parse(JSON.stringify(command)),
    };
  }
  if (command.kind === "stopTask") {
    return { kind: "stop_task", class: "control", payload: { ...command } };
  }
  if (command.kind === "pipeSetModel" || command.kind === "desktopSetModel") {
    return { kind: "set_model", class: "ordinary", payload: { ...command, value: command.model } };
  }
  return { kind: "set_effort", class: "ordinary", payload: { ...command, value: command.effort } };
}

function insertionOutcome(result: Insertion): DriverOutcome {
  if (result === "written") {
    return { outcome: "applied" };
  }
  if (result === "uncertain") {
    return { outcome: "uncertain" };
  }
  if (typeof result === "object") {
    return { outcome: "refused", detail: result.handedBack };
  }
  return { outcome: "refused", detail: result };
}

/** Why a line is handed back while another action holds the lane. The daemon keeps it and offers it again. */
const BUSY = "something else this seat was asked for is still finishing";

function refusal(reply: ActionReply): string {
  if ("error" in reply && reply.error === "busy") {
    return BUSY;
  }
  if ("error" in reply) {
    return reply.error;
  }
  return reply.detail ?? reply.reason ?? reply.outcome;
}

function lineResult(reply: ActionReply): Insertion {
  if (!("error" in reply) && reply.outcome === "applied") {
    return "written";
  }
  if (!("error" in reply) && reply.outcome === "uncertain") {
    return "uncertain";
  }
  return { handedBack: refusal(reply) };
}

class StreamActionDriver implements ActionDriver {
  child: LiveChild | undefined;
  protocol: ActionDriver | undefined;
  native: { activity(): DrainState; holdsLane(action: PipeAction): boolean } | undefined;
  isRelayIdle: (() => boolean) | undefined;
  insert: RelayInserter | undefined;
  readonly pending = new Map<string, Pending>();
  generation = 1;

  entity(target: TargetEntity): CurrentEntity | undefined {
    if (this.protocol !== undefined) {
      return this.protocol.entity(target);
    }
    for (const pending of this.pending.values()) {
      if (target.kind === "prompt" && pending.promptId === target.id) {
        return { kind: "prompt", id: target.id, state: "open", promptType: "question" };
      }
    }
    return undefined;
  }

  holdsLane(action: PipeAction): boolean {
    return this.protocol?.holdsLane?.(action) ?? this.native?.holdsLane(action) ?? true;
  }

  asksNoSecret(prompt: string): boolean {
    return this.protocol?.asksNoSecret?.(prompt) === true;
  }

  activity(): DrainState {
    if (this.protocol !== undefined) {
      return this.protocol.activity();
    }
    if (this.child !== undefined && this.native !== undefined) {
      const native = this.native.activity();
      if (native.generation === this.generation) {
        return native;
      }
    }
    // Raw capture has no authoritative turn/descendant inventory.
    const { generation } = this;
    return { generation, active: [{ generation, kind: "deferred", id: "unobserved", phase: "open" }] };
  }

  async actuate(action: PipeAction): Promise<DriverOutcome> {
    const { child } = this;
    if (child === undefined || child.generation !== this.generation) {
      return { outcome: "refused", detail: "no active child" };
    }
    const pending = this.pending.get(action.id);
    if (pending !== undefined) {
      return await pending.execute();
    }
    if (this.protocol !== undefined) {
      return await this.protocol.actuate(action);
    }
    if (action.kind === "interrupt") {
      child.signal("SIGINT");
      return { outcome: "applied" };
    }
    const { payload } = action;
    if (action.kind !== "input" || !isJsonObjectValue(payload) || typeof payload.text !== "string") {
      return { outcome: "refused", detail: "expected raw input with text" };
    }
    if (this.insert === undefined) {
      return { outcome: "refused", detail: "child input is not ready" };
    }
    return this.insert(payload.text, () => this.child === child).then(insertionOutcome);
  }

  published(receipt: ActionReceipt): void {
    if (receipt.outcome !== "accepted" && receipt.outcome !== "uncertain") {
      this.pending.get(receipt.id)?.finish(receipt);
    }
  }

  async submit<T>(action: PipeAction, route: Destination, pending: Pending, done: Promise<T>): Promise<T> {
    if (this.pending.has(action.id)) {
      pending.finish({ error: "unavailable" });
      return await done;
    }
    this.pending.set(action.id, pending);
    try {
      const { token, daemon } = route;
      const request = { token, action };
      let reply: ActionReply;
      if (action.kind === "input") {
        reply = daemon.atBoundary(request);
      } else if (action.class === "ordinary") {
        reply = daemon.pipeInput(request);
      } else {
        reply = daemon.pipeControl(request);
      }
      if ("error" in reply || reply.outcome !== "accepted") {
        pending.finish(reply);
      }
      return await done;
    } finally {
      this.pending.delete(action.id);
    }
  }

  line(input: ManagedLine, destination: () => Destination): Promise<Insertion> {
    const { id, line, insert, isCurrent } = input;
    const route = destination();
    const action: PipeAction = {
      sender: route.owner,
      id,
      source: route.source,
      // The daemon retries a logical delivery ID across child changes. The
      // ledger binds the first physical dispatch to its actual generation.
      class: "ordinary",
      kind: "input",
      payload: { text: line },
    };
    // A delivery that already reached its owner is not new input. Match its
    // fingerprint before a switch can hand it back or a pinned child disappears.
    const { daemon, token } = route;
    const prior = daemon.pipeInput({ token, lookup: { sender: route.owner, id } });
    if (!("error" in prior)) {
      return Promise.resolve(lineResult(daemon.atBoundary({ token, action })));
    }
    if (prior.error !== "missing") {
      return Promise.resolve(lineResult(prior));
    }
    return insert(line, {
      isCurrent,
      admit: (write: () => Promise<Insertion>) => this.writeLine(action, destination(), { write }),
    });
  }

  writeLine(
    action: PipeAction,
    route: Destination,
    { write }: { write(): Promise<Insertion> },
  ): Promise<Insertion> {
    if (this.child === undefined) {
      return Promise.resolve("unwritten");
    }
    const done = Promise.withResolvers<Insertion>();
    return this.submit(
      action,
      route,
      {
        execute(): Promise<DriverOutcome> {
          return write().then(
            (result: Insertion): DriverOutcome => {
              done.resolve(result);
              return insertionOutcome(result);
            },
            (error: unknown): never => {
              done.resolve("uncertain");
              throw error;
            },
          );
        },
        finish(reply: ActionReply): void {
          done.resolve(lineResult(reply));
        },
      },
      done.promise,
    );
  }

  control(
    command: PipeControlCommand,
    runner: ControlExecutor,
    route: Destination,
  ): Promise<PipeControlOutcome> {
    const { id } = command;
    const done = Promise.withResolvers<PipeControlOutcome>();
    const action: PipeAction = {
      sender: route.owner,
      id,
      source: route.source,
      expectedGeneration: this.generation,
      ...controlFields(command),
    };
    return this.submit(
      action,
      route,
      {
        ...(action.targetEntity !== undefined && { promptId: action.targetEntity.id }),
        async execute(): Promise<DriverOutcome> {
          try {
            const result = await runner.execute(command);
            done.resolve(result);
            if (result.ok) {
              return { outcome: "applied" };
            }
            if (result.errorKind === "uncertain") {
              return { outcome: "uncertain" };
            }
            return { outcome: "refused", detail: result.reason };
          } catch (error) {
            done.resolve({ id, ok: false, reason: "control execution failed", errorKind: "uncertain" });
            throw error;
          }
        },
        finish(reply: ActionReply): void {
          if (!("error" in reply) && reply.outcome === "applied") {
            done.resolve({ id, ok: true });
          } else {
            done.resolve({ id, ok: false, reason: refusal(reply) });
          }
        },
      },
      done.promise,
    );
  }
}

export type { ControlExecutor, LiveChild, ManagedLine, RelayInserter };
export { StreamActionDriver };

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

function refusal(reply: ActionReply): string {
  if ("error" in reply) {
    return reply.error;
  }
  return reply.detail ?? reply.reason ?? reply.outcome;
}

class StreamActionDriver implements ActionDriver {
  child: LiveChild | undefined;
  protocol: ActionDriver | undefined;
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
    return this.protocol?.holdsLane?.(action) !== false;
  }

  activity(): DrainState {
    if (this.protocol !== undefined) {
      return this.protocol.activity();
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
      if (action.class === "ordinary") {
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

  line(input: ManagedLine, route: Destination): Promise<Insertion> {
    const { id, line, isCurrent } = input;
    const { insert, child } = this;
    const stillCurrent = (): boolean => child === this.child && isCurrent();
    if (insert === undefined || child === undefined) {
      return Promise.resolve("unwritten");
    }
    const done = Promise.withResolvers<Insertion>();
    const action: PipeAction = {
      sender: route.owner,
      id,
      source: route.source,
      expectedGeneration: this.generation,
      class: "ordinary",
      kind: "input",
      payload: { text: line },
    };
    return this.submit(
      action,
      route,
      {
        execute(): Promise<DriverOutcome> {
          return insert(line, stillCurrent).then(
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
          if (!("error" in reply) && reply.outcome === "applied") {
            done.resolve("written");
          } else if (!("error" in reply) && reply.outcome === "uncertain") {
            done.resolve("uncertain");
          } else {
            done.resolve({ handedBack: refusal(reply) });
          }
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

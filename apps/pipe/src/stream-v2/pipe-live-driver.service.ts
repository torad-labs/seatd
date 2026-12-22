import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { ActionDriver } from "../actions-v2/action-server.port.ts";
import type { RpcAdapter } from "../adapters-v2/acp/rpc-adapter.service.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import type { DriverAction, DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import { textReader } from "../adapters-v2/pipe-lines.policy.ts";
import type { RelaySink } from "../pipe/pipe-relay.types.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { DriverState } from "./pipe-driver-state.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

type Application = Awaited<ReturnType<ActionDriver["actuate"]>>;
function asRpc(adapter: PipeAdapter): adapter is RpcAdapter {
  return "process" in adapter && typeof adapter.process === "function";
}

function driverAction(action: PipeAction, generation: number, owner: string): DriverAction | undefined {
  const { sender, id, payload, kind, targetEntity } = action;
  if (!isJsonObjectValue(payload)) {
    return undefined;
  }
  let name = kind;
  let actor = sender;
  if (kind === "answer_prompt" || kind === "answer_question") {
    if (
      targetEntity?.id !== payload.prompt ||
      (kind === "answer_prompt" && payload.decision !== "allow" && payload.decision !== "deny")
    ) {
      return undefined;
    }
    // A delegated delivery carries the owner’s exact approval. The action and
    // its outcome still name the delegate who delivered that decision.
    actor = owner;
    name = "question";
    if (kind === "answer_prompt") {
      name = "permission";
    }
  } else if (
    kind === "permission" ||
    kind === "question" ||
    ((kind === "interrupt" || kind === "steer") &&
      targetEntity !== undefined &&
      (targetEntity.kind !== "turn" || targetEntity.id !== payload.turn))
  ) {
    return undefined;
  }
  return { actor, id, generation, name, payload, ...(sender !== actor && { deliveredBy: sender }) };
}

// Executable adapters may return entry evidence in the action reply itself,
// or leave an uncertain write for a later observation to confirm.
function trackable(action: PipeAction, result: DriverResult): boolean {
  if (result.outcome === "accepted") {
    return true;
  }
  if (action.kind !== "input" && action.kind !== "steer") {
    return false;
  }
  return (
    result.outcome === "uncertain" ||
    result.facts.some((fact) => fact.name === "input" && fact.payload.input === action.id)
  );
}

// Serialize individual adapter transitions, never whole turns. The output reader
// and socket share this lane, including the writes caused by a JSON-RPC response.
class LiveDriver extends DriverState implements ActionDriver {
  readonly adapter: PipeAdapter;
  readonly stream: PipeStreamV2Session;
  readonly input: RelaySink;
  readonly nativeLines = new Map<string, string>();
  readonly decoder = textReader();
  readonly encoder = new TextEncoder();
  readonly pid: string;
  readonly fail: (error: unknown) => void;
  readonly isManaged: boolean;
  /** Why the adapter reads the program no more. The program goes on, and its output is still recorded. */
  stopped: string | undefined;
  tail = Promise.resolve();
  constructor(
    adapter: PipeAdapter,
    stream: PipeStreamV2Session,
    options: { input: RelaySink; pid: number; isManaged: boolean; fail(error: unknown): void },
  ) {
    super(stream.actions, adapter.catalog.interfaces.includes("conversation@1"));
    this.adapter = adapter;
    this.stream = stream;
    this.input = options.input;
    this.pid = String(options.pid);
    this.fail = options.fail;
    this.isManaged = options.isManaged;
  }

  run<T>(step: () => Promise<T>): Promise<T> {
    const next = this.tail.then(step);
    this.tail = next.then(
      () => undefined,
      (error: unknown) => this.stop(error),
    );
    return next;
  }

  /**
   * The adapter cannot go on. A workflow has nothing left to act on, so its program ends. Any other program is no
   * worse for it and runs to its own end; whatever the adapter had open, the gap says nobody watched it close.
   */
  stop(error: unknown): void {
    if (this.stopped !== undefined) {
      return;
    }
    this.stopped = describeError(error);
    this.stream.publish(
      { kind: "gap", reason: "adapter-stopped", stream: "stdout", detail: this.stopped },
      { child: this.generation },
    );
    if (this.isManaged) {
      this.fail(error);
    }
  }

  publish(facts: readonly AdapterFact[]): void {
    if (!this.stream.publishAdapterFacts(facts, { child: this.generation })) {
      throw new Error("could not publish adapter evidence");
    }
    for (const fact of facts) {
      this.record(fact);
    }
  }

  async write(input: readonly string[]): Promise<void> {
    if (input.length > 0) {
      await this.input.write(this.encoder.encode(input.join("")));
    }
  }

  async apply(result: DriverResult): Promise<void> {
    if (result.outcome === "refused") {
      throw new Error("adapter refused protocol transition");
    }
    await this.write(result.input);
    this.report(result);
  }

  report(result: DriverResult): void {
    this.publish(result.facts);
    if (result.unread !== undefined) {
      this.stream.publish(
        { kind: "gap", reason: "unreadable", stream: "stdout", detail: result.unread },
        { child: this.generation },
      );
    }
  }

  initialize(): Promise<void> {
    return this.run(async () => {
      const initialized = await this.adapter.driver.initialize(this.generation);
      if (initialized.outcome !== "accepted") {
        throw new Error("adapter did not accept this generation");
      }
      await this.apply(initialized);
      if (asRpc(this.adapter)) {
        this.publish(
          this.adapter.process(this.generation, { kind: "start", process: this.pid, parent: null }),
        );
      } else {
        this.ready();
      }
    });
  }

  takeNative(action: PipeAction): string | undefined {
    if (action.kind !== "input" || action.sender !== this.actions.owner) {
      return undefined;
    }
    const line = this.nativeLines.get(action.id);
    this.nativeLines.delete(action.id);
    return line;
  }

  /** Why an action cannot be tried now, if it cannot. */
  unready(): string | undefined {
    if (this.actions.driver.child?.generation !== this.generation || !this.stream.canAdmitInput()) {
      return "the program takes no input now";
    }
    if (this.stopped !== undefined) {
      return `the adapter stopped: ${this.stopped}`;
    }
    return undefined;
  }

  actuate(action: PipeAction): Promise<Application> {
    return this.run(async (): Promise<Application> => {
      const request = driverAction(action, this.generation, this.actions.owner);
      const unready = this.unready();
      if (request === undefined || unready !== undefined) {
        return { outcome: "refused", detail: unready ?? "the action's payload or target does not fit it" };
      }
      let result: DriverResult;
      try {
        result = await this.adapter.driver.act(request);
      } catch (error) {
        this.stop(error);
        return { outcome: "refused", detail: describeError(error) };
      }
      if (result.outcome === "refused") {
        return { outcome: "refused", detail: result.reason ?? "driver refused action" };
      }
      return await this.deliver(action, result);
    });
  }

  /** Writes what an admitted action needs written, and says how far that settles it. */
  async deliver(action: PipeAction, result: DriverResult): Promise<Application> {
    const waitsForEvidence = trackable(action, result) && this.track(action);
    const native = this.takeNative(action);
    let { input } = result;
    if (native !== undefined) {
      input = [native];
    }
    try {
      await this.write(input);
    } catch (error) {
      // Some of it may have gone in, so nobody can say that it did not.
      return { outcome: "uncertain", detail: `the program did not take it all: ${describeError(error)}` };
    }
    this.report(result);
    if (result.outcome !== "accepted") {
      return { outcome: result.outcome };
    }
    if (waitsForEvidence || (result.input.length === 0 && result.facts.length === 0)) {
      return { outcome: "uncertain" };
    }
    return { outcome: "applied" };
  }

  receive(bytes?: Uint8Array): Promise<void> {
    return this.run(async () => {
      const chunk = this.decoder.decode(bytes, { stream: bytes !== undefined });
      if (this.stopped !== undefined) {
        return;
      }
      try {
        await this.apply(
          await this.adapter.driver.receive({
            generation: this.generation,
            chunk,
            isFinal: bytes === undefined,
          }),
        );
      } catch (error) {
        this.stop(error);
      }
    });
  }

  async endClientInput(): Promise<void> {
    // A client can send its entire script and EOF before the handshake.
    // Do not close the agent's input ahead of the last queued write.
    const done = Promise.withResolvers<void>();
    const check = (): void => {
      if (this.isReady && this.actions.receiver?.server.hasQueuedActions !== true) {
        done.resolve();
      }
    };
    const watch = this.stream.journal.subscribe(
      { kind: "after", cursorSeq: this.stream.journal.identity().lastSeq },
      {
        onFrame(frame: PipeStreamV2Frame): boolean {
          if (frame.kind === "closed") {
            done.resolve();
          } else {
            queueMicrotask(check);
          }
          return true;
        },
      },
    );
    check();
    try {
      await done.promise;
      await this.tail;
      await this.input.end();
    } finally {
      watch.unsubscribe();
    }
  }

  async finish(code: number): Promise<void> {
    await this.tail;
    if (asRpc(this.adapter) && this.stopped === undefined) {
      const isComplete = !this.stream.journal.health().hasGap;
      this.publish(this.adapter.process(this.generation, { kind: "exit", process: this.pid, code }));
      this.publish(this.adapter.process(this.generation, { kind: "output", process: this.pid, isComplete }));
      this.publish(this.adapter.process(this.generation, { kind: "close" }));
    }
  }
}

export { driverAction, LiveDriver };

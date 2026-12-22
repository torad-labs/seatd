import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { ActionDriver } from "../actions-v2/action-server.port.ts";
import type { RpcAdapter } from "../adapters-v2/acp/rpc-adapter.service.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import type { DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import { textReader } from "../adapters-v2/pipe-lines.policy.ts";
import type { RelaySink } from "../pipe/pipe-relay.types.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { driverAction, trackable } from "./pipe-driver-action.policy.ts";
import { DriverState } from "./pipe-driver-state.service.ts";
import { NativeLines } from "./pipe-native-lines.service.ts";
import { ProgramWriter } from "./pipe-program-writer.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

type Application = Awaited<ReturnType<ActionDriver["actuate"]>>;
function asRpc(adapter: PipeAdapter): adapter is RpcAdapter {
  return "process" in adapter && typeof adapter.process === "function";
}

// Serialize individual adapter transitions, never whole turns. The output reader and the socket share this lane. What
// a transition wants written goes to the program in the same order, but nobody in the lane waits for it: a program may
// want its output read before it reads any more input.
class LiveDriver extends DriverState implements ActionDriver {
  readonly adapter: PipeAdapter;
  readonly stream: PipeStreamV2Session;
  readonly nativeLines = new NativeLines();
  readonly decoder = textReader();
  readonly pid: string;
  readonly fail: (error: unknown) => void;
  readonly isManaged: boolean;
  /** Why the adapter reads the program no more. The program goes on, and its output is still recorded. */
  stopped: string | undefined;
  tail = Promise.resolve();
  readonly writer: ProgramWriter;
  /** Inputs the adapter took and has not handed to the program. */
  readonly undispatched = new Set<string>();
  constructor(
    adapter: PipeAdapter,
    stream: PipeStreamV2Session,
    options: { input: RelaySink; pid: number; isManaged: boolean; fail(error: unknown): void },
  ) {
    super(stream.actions, adapter.catalog.interfaces.includes("conversation@1"));
    this.adapter = adapter;
    this.stream = stream;
    this.writer = new ProgramWriter(options.input);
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
      return;
    }
    this.release();
  }

  /** Nothing waits any longer for what will not come: what is sent now is refused, with the reason. */
  release(): void {
    this.undispatched.clear();
    this.ready();
  }

  /** The program may be done with its input and still have much to say, so its output is read on. */
  unwritten(error: unknown): void {
    if (this.isManaged) {
      this.stop(error);
      return;
    }
    if (this.stopped === undefined) {
      this.stream.publish(
        { kind: "gap", reason: "dropped", stream: "stdin", detail: describeError(error) },
        { child: this.generation },
      );
      this.release();
    }
  }

  publish(facts: readonly AdapterFact[]): void {
    if (!this.stream.publishAdapterFacts(facts, { child: this.generation })) {
      throw new Error("could not publish adapter evidence");
    }
    for (const fact of facts) {
      this.record(fact);
      this.noteDispatch(fact);
    }
  }

  noteDispatch({ name, payload }: AdapterFact): void {
    if (name !== "input" || typeof payload.input !== "string") {
      return;
    }
    if (payload.status === "accepted" || payload.status === "requeued") {
      this.undispatched.add(payload.input);
    } else {
      this.undispatched.delete(payload.input);
    }
  }

  apply(result: DriverResult): void {
    if (result.outcome === "refused") {
      throw new Error("adapter refused protocol transition");
    }
    this.report(result);
    void this.writer.writeLines(result.input).catch((error: unknown) => this.unwritten(error));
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

  /** Starts the adapter. One that cannot is no reason to end a program that only it reads. */
  async initialize(): Promise<void> {
    try {
      await this.run(async () => {
        const initialized = await this.adapter.driver.initialize(this.generation);
        if (initialized.outcome !== "accepted") {
          throw new Error(initialized.reason ?? "adapter did not accept this generation");
        }
        this.apply(initialized);
        if (asRpc(this.adapter)) {
          this.publish(
            this.adapter.process(this.generation, { kind: "start", process: this.pid, parent: null }),
          );
        } else {
          this.ready();
        }
      });
    } catch (error) {
      this.stop(error);
      if (this.isManaged) {
        throw error;
      }
    }
  }

  /** Why an action cannot be tried now, if it cannot. */
  unready(): string | undefined {
    if (this.actions.driver.child?.generation !== this.generation || !this.stream.canAdmitInput()) {
      return "the program takes no input now";
    }
    if (this.stopped !== undefined) {
      return `the adapter stopped: ${this.stopped}`;
    }
    if (this.writer.isBroken) {
      return "the program reads no more input";
    }
    return undefined;
  }

  async actuate(action: PipeAction): Promise<Application> {
    const step = await this.run(() => this.act(action));
    if (step.written === undefined) {
      return step.outcome;
    }
    try {
      await step.written;
    } catch (error) {
      // Some of it may have gone in, so nobody can say that it did not.
      return { outcome: "uncertain", detail: `the program did not take it all: ${describeError(error)}` };
    }
    return step.outcome;
  }

  /** What an action comes to once what it needs written is, and that write, which is not waited for here. */
  async act(
    action: PipeAction,
  ): Promise<{ readonly outcome: Application; readonly written?: Promise<void> }> {
    const request = driverAction(action, this.generation, this.actions.owner);
    const unready = this.unready();
    if (request === undefined || unready !== undefined) {
      const detail = unready ?? "the action's payload or target does not fit it";
      return { outcome: { outcome: "refused", detail } };
    }
    let result: DriverResult;
    try {
      result = await this.adapter.driver.act(request);
    } catch (error) {
      this.stop(error);
      return { outcome: { outcome: "refused", detail: describeError(error) } };
    }
    if (result.outcome === "refused") {
      return { outcome: { outcome: "refused", detail: result.reason ?? "driver refused action" } };
    }
    const waitsForEvidence = trackable(action, result) && this.track(action);
    let native: Uint8Array | undefined;
    if (action.kind === "input" && action.sender === this.actions.owner) {
      native = this.nativeLines.take(action.id);
    }
    // The facts go first: the program may answer before the write is done, and its facts follow from these.
    this.report(result);
    let written: Promise<void>;
    if (native === undefined) {
      written = this.writer.writeLines(result.input);
    } else {
      written = this.writer.write(native);
    }
    if (result.outcome !== "accepted") {
      return { outcome: { outcome: result.outcome }, written };
    }
    if (waitsForEvidence || (result.input.length === 0 && result.facts.length === 0)) {
      return { outcome: { outcome: "uncertain" }, written };
    }
    return { outcome: { outcome: "applied" }, written };
  }

  receive(bytes?: Uint8Array): Promise<void> {
    return this.run(async () => {
      const chunk = this.decoder.decode(bytes, { stream: bytes !== undefined });
      if (this.stopped !== undefined) {
        return;
      }
      try {
        this.apply(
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
      const isSent = this.actions.receiver?.server.hasQueuedActions !== true && this.undispatched.size === 0;
      if (this.isReady && isSent) {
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
      await this.writer.end();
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

export { LiveDriver };

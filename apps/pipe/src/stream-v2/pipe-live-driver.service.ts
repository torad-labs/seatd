import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { ActionDriver } from "../actions-v2/action-server.port.ts";
import type { RpcAdapter } from "../adapters-v2/acp/rpc-adapter.service.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import type { DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import { textReader } from "../adapters-v2/pipe-lines.policy.ts";
import type { RelaySink } from "../pipe/pipe-relay.types.ts";
import { describeError, ProgramEnded } from "../pipe/pipe-relay-framing.policy.ts";
import { canJoin, driverAction, trackable } from "./pipe-driver-action.policy.ts";
import { DriverFacts } from "./pipe-driver-facts.service.ts";
import { Strand } from "./pipe-driver-strand.service.ts";
import { ProgramWriter } from "./pipe-program-writer.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

/** What is said of a failure goes into several records, and some programs say a great deal. */
const MAX_WORDS = 2000;
function wordsOf(error: unknown): string {
  return describeError(error).slice(0, MAX_WORDS);
}

type Application = Awaited<ReturnType<ActionDriver["actuate"]>>;
function asRpc(adapter: PipeAdapter): adapter is RpcAdapter {
  return "process" in adapter && typeof adapter.process === "function";
}

// Serialize individual adapter transitions, never whole turns. The output reader and the socket share this lane. What
// a transition wants written goes to the program in the same order, but nobody in the lane waits for it: a program may
// want its output read before it reads any more input.
class LiveDriver extends DriverFacts implements ActionDriver {
  readonly adapter: PipeAdapter;
  readonly decoder = textReader();
  readonly pid: string;
  readonly fail: (error: unknown) => void;
  /** Why the adapter reads the program no more. The program goes on, and its output is still recorded. */
  stopped: string | undefined;
  isRetired: boolean;
  /** Whether the program has closed its output, after which it answers nothing any more. */
  isOutputOver: boolean;
  readonly strand = new Strand((error: unknown) => this.stop(error));
  readonly writer: ProgramWriter;
  constructor(
    adapter: PipeAdapter,
    stream: PipeStreamV2Session,
    options: { input: RelaySink; pid: number; isManaged: boolean; fail(error: unknown): void },
  ) {
    super(stream, adapter.catalog, options.isManaged);
    this.adapter = adapter;
    this.isRetired = false;
    this.isOutputOver = false;
    this.writer = new ProgramWriter(options.input);
    this.pid = String(options.pid);
    this.fail = options.fail;
  }

  /**
   * The adapter cannot go on. A workflow has nothing left to act on, so its program ends. Any other program is no
   * worse for it and runs to its own end; whatever the adapter had open, the gap says nobody watched it close.
   */
  stop(error: unknown): void {
    if (this.stopped !== undefined) {
      return;
    }
    this.stopped = wordsOf(error);
    this.stream.publish(
      { kind: "gap", reason: "adapter-stopped", stream: "stdout", detail: this.stopped },
      { child: this.generation },
    );
    if (this.isManaged) {
      this.fail(error);
      return;
    }
    this.retire(`the adapter stopped: ${this.stopped}`);
  }

  /**
   * The program may be done with its input and still have much to say, so its output is read on. One that had ended
   * by then ran to its own end, and what came too late for it is missing from nothing.
   */
  unwritten(error: unknown): void {
    if (error instanceof Error && error.cause instanceof ProgramEnded) {
      return;
    }
    if (this.isManaged) {
      this.stop(error);
      return;
    }
    const detail = wordsOf(error);
    if (this.stopped === undefined && !this.isRetired) {
      this.stream.publish(
        { kind: "gap", reason: "dropped", stream: "stdin", detail },
        { child: this.generation },
      );
    }
    this.retire(detail);
  }

  /** Nothing can be asked of the program any more: whoever waits for that hears why, and so does whoever comes. */
  retire(reason: string): void {
    if (this.isRetired) {
      return;
    }
    this.isRetired = true;
    this.undispatched.clear();
    this.actions.receiver?.server.retire(reason);
    // What a native client wrote was never the adapter's to hold back.
    for (const [id, line] of this.lane.native) {
      this.lane.native.delete(id);
      void this.writer.pass(line).catch((error: unknown) => this.unwritten(error));
    }
    this.strand.onIdle?.();
  }

  holdsLane(action: PipeAction): boolean {
    return this.lane.isHeldBy(action);
  }

  apply(result: DriverResult): void {
    if (result.outcome === "refused") {
      throw new Error("adapter refused protocol transition");
    }
    const inputs = result.facts.flatMap(({ name, payload }) => {
      if (name === "input" && typeof payload.input === "string" && result.input.length > 0) {
        return [payload.input];
      }
      return [];
    });
    this.beginWrite(inputs);
    this.report(result);
    void this.writer.writeLines(result.input).then(
      () => this.endWrite(inputs, true),
      (error: unknown) => {
        this.endWrite(inputs, false);
        this.unwritten(error);
      },
    );
  }

  /** Starts the adapter. One that cannot is no reason to end a program that only it reads. */
  async initialize(): Promise<void> {
    try {
      await this.strand.run(async () => {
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
    const step = await this.strand.run(() => this.act(action));
    if (step.written === undefined) {
      return step.outcome;
    }
    try {
      await step.written;
      this.endWrite([action.id], true);
    } catch (error) {
      this.endWrite([action.id], false);
      this.unwritten(error);
      // Some of it may have gone in, so nobody can say that it did not.
      return { outcome: "uncertain", detail: `the program did not take it all: ${describeError(error)}` };
    }
    return step.outcome;
  }

  /** What an action comes to once what it needs written is, and that write, which is not waited for here. */
  async act(
    action: PipeAction,
  ): Promise<{ readonly outcome: Application; readonly written?: Promise<void> }> {
    const native = this.lane.takeNative(action);
    /** The adapter's no is not the program's: what a native client wrote goes in all the same. */
    const refuse = (detail: string): Awaited<ReturnType<LiveDriver["act"]>> => {
      if (native === undefined) {
        return { outcome: { outcome: "refused", detail } };
      }
      return { outcome: { outcome: "uncertain", detail }, written: this.writer.pass(native) };
    };
    const request = driverAction(action, this.generation, this.actions.owner);
    const unready = this.unready();
    if (request === undefined || unready !== undefined) {
      return refuse(unready ?? "the action's payload or target does not fit it");
    }
    if (!canJoin(request, this.adapter.catalog)) {
      return refuse("this program's adapter cannot add to a running turn");
    }
    let result: DriverResult;
    try {
      result = await this.adapter.driver.act(request);
    } catch (error) {
      this.stop(error);
      return refuse(wordsOf(error));
    }
    if (result.outcome === "refused") {
      return refuse(result.reason ?? "driver refused action");
    }
    const waitsForEvidence = trackable(action, result) && this.track(action);
    // The facts go first: the program may answer before the write is done, and its facts follow from these. What they
    // say of the action itself is not final before that.
    this.beginWrite([action.id]);
    this.report(result);
    let written: Promise<void>;
    if (native === undefined) {
      written = this.writer.writeLines(result.input);
    } else {
      written = this.writer.pass(native);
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
    return this.strand.run(async () => {
      this.isOutputOver = bytes === undefined;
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

  /** Whether the program has all its client sent, as far as it ever will. */
  hasAllInput(): boolean {
    if (this.isRetired || this.isOutputOver) {
      return true;
    }
    const isSent = this.actions.receiver?.server.hasQueuedActions !== true && this.undispatched.size === 0;
    // An agent behind a protocol hangs up at the end of its input, so it finishes its turn first.
    return this.isReady && isSent && !(asRpc(this.adapter) && this.hasOpenTurn);
  }

  /** Ends the program's input once it has all of it: a client may be gone before the program was even ready. */
  async endClientInput(): Promise<void> {
    const done = Promise.withResolvers<void>();
    this.strand.onIdle = (): void => {
      if (this.hasAllInput()) {
        done.resolve();
      }
    };
    await this.strand.run(() => {
      this.lane.isClientGone = true;
      this.actions.receiver?.server.resume();
      return Promise.resolve();
    });
    await done.promise;
    await this.writer.end();
  }

  async finish(code: number): Promise<void> {
    await this.strand.tail;
    if (asRpc(this.adapter) && this.stopped === undefined) {
      const isComplete = !this.stream.journal.health().hasGap;
      this.publish(this.adapter.process(this.generation, { kind: "exit", process: this.pid, code }));
      this.publish(this.adapter.process(this.generation, { kind: "output", process: this.pid, isComplete }));
      this.publish(this.adapter.process(this.generation, { kind: "close" }));
    }
  }
}

export { LiveDriver };

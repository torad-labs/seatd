import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Descriptor, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import type { PipeAdapter, ReadProgram } from "../adapters-v2/pipe-adapter.port.ts";
import type { DriverResult, ProgramOutput } from "../adapters-v2/pipe-adapter.types.ts";
import { diffFrameStreams } from "../pipe/pipe-protocol-corpus.policy.ts";
import { signalExitOf } from "../pipe/pipe-signals.policy.ts";
import { runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import { canJoin, driverAction, targetOf } from "./pipe-driver-action.policy.ts";

function equal(
  expected: readonly unknown[],
  actual: readonly unknown[],
  volatileKeys?: ReadonlySet<string>,
): void {
  const differences = diffFrameStreams(expected, actual, {
    ...(volatileKeys !== undefined && { volatileKeys }),
  });
  if (differences.length > 0) {
    throw new Error(
      `${differences.length} divergences, first at index ${differences[0]?.index}, expected ${expected.length} frames, replayed ${actual.length}`,
    );
  }
}
function eachRow<T>(rows: readonly T[], step: (row: T, index: number) => Promise<void>): Promise<void> {
  return runUntilDone(0, async (index) => {
    const row = rows[index];
    if (row === undefined) {
      return { kind: "done" };
    }
    await step(row, index);
    return { kind: "continue", next: index + 1 };
  });
}

type Frame = PipeStreamV2Frame;
type Action = Extract<Frame, { kind: "action" }>;

class Replay {
  readonly adapter: PipeAdapter;
  readonly owner: string;
  /** The number of each signal, by its name, on this host. */
  readonly signals: ReadonlyMap<string, number>;
  /** The program, where the adapter only reads it. */
  readonly program: ReadProgram | undefined;
  readonly decoders = {
    stdout: new TextDecoder("utf-8", { fatal: true }),
    stderr: new TextDecoder("utf-8", { fatal: true }),
  };
  readonly actions = new Map<string, Action>();
  readonly facts: AdapterFact[] = [];
  readonly expected: AdapterFact[] = [];
  constructor(adapter: PipeAdapter, owner: string, signals: ReadonlyMap<string, number>) {
    this.owner = owner;
    this.adapter = adapter;
    this.signals = signals;
    this.program = adapter.reader?.open(1);
  }
  async dispatch(admitted: Action | undefined): Promise<void> {
    if (admitted === undefined) {
      throw new Error("dispatch without admission");
    }
    const { action: kind, args: payload, actionId: id, sender, entity, source } = admitted;
    this.actions.delete(JSON.stringify([sender, id]));
    const request = driverAction(
      {
        kind,
        payload,
        id,
        sender,
        source,
        class: "ordinary",
        ...(entity !== undefined && { targetEntity: targetOf(kind, entity) }),
      },
      1,
      this.owner,
    );
    // One the live driver refused before its adapter was asked was never dispatched.
    if (request !== undefined && canJoin(request, this.adapter.catalog)) {
      this.facts.push(...(await this.adapter.driver.act(request)).facts);
    }
  }
  /** Gives the adapter what an output holds next, or its end. */
  async receive(stream: PipeStreamV2Descriptor, bytes?: Uint8Array): Promise<void> {
    const { facts } = await this.hear({
      generation: 1,
      chunk: this.decoders[stream].decode(bytes, { stream: bytes !== undefined }),
      stream,
      isFinal: bytes === undefined,
    });
    this.facts.push(...facts);
  }
  async hear(output: ProgramOutput): Promise<DriverResult> {
    if (this.program === undefined) {
      return await this.adapter.driver.receive(output);
    }
    return this.program.receiveNow(output);
  }
  async process(frame: Extract<Frame, { kind: "process" }>): Promise<void> {
    if (frame.coverage === "sampled" || frame.coverage === "events") {
      return;
    }
    const { adapter, program } = this;
    const pid = String(frame.pid);
    const code = frame.code ?? signalExitOf(this.signals, frame.signal ?? undefined);
    if (frame.event === "started") {
      this.facts.push(...(program?.started(pid, frame.at) ?? []));
    } else {
      if (adapter.reader?.shouldReadStderr === true) {
        await this.receive("stderr");
      }
      await this.receive("stdout");
      // Only a whole recording is replayed.
      this.facts.push(...(program?.ended({ at: frame.at, code, isComplete: true }) ?? []));
    }
    if (!("process" in adapter && typeof adapter.process === "function")) {
      return;
    }
    if (frame.event === "started") {
      this.facts.push(...adapter.process(1, { kind: "start", process: pid, parent: null }));
    } else {
      this.facts.push(...adapter.process(1, { kind: "exit", process: pid, code }));
      this.facts.push(...adapter.process(1, { kind: "output", process: pid, isComplete: true }));
      this.facts.push(...adapter.process(1, { kind: "close" }));
    }
  }
  async read(frame: Frame): Promise<void> {
    if (frame.child > 1) {
      throw new Error("replay requires one adapter generation");
    }
    if (frame.kind === "catalog" && frame.adapter !== this.adapter.catalog.adapter) {
      throw new Error("recording has a different adapter");
    }
    if (frame.kind === "action") {
      this.actions.set(JSON.stringify([frame.sender, frame.actionId]), frame);
    } else if (frame.kind === "outcome" && frame.status === "uncertain") {
      await this.dispatch(this.actions.get(JSON.stringify([frame.payload?.sender, frame.actionId])));
    } else if (frame.kind === "output") {
      if (frame.descriptor === "stdout" || this.adapter.reader?.shouldReadStderr === true) {
        await this.receive(frame.descriptor, decodeOutputFrameBytes(frame));
      }
    } else if (frame.kind === "fact") {
      this.expected.push(adapterFactFromFrame(frame));
    } else if (frame.kind === "process") {
      await this.process(frame);
    } else if (frame.kind === "closed") {
      this.facts.push(...(this.program?.closed(true).facts ?? []));
    }
  }
  async replay(frames: readonly Frame[]): Promise<readonly AdapterFact[]> {
    this.facts.push(...(await this.adapter.driver.initialize(1)).facts);
    await eachRow(frames, (frame) => this.read(frame));
    equal(this.expected, this.facts);
    return this.facts;
  }
}

export { eachRow, equal, Replay };

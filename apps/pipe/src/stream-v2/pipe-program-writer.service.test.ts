import { expect, test } from "bun:test";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { RelaySink } from "../pipe/pipe-relay.types.ts";
import { InputLane } from "./pipe-input-lane.service.ts";
import { ProgramWriter } from "./pipe-program-writer.service.ts";

const TOO_MUCH = 67_108_865;
const encoder = new TextEncoder();

/** A program's end of the pipe. It takes nothing more once it is closed. */
class Program implements RelaySink {
  got = "";
  isOver: boolean;
  isClosed: boolean;
  constructor() {
    this.isOver = false;
    this.isClosed = false;
  }
  write(bytes: Uint8Array): Promise<void> {
    if (this.isClosed) {
      return Promise.reject(new Error("EPIPE"));
    }
    this.got += new TextDecoder().decode(bytes);
    return Promise.resolve();
  }
  end(): void {
    this.isOver = true;
  }
}

function open(): { readonly program: Program; readonly writer: ProgramWriter } {
  const program = new Program();
  return { program, writer: new ProgramWriter(program) };
}

function wordsOf(work: Promise<void>): Promise<string> {
  return work.then(() => "written", String);
}

test("a line that comes in pieces stays whole, and too much from others in the meantime costs only that", async () => {
  const { program, writer } = open();
  const line = writer.openLine();
  await line.write(encoder.encode("one "));
  const waiting = writer.writeLines(["taken\n"]);
  expect(await wordsOf(writer.write(new Uint8Array(TOO_MUCH)))).toContain("does not read its input");
  expect(await wordsOf(writer.writeLines(["late\n"]))).toContain("does not read its input");
  const native = writer.pass(encoder.encode("native\n"));
  await line.write(encoder.encode("line\n"));
  line.end();
  await Promise.all([waiting, native, writer.end()]);
  expect(program).toMatchObject({ got: "one line\ntaken\nnative\n", isOver: true });
});

test("a program that closed its input ends the wait of everybody who writes to it", async () => {
  const { program, writer } = open();
  await writer.writeLines(["one\n"]);
  program.isClosed = true;
  const failed = [writer.writeLines(["two\n"]), writer.pass(encoder.encode("three\n"))].map(wordsOf);
  expect(await Promise.all(failed)).toEqual(failed.map(() => "Error: the program reads no more input"));
  expect(writer.isClosed).toBe(true);
  await writer.end();
  expect(program).toMatchObject({ got: "one\n", isOver: false });
});

test("a native message goes in once, whatever waits before its action", () => {
  const lane = new InputLane("host");
  const action = { sender: "host", id: "a", kind: "input", class: "ordinary" } as const;
  const input: PipeAction = { ...action, source: "s", expectedGeneration: 1, payload: {} };
  const setting: PipeAction = { ...input, id: "b", kind: "set_model" };
  expect(lane.isHeldBy(input)).toBe(true);
  lane.isNative = true;
  lane.native.set("a", encoder.encode("text"));
  expect(lane.overtake("a")).toEqual(encoder.encode("text"));
  expect(lane.takeNative(input)).toHaveLength(0);
  expect(lane.overtake("a")).toBeUndefined();
  // A setting is waited for even when the client is gone: what comes after is meant for it.
  lane.isClientGone = true;
  expect([lane.isHeldBy(input), lane.isHeldBy(setting)]).toEqual([false, true]);
});

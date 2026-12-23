import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { PipeEventDecoder, type PipeEventStream } from "@seatd/protocol/pipe-events";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { submitInput } from "./_stream-v2-input.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const EXIT = 7;
const BINARY = Uint8Array.fromBase64("AP+AAQ==");
const PROGRAM = `printf '%s\\n' "$${SEATD_VARIABLE.pipeParentSource.current}"; /bin/cat; printf '\\000\\377\\200\\001' >&2; exit ${EXIT}`;

interface Result {
  readonly code: number;
  readonly subscribed: number;
  readonly header: Uint8Array;
  readonly echoed: Uint8Array;
  readonly wire: Uint8Array;
  readonly receipt: JsonValue | undefined;
  readonly frames: readonly PipeStreamV2Frame[];
}

function joined(chunks: Uint8Array[]): Uint8Array {
  return new Uint8Array(Bun.concatArrayBuffers(chunks));
}

async function firstBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (first.done) {
    throw new Error("expected child or subscriber output");
  }
  return first.value;
}

async function run(isRecorded: boolean): Promise<Result> {
  const root = (await Bun.$`mktemp -d ${await realPathOf("/tmp")}/pc-XXXXXX`.text()).trim();
  const registry = `${root}/.seatd-pipes`;
  if (!isRecorded) {
    await Bun.write(registry, "not a directory");
  }
  const env: Record<string, string> = {};
  env.HOME = root;
  env.PATH = "/usr/bin:/bin";
  const path = `${root}/events`;
  const args = [process.execPath, ENTRY, "--root", root, "--events", path, "--", "/bin/sh", "-c", PROGRAM];
  const launcher = Bun.spawn(args, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let reader: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
  try {
    const header = await firstBytes(launcher.stdout);
    const directory = `${registry}/${new TextDecoder().decode(header).trim()}`;
    reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const first = await firstBytes(reader.stdout);
    const tail = Array.fromAsync(reader.stdout);
    const echoes: Uint8Array[] = [];
    let receipt: JsonValue | undefined;
    if (isRecorded) {
      receipt = await submitInput(directory, "injected");
      echoes.push(await firstBytes(launcher.stdout));
    }
    launcher.stdin.write(BINARY);
    await launcher.stdin.end();
    const echoed = joined([...echoes, ...(await Array.fromAsync(launcher.stdout))]);
    const code = await launcher.exited;
    const subscribed = await reader.exited;
    const wire = joined([first, ...(await tail)]);
    let frames: readonly PipeStreamV2Frame[] = [];
    if (isRecorded) {
      frames = openPipeJournalReader(directory).reader.after(0);
    }
    return { code, subscribed, header, echoed, wire, receipt, frames };
  } finally {
    reader?.kill();
    launcher.kill();
    await Bun.$`rm -r ${root}`.quiet();
  }
}

test.each([true, false])(
  "--events observes the actual child and its writer, journal available: %p",
  async (isRecorded) => {
    const { wire, header, code, subscribed, echoed, receipt, frames } = await run(isRecorded);
    expect(code).toBe(EXIT);
    expect(subscribed).toBe(0);
    expect(header.length > 1).toBe(isRecorded);
    let stdin: Uint8Array = BINARY;
    if (isRecorded) {
      stdin = joined([new TextEncoder().encode("injected\n"), BINARY]);
    }
    const stdout = joined([header, stdin]);
    expect(echoed).toEqual(stdin);
    const decoder = new PipeEventDecoder();
    const { events, failure } = decoder.push(wire);
    expect(failure).toBeUndefined();
    expect(decoder.finish()).toMatchObject({
      isClosed: true,
      omittedPrefixCount: 0,
      hasIncompleteStream: false,
    });
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    const [first] = events;
    if (first?.kind !== "started") {
      throw new Error("expected the child's start");
    }
    expect(events.filter((event) => event.kind !== "data")).toMatchObject([
      { kind: "started", child: 1 },
      { kind: "exited", child: 1, code: EXIT, signal: null },
      { kind: "closed", code: EXIT },
    ]);
    const bytes = (stream: PipeEventStream): Uint8Array =>
      joined(
        events.flatMap((event) => {
          if (event.kind === "data" && event.stream === stream) {
            return [Uint8Array.fromBase64(event.base64)];
          }
          return [];
        }),
      );
    expect(bytes("stdin")).toEqual(stdin);
    expect(bytes("stdout")).toEqual(stdout);
    expect(bytes("stderr")).toEqual(BINARY);
    if (!isRecorded) {
      return;
    }
    expect(receipt).toMatchObject({ outcome: "accepted" });
    const { pid } = first;
    expect(frames.filter((frame) => frame.kind === "process" && frame.coverage === "partial")).toMatchObject([
      { event: "started", child: 1, pid },
      { event: "exited", child: 1, pid, code: EXIT },
    ]);
    expect(outputOf(frames, "stdout")).toEqual(stdout);
    expect(outputOf(frames, "stderr")).toEqual(BINARY);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT });
  },
);

function outputOf(frames: readonly PipeStreamV2Frame[], stream: "stdout" | "stderr"): Uint8Array {
  return joined(
    frames.flatMap((frame) => {
      if (frame.kind === "output" && frame.descriptor === stream) {
        return [decodeOutputFrameBytes(frame)];
      }
      return [];
    }),
  );
}

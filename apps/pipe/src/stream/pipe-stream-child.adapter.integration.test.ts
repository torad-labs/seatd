import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { PipeEventDecoder, type PipeEventStream } from "@seatd/protocol/pipe-events";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { firstChunk } from "../pipe/_pipe-launcher-scene.adapter.ts";
import { outputBytesOf } from "./_recorded-output.ts";
import { submitInput } from "./_stream-input.ts";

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
    const header = await firstChunk(launcher.stdout);
    const directory = `${registry}/${new TextDecoder().decode(header).trim()}`;
    reader = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const first = await firstChunk(reader.stdout);
    const tail = Array.fromAsync(reader.stdout);
    const echoes: Uint8Array[] = [];
    let receipt: JsonValue | undefined;
    if (isRecorded) {
      receipt = await submitInput(directory, "injected");
      echoes.push(await firstChunk(launcher.stdout));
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
    expect(outputBytesOf(frames, "stdout")).toEqual(stdout);
    expect(outputBytesOf(frames, "stderr")).toEqual(BINARY);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT });
  },
);

const COLS = 112;
const ROWS = 35;

test("--tty runs the program on a terminal the launcher holds, and its journal says so", async () => {
  const root = (await Bun.$`mktemp -d ${await realPathOf("/tmp")}/pc-XXXXXX`.text()).trim();
  const directory = `${root}/journal`;
  const env: Record<string, string> = {};
  env.HOME = root;
  env.PATH = "/usr/bin:/bin";
  const script = `test -t 0 && test -t 1 && test -t 2 && stty size; exit ${EXIT}`;
  const size = `${COLS}x${ROWS}`;
  const args = ["--root", root, "--tty-size", size, "--stream-v2", directory, "--", "/bin/sh", "-c", script];
  // Its input stays open: the end of it would be typed to the program.
  const launcher = Bun.spawn([process.execPath, ENTRY, ...args], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const written = joined(await Array.fromAsync(launcher.stdout));
    expect(await launcher.exited).toBe(EXIT);
    expect(new TextDecoder().decode(written)).toBe(`${ROWS} ${COLS}\r\n`);

    const frames = openPipeJournalReader(directory).reader.after(0);
    const terminal = { cols: COLS, rows: ROWS };
    expect(frames.filter((frame) => frame.kind === "process" && frame.coverage === "partial")).toMatchObject([
      { event: "started", child: 1, terminal },
      { event: "exited", child: 1, code: EXIT, terminal },
    ]);
    // One terminal is one stream: what the program wrote to either descriptor is its stdout, and no stderr is recorded.
    expect(outputBytesOf(frames, "stdout")).toEqual(written);
    expect(outputBytesOf(frames, "stderr")).toEqual(new Uint8Array(0));
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT });
  } finally {
    launcher.kill();
    await Bun.$`rm -r ${root}`.quiet();
  }
});

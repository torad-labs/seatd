import { expect, test } from "bun:test";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Descriptor, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const OVERSIZE_BYTES = 20_000;
const EXPECTED_EXIT = 3;
const SEQ_THREE = 3;
const PROMPT_DELAY_SEC = "0.35";
const textEncoder = new TextEncoder();

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  env.PATH = "/usr/bin:/bin";
  return env;
}

function collectOutputBytes(
  frames: readonly PipeStreamV2Frame[],
  descriptor: PipeStreamV2Descriptor,
): Uint8Array {
  const pieces = frames.flatMap((frame) => {
    if (frame.kind === "output" && frame.descriptor === descriptor) {
      return [decodeOutputFrameBytes(frame)];
    }
    return [];
  });
  return new Uint8Array(Bun.concatArrayBuffers(pieces));
}

function parseNdjsonLines(text: string): readonly PipeStreamV2Frame[] {
  return text
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: PipeStreamV2Frame = JSON.parse(line);
      return parsed;
    });
}

async function firstChunk(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (first.done) {
    throw new Error("stream ended before the first write");
  }
  return first.value;
}

function removeTree(path: string): void {
  Bun.spawnSync(["rm", "-rf", path]);
}

async function runReadV2(
  dir: string,
  extraArgs: readonly string[],
): Promise<{
  readonly text: string;
  readonly code: number;
}> {
  const proc = Bun.spawn([process.execPath, ENTRY, "--read-v2", dir, ...extraArgs], {
    env: baseEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { text, code };
}

function summarizeCapturedFrames(frames: readonly PipeStreamV2Frame[]): {
  readonly hasPasswordPrompt: boolean;
  readonly hasBinaryFrame: boolean;
  readonly hasOversizeSplit: boolean;
  readonly hasCatalog: boolean;
  readonly hasStarted: boolean;
  readonly hasExpectedExit: boolean;
} {
  const stdoutFrames = frames.filter(
    (frame): frame is Extract<PipeStreamV2Frame, { readonly kind: "output" }> =>
      frame.kind === "output" && frame.descriptor === "stdout",
  );
  return {
    hasPasswordPrompt: stdoutFrames.some(
      (frame) => frame.partial === true && "text" in frame && frame.text === "Password: ",
    ),
    hasBinaryFrame: stdoutFrames.some((frame) => "base64" in frame),
    hasOversizeSplit: stdoutFrames.some(
      (frame) => frame.partial === true && "text" in frame && frame.text.startsWith("AAA"),
    ),
    hasCatalog: frames.some((frame) => frame.kind === "catalog"),
    hasStarted: frames.some((frame) => frame.kind === "process" && frame.event === "started"),
    hasExpectedExit: frames.some(
      (frame) => frame.kind === "process" && frame.event === "exited" && frame.code === EXPECTED_EXIT,
    ),
  };
}

const FAST = [
  'printf "10%%\\r50%%\\r100%%\\n"',
  `head -c ${OVERSIZE_BYTES} /dev/zero | tr "\\000" "A"; printf "\\n"`,
  'printf "\\377\\376\\000bin\\n"',
  `printf "Password: "; sleep ${PROMPT_DELAY_SEC}; printf "secret\\n"`,
  'printf "err-tail" >&2',
  `exit ${EXPECTED_EXIT}`,
].join("; ");

test("seatd-pipe --stream-v2 fast-exiting command is discoverable after exit with byte-exact lossless framing", async () => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-fast-${crypto.randomUUID()}`;
  try {
    const launcher = Bun.spawn(
      [process.execPath, ENTRY, "--root", `${dir}-absent`, "--stream-v2", dir, "--", "/bin/sh", "-c", FAST],
      { env: baseEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const [rawStdout, rawStderrText, exitCode] = await Promise.all([
      new Response(launcher.stdout).bytes(),
      new Response(launcher.stderr).text(),
      launcher.exited,
    ]);
    expect(exitCode).toBe(EXPECTED_EXIT);
    expect(rawStderrText).toEndWith("err-tail");

    const after = await runReadV2(dir, ["--after", "0"]);
    expect(after.code).toBe(0);
    const frames = parseNdjsonLines(after.text);
    expect(frames.find((frame) => frame.kind === "process")).toMatchObject({ coverage: "partial" });
    expect(collectOutputBytes(frames, "stdout")).toEqual(rawStdout);
    expect(collectOutputBytes(frames, "stderr")).toEqual(textEncoder.encode("err-tail"));
    expect(summarizeCapturedFrames(frames)).toEqual({
      hasPasswordPrompt: true,
      hasBinaryFrame: true,
      hasOversizeSplit: true,
      hasCatalog: true,
      hasStarted: true,
      hasExpectedExit: true,
    });
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXPECTED_EXIT, sealed: true });

    const range = await runReadV2(dir, ["--range", "1:2"]);
    expect(range.code).toBe(0);
    expect(parseNdjsonLines(range.text).map((frame) => frame.seq)).toEqual([1, 2]);

    const snap = await runReadV2(dir, ["--snapshot", "2"]);
    expect(snap.code).toBe(0);
    const snapLines = snap.text.trim().split("\n");
    const firstLine: { readonly kind: string; readonly snapshot: { readonly atSeq: number } } = JSON.parse(
      snapLines[0] ?? "{}",
    );
    expect(firstLine.kind).toBe("snapshot");
    expect(firstLine.snapshot.atSeq).toBe(2);
    expect(parseNdjsonLines(snapLines.slice(1).join("\n"))[0]?.seq).toBe(SEQ_THREE);
    expect(openPipeJournalReader(dir).reader.identity().isSealed).toBe(true);
  } finally {
    removeTree(dir);
  }
});

test("seatd-pipe --read-v2 live late subscription receives historical catch-up and live frames through sealed closed", async () => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-live-${crypto.randomUUID()}`;
  const script = 'printf "before\\n"; sleep 0.3; printf "after\\n"';
  try {
    const launcher = Bun.spawn(
      [process.execPath, ENTRY, "--root", `${dir}-absent`, "--stream-v2", dir, "--", "/bin/sh", "-c", script],
      { env: baseEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const first = await firstChunk(launcher.stdout);
    expect(new TextDecoder().decode(first)).toBe("before\n");

    const reader = Bun.spawn([process.execPath, ENTRY, "--read-v2", dir, "--after", "0"], {
      env: baseEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [readerText, readerCode, launcherRestChunks, launcherCode] = await Promise.all([
      new Response(reader.stdout).text(),
      reader.exited,
      Array.fromAsync(launcher.stdout),
      launcher.exited,
    ]);
    expect(new TextDecoder().decode(Bun.concatArrayBuffers(launcherRestChunks))).toBe("after\n");
    expect(launcherCode).toBe(0);
    expect(readerCode).toBe(0);
    const frames = parseNdjsonLines(readerText);
    expect(new TextDecoder().decode(collectOutputBytes(frames, "stdout"))).toBe("before\nafter\n");
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: 0, sealed: true });
  } finally {
    removeTree(dir);
  }
});

async function submitSocketAction(socketPath: string, payload: JsonValue): Promise<JsonValue> {
  const encoded = encodeFrame(payload);
  if (!encoded.ok) {
    throw new Error("failed to encode action frame");
  }
  const reply = Promise.withResolvers<JsonValue>();
  const decoder = new FrameDecoder({ maxFramesPerPush: 1 });
  await Bun.connect({
    unix: socketPath,
    socket: {
      open(socket: Bun.Socket): void {
        socket.write(encoded.value);
      },
      data(_socket: Bun.Socket, chunk: Uint8Array): void {
        const [first] = decoder.push(chunk).frames;
        if (first?.kind === "payload") {
          reply.resolve(first.payload);
        }
      },
      close(): void {
        reply.reject(new Error("no action receipt"));
      },
      error(_socket: Bun.Socket, error: Error): void {
        reply.reject(error);
      },
    },
  });
  return await reply.promise;
}

test("seatd-pipe --stream-v2 routes managed actions over actions.sock into the child and durable journal", async () => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-act-${crypto.randomUUID()}`;
  const script = 'printf "ready\\n"; IFS= read -r line; printf "got:%s\\n" "$line"';
  try {
    const launcher = Bun.spawn(
      [process.execPath, ENTRY, "--root", `${dir}-absent`, "--stream-v2", dir, "--", "/bin/sh", "-c", script],
      { env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    const readyReader = launcher.stdout.getReader();
    const first = await readyReader.read();
    expect(new TextDecoder().decode(first.value)).toBe("ready\n");

    const token = (await Bun.file(`${dir}/owner.token`).text()).trim();
    const identity: { readonly source: string } = await Bun.file(`${dir}/identity.json`).json();
    const receipt = await submitSocketAction(`${dir}/actions.sock`, {
      token,
      action: {
        sender: "host",
        id: "act-sock-1",
        source: identity.source,
        expectedGeneration: 1,
        class: "ordinary",
        kind: "input",
        payload: { text: "via-action-socket" },
      },
    });
    expect(receipt).toMatchObject({ id: "act-sock-1", outcome: "accepted" });

    const second = await readyReader.read();
    await launcher.stdin.end();
    readyReader.releaseLock();
    expect(new TextDecoder().decode(second.value)).toBe("got:via-action-socket\n");
    expect(await launcher.exited).toBe(0);

    const after = await runReadV2(dir, ["--after", "0"]);
    const frames = parseNdjsonLines(after.text);
    expect(frames.some((frame) => frame.kind === "action" && frame.actionId === "act-sock-1")).toBe(true);
    expect(
      frames.some(
        (frame) => frame.kind === "outcome" && frame.actionId === "act-sock-1" && frame.status === "applied",
      ),
    ).toBe(true);
  } finally {
    removeTree(dir);
  }
});

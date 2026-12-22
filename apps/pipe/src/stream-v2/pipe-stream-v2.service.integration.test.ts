import { expect, test } from "bun:test";
import { decodeOutputFrameBytes, MAX_PIPE_V2_LINE_BYTES } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Descriptor, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { until } from "../adapters/host-files/_wait-for-file.ts";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { type Answer, scriptedDaemon } from "../pipe/_pipe-scripted-daemon.ts";
import { submitInput } from "./_stream-v2-input.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const OVERSIZE_BYTES = 20_000;
const EXPECTED_EXIT = 3;
const SEQ_THREE = 3;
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
  'printf "Password: "; IFS= read -r answer; printf "%s\\n" "$answer"',
  'printf "err-tail" >&2',
  `exit ${EXPECTED_EXIT}`,
].join("; ");

async function answerPrompt(
  dir: string,
  launcher: Bun.Subprocess<"pipe", "pipe", "pipe">,
): Promise<Uint8Array> {
  // The file can exist before its first frame. Capture precedes forwarding, so
  // the first forwarded bytes establish that the child has started in the journal.
  const first = await firstChunk(launcher.stdout);
  const rest = Array.fromAsync(launcher.stdout);
  await until(
    `${dir}/journal.ndjson`,
    () => summarizeCapturedFrames(openPipeJournalReader(dir).reader.after(0)).hasPasswordPrompt,
    { exited: launcher.exited },
  );
  launcher.stdin.write("secret\n");
  await launcher.stdin.end();
  return new Uint8Array(Bun.concatArrayBuffers([first, ...(await rest)]));
}

test("seatd-pipe --stream-v2 fast-exiting command is discoverable after exit with byte-exact lossless framing", async () => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-fast-${crypto.randomUUID()}`;
  const launcher = Bun.spawn(
    [process.execPath, ENTRY, "--root", `${dir}-absent`, "--stream-v2", dir, "--", "/bin/sh", "-c", FAST],
    { env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    const [rawStdout, rawStderrText, exitCode] = await Promise.all([
      answerPrompt(dir, launcher),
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
    launcher.kill();
    await launcher.exited;
    removeTree(dir);
  }
});

test("seatd-pipe --read-v2 live late subscription receives historical catch-up and live frames through sealed closed", async () => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-live-${crypto.randomUUID()}`;
  const script = 'printf "before\\n"; IFS= read -r line; printf "%s\\n" "$line"';
  const launcher = Bun.spawn(
    [process.execPath, ENTRY, "--root", `${dir}-absent`, "--stream-v2", dir, "--", "/bin/sh", "-c", script],
    { env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    const first = await firstChunk(launcher.stdout);
    expect(new TextDecoder().decode(first)).toBe("before\n");

    const reader = Bun.spawn([process.execPath, ENTRY, "--read-v2", dir, "--after", "0"], {
      env: baseEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // Do not let the child finish until the late subscriber has actually started catching up.
    const history = await firstChunk(reader.stdout);
    launcher.stdin.write("after\n");
    await launcher.stdin.end();
    const [tail, readerCode, launcherRestChunks, launcherCode] = await Promise.all([
      Array.fromAsync(reader.stdout),
      reader.exited,
      Array.fromAsync(launcher.stdout),
      launcher.exited,
    ]);
    expect(new TextDecoder().decode(Bun.concatArrayBuffers(launcherRestChunks))).toBe("after\n");
    expect(launcherCode).toBe(0);
    expect(readerCode).toBe(0);
    const readerText = new TextDecoder().decode(Bun.concatArrayBuffers([history, ...tail]));
    const frames = parseNdjsonLines(readerText);
    expect(new TextDecoder().decode(collectOutputBytes(frames, "stdout"))).toBe("before\nafter\n");
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: 0, sealed: true });
  } finally {
    launcher.kill();
    await launcher.exited;
    removeTree(dir);
  }
});

test("a standalone socket action waits for the caller's partial line", async () => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-boundary-${crypto.randomUUID()}`;
  const launcher = Bun.spawn(
    [process.execPath, ENTRY, "--root", `${dir}-absent`, "--stream-v2", dir, "--", "/bin/cat"],
    { env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    launcher.stdin.write("half");
    await launcher.stdin.flush();
    const decoder = new TextDecoder();
    expect(decoder.decode(await firstChunk(launcher.stdout))).toBe("half");
    expect(await submitInput(dir, "message")).toMatchObject({ outcome: "accepted" });
    launcher.stdin.write(" line\n");
    await launcher.stdin.end();
    const rest = await Array.fromAsync(launcher.stdout);
    expect(decoder.decode(Bun.concatArrayBuffers(rest))).toBe(" line\nmessage\n");
    expect(await launcher.exited).toBe(0);
  } finally {
    launcher.kill();
    removeTree(dir);
  }
});

test.each([false, true])("socket input without caller bytes, registered: %p", async (registered) => {
  const dir = `${await realPathOf("/tmp")}/pipe-v2-act-${crypto.randomUUID()}`;
  const argv = ["/bin/sh", "-c", 'printf "ready\\n"; IFS= read -r line; printf "got:%s\\n" "$line"; cat'];
  const daemon = await scriptedDaemon((verb: string): Answer => {
    if (verb === "pipeSpawn") {
      return { ok: true, result: { seat: "host", token: "fixture", argv, env: baseEnv() } };
    }
    if (verb === "pipeInput") {
      return "hold";
    }
    return { ok: true, result: {} };
  });
  let root = `${dir}-absent`;
  if (registered) {
    ({ root } = daemon);
  }
  try {
    const launcher = Bun.spawn([process.execPath, ENTRY, "--root", root, "--stream-v2", dir, "--", ...argv], {
      env: baseEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(new TextDecoder().decode(await firstChunk(launcher.stdout))).toBe("ready\n");

    expect(await submitInput(dir, "x".repeat(MAX_PIPE_V2_LINE_BYTES))).toEqual({ error: "invalid" });
    // The rejected payload must not reserve its sender/id or kill the receiver.
    const receipt = await submitInput(dir, "via-action-socket");
    expect(receipt).toMatchObject({ id: "act-sock-1", outcome: "accepted" });

    const response = await firstChunk(launcher.stdout);
    await launcher.stdin.end();
    expect(new TextDecoder().decode(response)).toBe("got:via-action-socket\n");
    expect(await Array.fromAsync(launcher.stdout)).toEqual([]);
    expect(daemon.heard.includes("pipeReport:started")).toBe(registered);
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
    daemon.end();
    removeTree(dir);
  }
});

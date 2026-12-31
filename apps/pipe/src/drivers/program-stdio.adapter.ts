import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { programInput } from "@seatd/protocol/program-stdio";
import { envDenylistOf } from "@seatd/protocol/seatd-environment";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { hostLinuxPid, hostSignals } from "../composition/platform.ts";
import { framed, Lines, recordOf } from "./pipe-lines.policy.ts";

const CLIENT = "PROGRAM_CLIENT";
const SNAPSHOT = "PROGRAM_SNAPSHOT";
const MAX_RESULT_BYTES = 65_536;

async function* operations(stream: ReadableStream<Uint8Array> = Bun.stdin.stream()): AsyncGenerator<string> {
  const lines = new Lines();
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    yield* lines.push(decoder.decode(chunk, { stream: true }));
  }
  yield* lines.push(decoder.decode(), true);
}

interface CapturedOutput {
  chunks: Uint8Array[];
  size: number;
  outputDigest: string;
}

async function readOutput(stream: AsyncIterable<Uint8Array>): Promise<CapturedOutput> {
  const digest = new Bun.CryptoHasher("sha256");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    digest.update(chunk);
    if (size < MAX_RESULT_BYTES) {
      chunks.push(chunk.slice(0, MAX_RESULT_BYTES - size));
    }
    size += chunk.byteLength;
  }
  return { chunks, size, outputDigest: digest.digest("hex") };
}

interface Invocation {
  isCancelled: boolean;
  interrupt?: (() => void) | undefined;
}

// The detached owner, not the user's command, leads the group. It stays alive
// until both the real command has exited and its last stdout writer has closed.
async function runStdioOwner(argv: readonly string[]): Promise<number> {
  const input = recordOf(await Bun.stdin.text());
  if (!(input && isObject(input.arguments))) {
    throw new Error("Invalid stdio operation");
  }
  const { client } = input;
  const deny = envDenylistOf(process.env);
  if (!deny.ok) {
    throw new Error(deny.error);
  }
  const mapped = programInput(input.mapping ?? {}, input.arguments, {
    denylist: deny.value,
    hostEnv: process.env,
  });
  const child = Bun.spawn({
    cmd: [...argv, ...mapped.argv],
    stdin: new Blob([mapped.stdin]),
    env: {
      ...process.env,
      ...mapped.env,
      ...(isObject(client) && {
        [CLIENT]: String(client.namespace),
        [SNAPSHOT]: String(client.snapshot),
      }),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  await Bun.stdout.write(framed({ pid: child.pid }));
  // Serialize status with output even when a large write is backpressured.
  let pending = Promise.resolve();
  function send(message: unknown): Promise<void> {
    pending = pending.then(async () => {
      await Bun.stdout.write(framed(message));
    });
    return pending;
  }
  const status = child.exited.then(() => send({ exitCode: child.exitCode ?? -1 }));
  for await (const chunk of child.stdout) {
    await send({ bytes: chunk.toBase64() });
  }
  await status;
  return 0;
}

interface CommandStatus {
  pid?: number;
  exitCode?: number;
}

async function* commandOutput(
  stream: ReadableStream<Uint8Array>,
  id: string,
  status: CommandStatus,
): AsyncGenerator<Uint8Array> {
  for await (const line of operations(stream)) {
    const message = recordOf(line);
    if (typeof message?.pid === "number") {
      status.pid = message.pid;
      await Bun.stdout.write(framed({ id, event: "started", pid: status.pid }));
    } else if (typeof message?.exitCode === "number") {
      status.exitCode = message.exitCode;
    } else if (typeof message?.bytes === "string") {
      yield Uint8Array.fromBase64(message.bytes);
    }
  }
}

function interruptOwner(owner: Bun.Subprocess): void {
  if (owner.exitCode !== null || owner.signalCode !== null) {
    return;
  }
  const group = { pgid: owner.pid, leader: { kind: "child", isReaped: false } } as const;
  const delivery = hostSignals().signalGroup(group, "SIGKILL");
  if (delivery === "refused" || delivery === "unknown") {
    throw new Error(`Could not interrupt owned command: ${delivery}`);
  }
}

function parseStdoutRecord(stdout: string, mapping: unknown): ReturnType<typeof recordOf> {
  const whole = recordOf(stdout);
  if (whole !== undefined || (isObject(mapping) && mapping.parseLastJsonLine === false)) {
    return whole;
  }
  const trimmed = stdout.trimEnd();
  const lastBreak = trimmed.lastIndexOf("\n");
  if (lastBreak === -1) {
    return undefined;
  }
  const tail = trimmed.slice(lastBreak + 1).trim();
  if (!(tail.startsWith("{") && tail.endsWith("}"))) {
    return undefined;
  }
  return recordOf(tail);
}

interface FrameContext {
  readonly id: string;
  readonly pid: number;
  readonly statusExitCode: number | undefined;
  readonly client: unknown;
  readonly mapping: unknown;
  readonly isCancelled: boolean;
  readonly isTimedOut: boolean;
}

function buildOperationFrame(captured: CapturedOutput, ctx: FrameContext): string {
  const { chunks, size, outputDigest } = captured;
  const { id, pid, client, mapping, isCancelled, isTimedOut } = ctx;
  let exitCode = ctx.statusExitCode ?? -1;
  if (isTimedOut && exitCode === 0) {
    exitCode = -1;
  }
  const truncated = size > MAX_RESULT_BYTES;
  // Leave an incomplete trailing code point buffered rather than inventing a replacement character.
  const stdout = new TextDecoder().decode(Bun.concatArrayBuffers(chunks), { stream: truncated });
  let result: ReturnType<typeof recordOf>;
  if (!(truncated || isCancelled || isTimedOut)) {
    result = parseStdoutRecord(stdout, mapping);
  }
  const fields = { truncated, ...result, stdout, ...(isTimedOut && { timedOut: true }) };
  let served: unknown;
  if (isObject(client)) {
    served = result?.served;
    if (served === undefined && isTimedOut) {
      served = client.snapshot;
    }
  }
  return framed({
    id,
    exitCode,
    outputDigest,
    served,
    cancelled: isCancelled,
    ...(isTimedOut && { timedOut: true }),
    fields: { ...fields, exitCode, outputDigest, outputBytes: size, pid },
  });
}

async function drainOwnedCommand(
  owner: Bun.Subprocess<Blob, "pipe", "inherit">,
  id: string,
  options: { readonly invocation: Invocation; readonly mapping: unknown },
): Promise<{ captured: CapturedOutput; status: CommandStatus; code: number; isTimedOut: boolean }> {
  const { invocation, mapping } = options;
  invocation.interrupt = (): void => interruptOwner(owner);
  let isTimedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (isObject(mapping) && typeof mapping.timeoutMs === "number" && mapping.timeoutMs > 0) {
    timer = setTimeout(() => {
      if (!invocation.isCancelled) {
        isTimedOut = true;
        interruptOwner(owner);
      }
    }, mapping.timeoutMs);
  }
  const status: CommandStatus = {};
  try {
    const captured = await readOutput(commandOutput(owner.stdout, id, status));
    return { captured, status, code: await owner.exited, isTimedOut };
  } finally {
    clearTimeout(timer);
    invocation.interrupt = undefined;
  }
}

async function runOperation(argv: readonly string[], line: string, invocation: Invocation): Promise<void> {
  const input = recordOf(line);
  if (!(input && isName(input.id) && isObject(input.arguments))) {
    throw new Error("Invalid stdio operation");
  }
  const { id, client, mapping } = input;
  if (invocation.isCancelled) {
    await Bun.stdout.write(framed({ id, event: "cancelled", fields: { cancelled: true } }));
    return;
  }
  const self = ownSelfCommand(hostLinuxPid());
  const owner = Bun.spawn({
    cmd: [self.path, ...self.leadingArgs, "--program-stdio-owner", ...argv],
    detached: true,
    stdin: new Blob([line]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const { captured, status, code, isTimedOut } = await drainOwnedCommand(owner, id, { invocation, mapping });
  if (
    !(invocation.isCancelled || isTimedOut) &&
    (code !== 0 || status.pid === undefined || status.exitCode === undefined)
  ) {
    throw new Error("Stdio command owner exited without a result");
  }
  if (status.pid === undefined && !isTimedOut) {
    await Bun.stdout.write(framed({ id, event: "cancelled", fields: { cancelled: true } }));
    return;
  }
  if (status.pid === undefined && isTimedOut) {
    await Bun.stdout.write(framed({ id, event: "started", pid: owner.pid }));
  }
  await Bun.stdout.write(
    buildOperationFrame(captured, {
      id,
      pid: status.pid ?? owner.pid,
      statusExitCode: status.exitCode,
      client,
      mapping,
      isCancelled: invocation.isCancelled,
      isTimedOut,
    }),
  );
}

/** One scoped launcher owns all invocations. Only its own frames reach the receipt decoder. */
async function runStdio(argv: readonly string[]): Promise<number> {
  const pending = new Map<string, Invocation>();
  let tail = Promise.resolve();
  const failed = Promise.withResolvers<never>();
  function cancel(id: string): void {
    const target = pending.get(id);
    if (target && !target.isCancelled) {
      target.isCancelled = true;
      target.interrupt?.();
    }
  }
  async function consume(): Promise<void> {
    for await (const line of operations()) {
      const frame = recordOf(line);
      if (frame && isName(frame.cancel)) {
        cancel(frame.cancel);
      } else if (frame && isName(frame.id)) {
        const { id } = frame;
        const invocation: Invocation = { isCancelled: false };
        pending.set(id, invocation);
        tail = tail.then(async () => {
          await runOperation(argv, line, invocation);
          pending.delete(id);
        });
        void tail.catch(failed.reject);
      } else {
        throw new Error("Invalid stdio operation");
      }
    }
    await tail;
  }
  await Promise.race([consume(), failed.promise]);
  return 0;
}

export { runStdio, runStdioOwner };

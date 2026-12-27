import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { programInput } from "@seatd/protocol/program-stdio";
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

async function readOutput(stream: AsyncIterable<Uint8Array>): Promise<{
  chunks: Uint8Array[];
  size: number;
  outputDigest: string;
}> {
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
  const mapped = programInput(input.mapping ?? {}, input.arguments, []);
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
function cancellation(invocation: Invocation): { cancelled?: true } {
  if (invocation.isCancelled) {
    return { cancelled: true };
  }
  return {};
}
async function runOperation(argv: readonly string[], line: string, invocation: Invocation): Promise<void> {
  const input = recordOf(line);
  if (!(input && isName(input.id) && isObject(input.arguments))) {
    throw new Error("Invalid stdio operation");
  }
  const { id, client } = input;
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
  invocation.interrupt = (): void => interruptOwner(owner);
  const status: CommandStatus = {};
  const { chunks, size, outputDigest } = await readOutput(commandOutput(owner.stdout, id, status));
  const code = await owner.exited;
  invocation.interrupt = undefined;
  if (!invocation.isCancelled && (code !== 0 || status.pid === undefined || status.exitCode === undefined)) {
    throw new Error("Stdio command owner exited without a result");
  }
  if (status.pid === undefined) {
    await Bun.stdout.write(framed({ id, event: "cancelled", fields: { cancelled: true } }));
    return;
  }
  const exitCode = status.exitCode ?? -1;
  const truncated = size > MAX_RESULT_BYTES;
  // Leave an incomplete trailing code point buffered rather than inventing
  // a replacement character. A prefix is never a complete JSON response.
  const stdout = new TextDecoder().decode(Bun.concatArrayBuffers(chunks), { stream: truncated });
  let result: ReturnType<typeof recordOf>;
  if (!(truncated || invocation.isCancelled)) {
    result = recordOf(stdout);
  }
  const fields = { truncated, ...result, stdout };
  let served: unknown;
  if (isObject(client)) {
    served = result?.served;
  }
  await Bun.stdout.write(
    framed({
      id,
      exitCode,
      outputDigest,
      served,
      ...cancellation(invocation),
      fields: { ...fields, exitCode, outputDigest, outputBytes: size, pid: status.pid },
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

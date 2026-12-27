import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { programInput } from "@seatd/protocol/program-stdio";
import { hostSignals } from "../composition/platform.ts";
import { framed, Lines, recordOf } from "./pipe-lines.policy.ts";

const CLIENT = "PROGRAM_CLIENT";
const SNAPSHOT = "PROGRAM_SNAPSHOT";
const MAX_RESULT_BYTES = 65_536;

async function* operations(): AsyncGenerator<string> {
  const lines = new Lines();
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    yield* lines.push(decoder.decode(chunk, { stream: true }));
  }
  yield* lines.push(decoder.decode(), true);
}

async function readOutput(stream: ReadableStream<Uint8Array>): Promise<{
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
  interrupt?(): void;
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
  const mapped = programInput(input.mapping ?? {}, input.arguments, []);
  const child = Bun.spawn({
    cmd: [...argv, ...mapped.argv],
    detached: true,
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
  invocation.interrupt = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const group = { pgid: child.pid, leader: { kind: "child", isReaped: false } } as const;
    const delivery = hostSignals().signalGroup(group, "SIGKILL");
    if (delivery === "refused" || delivery === "unknown") {
      throw new Error(`Could not interrupt owned command: ${delivery}`);
    }
  };
  await Bun.stdout.write(framed({ id, event: "started", pid: child.pid }));
  const { chunks, size, outputDigest } = await readOutput(child.stdout);
  await child.exited;
  const exitCode = child.exitCode ?? -1;
  const truncated = size > MAX_RESULT_BYTES;
  // Leave an incomplete trailing code point buffered rather than inventing
  // a replacement character. A prefix is never a complete JSON response.
  const stdout = new TextDecoder().decode(Bun.concatArrayBuffers(chunks), { stream: truncated });
  let result: ReturnType<typeof recordOf>;
  if (!truncated) {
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
      fields: { ...fields, exitCode, outputDigest, outputBytes: size, pid: child.pid },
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

export { runStdio };

import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { programInput } from "@seatd/protocol/program-stdio";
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

async function runOperation(argv: readonly string[], line: string): Promise<void> {
  const input = recordOf(line);
  if (!(input && isName(input.id) && isObject(input.arguments))) {
    throw new Error("Invalid stdio operation");
  }
  const { id, client } = input;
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
  await Bun.stdout.write(framed({ id, event: "started", pid: child.pid }));
  const { chunks, size, outputDigest } = await readOutput(child.stdout);
  const exitCode = await child.exited;
  const truncated = size > MAX_RESULT_BYTES;
  // Leave an incomplete trailing code point buffered rather than inventing
  // a replacement character. A prefix is never a complete JSON response.
  const stdout = new TextDecoder().decode(Bun.concatArrayBuffers(chunks), { stream: truncated });
  let result: ReturnType<typeof recordOf>;
  if (!truncated) {
    result = recordOf(stdout);
  }
  const fields = { ...result, stdout, truncated };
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
  for await (const line of operations()) {
    await runOperation(argv, line);
  }
  return 0;
}

export { runStdio };

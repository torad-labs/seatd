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

/** One scoped launcher owns all invocations. Only its own frames reach the receipt decoder. */
async function runStdio(argv: readonly string[]): Promise<number> {
  for await (const line of operations()) {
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
    const digest = new Bun.CryptoHasher("sha256");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of child.stdout) {
      digest.update(chunk);
      size += chunk.byteLength;
      if (size <= MAX_RESULT_BYTES) {
        chunks.push(chunk);
      }
    }
    const exitCode = await child.exited;
    const outputDigest = digest.digest("hex");
    let fields: Record<string, unknown> = { truncated: true };
    let served: unknown;
    if (size <= MAX_RESULT_BYTES) {
      const stdout = new TextDecoder().decode(Bun.concatArrayBuffers(chunks));
      const result = recordOf(stdout);
      fields = { ...result, stdout };
      if (isObject(client)) {
        served = result?.served;
      }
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
  return 0;
}

export { runStdio };

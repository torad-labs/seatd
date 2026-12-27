import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { framed, recordOf } from "./pipe-lines.policy.ts";

const MAX_RESULT_BYTES = 64 * 1024;

/** One scoped launcher owns all invocations. Only its own frames reach the receipt decoder. */
async function runStdio(argv: readonly string[]): Promise<number> {
  for await (const line of console) {
    const input = recordOf(line);
    if (!input || !isName(input.id) || !isObject(input.arguments)) {
      throw new Error("Invalid stdio operation");
    }
    const { id } = input;
    const { client } = input;
    const child = Bun.spawn({
      cmd: [...argv],
      stdin: new Blob([framed(input.arguments)]),
      ...(isObject(client) && {
        env: {
          ...process.env,
          PROGRAM_CLIENT: String(client.namespace),
          PROGRAM_SNAPSHOT: String(client.snapshot),
        },
      }),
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
    const stdout = Buffer.concat(chunks).toString("utf8");
    const data = recordOf(stdout);
    const fields = size > MAX_RESULT_BYTES ? { truncated: true } : { ...data, stdout };
    await Bun.stdout.write(
      framed({
        id,
        exitCode,
        outputDigest,
        ...(isObject(client) && size <= MAX_RESULT_BYTES && { served: data?.served }),
        fields: { ...fields, exitCode, outputDigest, outputBytes: size, pid: child.pid },
      }),
    );
  }
  return 0;
}

export { runStdio };

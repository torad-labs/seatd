import { replacePrivateFile } from "./private-file.ts";

/*
 * A process that replaces one file, for private-file.integration.test.ts: the test starts it under a file-size limit
 * it cannot write past, so the write fails part way through the temporary, as a full disk would. It says on one line
 * how the replace ended.
 */

const [path = "", size = "0"]: readonly string[] = Bun.argv.slice(2);
const OWNER_ONLY = 0o600;

function codeOf(cause: unknown): string | undefined {
  if (cause instanceof Error && "code" in cause && typeof cause.code === "string") {
    return cause.code;
  }
  return undefined;
}

const replaced = replacePrivateFile(path, new Uint8Array(Number(size)), {
  mode: OWNER_ONLY,
  unique: crypto.randomUUID(),
});
let said: Record<string, unknown> = { isReplaced: true };
if (!replaced.ok) {
  said = {
    isReplaced: false,
    step: replaced.error.step,
    code: codeOf(replaced.error.cause),
    leftover: replaced.error.leftover ?? null,
  };
}
await Bun.write(Bun.stdout, `${JSON.stringify(said)}\n`);

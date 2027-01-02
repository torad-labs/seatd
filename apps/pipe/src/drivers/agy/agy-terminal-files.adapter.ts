import { keepAttached } from "../../adapters/host-files/agy-handed-file.adapter.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";
import { pasteOf } from "./agy-terminal-text.policy.ts";

const UNKEPT = "[A file sent with this message could not be kept for you to read.]";

/**
 * A message as AGY takes one: its text as AGY reads a paste, and each file sent with it by name. The files are put in the private folder AGY
 * was given for this connection, which is removed with it.
 */
function withFiles(dir: string, command: Input): Input {
  const { files = [] } = command;
  const body = pasteOf(command.parts.join(""));
  const named = files.map(({ extension, base64 }) => {
    const path = `${dir}/attached-${crypto.randomUUID()}.${extension}`;
    if (!keepAttached(path, base64)) {
      return UNKEPT;
    }
    return `@${path}`;
  });
  const text = [body, ...named].filter((part) => part !== "").join(" ");
  return { ...command, parts: [text] };
}

export { withFiles };

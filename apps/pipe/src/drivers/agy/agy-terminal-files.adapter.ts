import { keepAttached } from "../../adapters/host-files/agy-handed-file.adapter.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";

const UNKEPT = "[A file sent with this message could not be kept for you to read.]";

/**
 * A message with files, as AGY takes one: its text, and each file by name. The files are put in the private folder AGY
 * was given for this connection, which is removed with it.
 */
function withFiles(dir: string, command: Input): Input {
  const { files = [], parts } = command;
  if (files.length === 0) {
    return command;
  }
  const named = files.map(({ extension, base64 }) => {
    const path = `${dir}/attached-${crypto.randomUUID()}.${extension}`;
    if (!keepAttached(path, base64)) {
      return UNKEPT;
    }
    return `@${path}`;
  });
  const text = [parts.join(""), ...named].filter((part) => part !== "").join(" ");
  return { ...command, parts: [text] };
}

export { withFiles };

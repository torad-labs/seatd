import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { directLines } from "../../stream/direct-lines.service.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { readDesktopOutput } from "../../translators/desktop-wire.policy.ts";

// A separate, offline endpoint. Feed the production line reader and translator over
// stdin, then consume exactly the Desktop records that survive the stdout boundary.
// No AGY executable, real project environment, provider login or fake native reply.
async function endpoint(mode: string): Promise<void> {
  const write = (line: string): void => {
    process.stdout.write(line);
  };
  const emit = (value: unknown): void => write(`${JSON.stringify(value)}\n`);
  const input = directLines(process.stdin, (reason) => {
    throw new Error(reason);
  });
  const lookup: ToolLookup | undefined = JSON.parse(Bun.argv[3] ?? "null") ?? undefined;
  const translator = desktopOperations(
    { sessionId: "sample", contractVersion: "2.1.358", uuid: () => "synthetic", ...(lookup && { lookup }) },
    write,
  );
  for await (const line of input) {
    switch (mode) {
      case "decode":
        emit(translator.read(line));
        break;
      case "receive":
        emit(required(readDesktopOutput(line)).frame);
        break;
      case "project":
        translator.tell(JSON.parse(line));
        break;
      default:
        throw new Error("Invalid offline direction");
    }
  }
}
function exchange(
  mode: "decode" | "receive" | "project",
  records: readonly string[],
  lookup?: ToolLookup,
): string[] {
  const result = Bun.spawnSync({
    cmd: [process.execPath, import.meta.path, mode, JSON.stringify(lookup ?? null)],
    env: {},
    stdin: new TextEncoder().encode(records.map((line) => `${line}\n`).join("")),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  if (text === "") {
    return [];
  }
  if (!text.endsWith("\n")) {
    throw new Error("Incomplete Desktop response");
  }
  return text.slice(0, -1).split("\n");
}
function decodeLine(line: string, lookup?: ToolLookup): Command {
  const output = exchange("decode", [line], lookup);
  if (output.length !== 1) {
    throw new Error("Expected one decoded command");
  }
  return JSON.parse(required(output[0]));
}
function project(events: readonly Observation[]): JsonRecord[] {
  return exchange(
    "project",
    events.map((v) => JSON.stringify(v)),
  ).map((line) => required(readDesktopOutput(line)).frame);
}
function received(frames: readonly JsonRecord[]): JsonRecord[] {
  return exchange(
    "receive",
    frames.map((v) => JSON.stringify(v)),
  ).map((line) => JSON.parse(line));
}
if (Bun.main === import.meta.path) {
  await endpoint(required(Bun.argv[2]));
}

export { decodeLine, project, received };

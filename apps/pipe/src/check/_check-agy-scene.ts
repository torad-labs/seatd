import { makeFolderSync, writeExecutableSync } from "../adapters/host-files/check-files.adapter.ts";

/*
 * A scripted agy for the tests of what a check run does with the conversation it created
 * (`check-one-forget.adapter.integration.test.ts`): a store of its own, its ACP side, and its own delete.
 */

/** How the scripted agent's delete behaves. */
interface DeleteWay {
  readonly deleteMs: number;
  readonly isHanging: boolean;
}

/** The lines of the scripted agent's own delete: it removes only what it wrote for conversation `id`. */
function deleteLines(): readonly string[] {
  return [
    "const words = process.argv.slice(2);",
    'if (words[0] === "conversations") {',
    '  appendFileSync(asked, JSON.stringify(words) + "\\n");',
    '  appendFileSync(envs, JSON.stringify(Object.keys(process.env).toSorted()) + "\\n");',
    "  if (way.isHanging) {",
    '    const held = Bun.spawn(["sleep", "600"], { detached: true, stdin: "ignore", stdout: "inherit", stderr: "inherit" });',
    "    writeFileSync(holder, String(held.pid));",
    "    held.unref();",
    "    await Bun.sleep(600_000);",
    "  }",
    "  if (words.at(-1) === id) {",
    "    rmSync(own);",
    "    const ids = JSON.parse(await Bun.file(index).text()).filter((each) => each !== id);",
    "    await Bun.write(index, JSON.stringify(ids));",
    "  }",
    "  await Bun.sleep(way.deleteMs);",
    "  process.exit(0);",
    "}",
  ];
}

/** The lines of the scripted agent's ACP side: it opens conversation `id` in its store and never answers a prompt. */
function acpLines(): readonly string[] {
  return [
    "for await (const line of console) {",
    "  const message = JSON.parse(line);",
    '  if (message.id === undefined || message.method === "session/prompt") continue;',
    "  let result = {};",
    '  if (message.method === "initialize") result = { protocolVersion: 1, agentCapabilities: {} };',
    '  if (message.method === "session/new") {',
    '    await Bun.write(own, "Seatd check conversation");',
    "    const ids = JSON.parse(await Bun.file(index).text());",
    "    await Bun.write(index, JSON.stringify([...ids, id]));",
    "    result = { sessionId: id };",
    "  }",
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");',
    "}",
  ];
}

/**
 * A scripted agy with a store of its own at `store`: a file per conversation and an index of them. Over ACP it opens
 * conversation `id`, writing its file and its index entry; asked `conversations clean --yes <id>`, it adds what it
 * was asked as a line of `asked` and the names of its variables as a line of `envs`, deletes that conversation's file
 * and entry, as agy's own delete does, and takes `deleteMs` to end. One that is hanging first starts a process outside
 * its group that holds its output, and never ends.
 */
function conversingAgent(folder: string, input: AgentInput): string {
  const bin = `${folder}/agent-bin`;
  makeFolderSync(bin);
  const script = `${folder}/agent.ts`;
  writeExecutableSync(
    script,
    [
      'import { appendFileSync, rmSync, writeFileSync } from "node:fs";',
      `const id = ${JSON.stringify(input.id)};`,
      `const way = ${JSON.stringify(input.way)};`,
      `const asked = ${JSON.stringify(input.asked)};`,
      `const envs = ${JSON.stringify(input.envs)};`,
      `const holder = ${JSON.stringify(input.holder)};`,
      `const index = ${JSON.stringify(`${input.store}/index.json`)};`,
      `const own = ${JSON.stringify(`${input.store}/conversations/${input.id}.db`)};`,
      ...deleteLines(),
      ...acpLines(),
    ].join("\n"),
  );
  writeExecutableSync(`${bin}/agy`, `#!/bin/sh\nexec "${input.bun}" "${script}" "$@"\n`);
  return bin;
}

/** Where the scripted agent keeps its store and notes, and the conversation it opens. */
interface AgentInput {
  /** The Bun the script runs on. */
  readonly bun: string;
  readonly store: string;
  readonly asked: string;
  /** Where the delete notes the names of the variables it was started with, a line each time. */
  readonly envs: string;
  readonly holder: string;
  readonly id: string;
  readonly way: DeleteWay;
}

export type { DeleteWay };
export { conversingAgent };

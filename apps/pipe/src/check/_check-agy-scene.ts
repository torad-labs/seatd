import { makeFolderSync, writeExecutableSync } from "../adapters/host-files/check-files.adapter.ts";

/*
 * A scripted agy for the tests of what a check run does with the conversation it created
 * (`check-one-forget.adapter.integration.test.ts`): a store of its own, its pipe, and its own delete.
 */

/** How the scripted agent's delete behaves, and whether its pipe refuses to end. */
interface DeleteWay {
  readonly deleteMs: number;
  readonly isHanging: boolean;
  /** On its pipe it ignores every stop signal and the end of its input, so only a kill ends it. */
  readonly isStubborn?: boolean;
  /** Its delete notes its pid as `["delete", pid]` in `pids`, then what it was asked, and never ends by itself. */
  readonly isHeld?: boolean;
}

/**
 * The lines of the scripted agent's short commands: its version, its models, and its own delete, which removes only
 * what it wrote for conversation `id`.
 */
function commandLines(): readonly string[] {
  return [
    "const words = process.argv.slice(2);",
    'if (words[0] === "--version") {',
    '  process.stdout.write("1.6.3\\n");',
    "  process.exit(0);",
    "}",
    'if (words[0] === "models") {',
    '  process.stdout.write("gemini-4-carbon-high\\tGemini Carbon (High)\\n");',
    "  process.exit(0);",
    "}",
    'if (words[0] === "conversations") {',
    "  if (way.isHeld === true) {",
    '    appendFileSync(pids, JSON.stringify(["delete", process.pid]) + "\\n");',
    '    appendFileSync(asked, JSON.stringify(words) + "\\n");',
    "    await new Promise(() => setInterval(() => undefined, 1_000_000));",
    "  }",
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

/**
 * The lines of the scripted agent's pipe: it notes its pid and its parent's, opens conversation `id` in its store,
 * says so, and notes each message it is sent in `prompted`, never answering one; a stubborn one goes on running
 * whatever it is asked, until it is killed.
 */
function pipeLines(): readonly string[] {
  return [
    'appendFileSync(pids, JSON.stringify([process.pid, process.ppid]) + "\\n");',
    'if (way.isStubborn === true) for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(name, () => undefined);',
    'await Bun.write(own, "Seatd check conversation");',
    "const known = JSON.parse(await Bun.file(index).text());",
    "await Bun.write(index, JSON.stringify([...known, id]));",
    'process.stdout.write(JSON.stringify({ event: "init", conversation_id: id, init: { tools: [] } }) + "\\n");',
    'for await (const _message of console) appendFileSync(prompted, "message\\n");',
    "if (way.isStubborn === true) setInterval(() => undefined, 1_000_000);",
  ];
}

/**
 * A scripted agy with a store of its own at `store`: a file per conversation and an index of them. On its pipe it opens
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
      `const pids = ${JSON.stringify(input.pids)};`,
      `const prompted = ${JSON.stringify(input.prompted)};`,
      `const holder = ${JSON.stringify(input.holder)};`,
      `const index = ${JSON.stringify(`${input.store}/index.json`)};`,
      `const own = ${JSON.stringify(`${input.store}/conversations/${input.id}.db`)};`,
      ...commandLines(),
      ...pipeLines(),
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
  /** Where it notes its pid and its parent's (the run's recorder) when it opens its pipe, a line each time. */
  readonly pids: string;
  /** Where it notes each message it is sent, a line each: the first scenario's message reached it. */
  readonly prompted: string;
  readonly holder: string;
  readonly id: string;
  readonly way: DeleteWay;
}

export type { DeleteWay };
export { conversingAgent };

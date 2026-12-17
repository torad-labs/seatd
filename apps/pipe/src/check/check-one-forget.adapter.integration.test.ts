import { expect, test } from "bun:test";
import {
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { readRecords } from "./check-host.adapter.ts";

/*
 * A check run that is not kept, started from source, against a scripted agy that opens a conversation in a store of
 * its own. The scripted agent is the edge; the translator, the recorder and the check are this build's own. This
 * protects that the check writes nothing in the agent's store, asks the agent's own delete for the one conversation
 * it created, by its id, and records it; and that a stop signal, and another while the delete runs, ask that delete
 * once.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
/** How long the scripted agent's delete takes, so a second signal arrives while it runs. */
const DELETE_MS = 1500;
const POLL_MS = 50;
const WAIT_MS = 60_000;
const SHORT_TIMES = { times: { startMs: 3000, scenarioMs: 3000, quietMs: 100, stopMs: 3000 } };

/** Runs `body` in a private folder of its own, removed when it ends; integration tests run concurrently. */
async function inFolder(prefix: string, body: (folder: string) => Promise<void>): Promise<void> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", prefix);
  try {
    await body(folder);
  } finally {
    removeFolderSync(folder);
  }
}

/** Every file of the agent's store under `store`, with its text, in a fixed order. */
function storeOf(store: string): readonly { readonly path: string; readonly text: string }[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: store, dot: true, onlyFiles: true })]
    .toSorted((left, right) => left.localeCompare(right))
    .map((path) => ({ path, text: readTextSync(`${store}/${path}`) ?? "" }));
}

/** The lines of the scripted agent's own delete: it removes only what it wrote for conversation `id`. */
function deleteLines(): readonly string[] {
  return [
    "const words = process.argv.slice(2);",
    'if (words[0] === "conversations") {',
    '  appendFileSync(asked, JSON.stringify(words) + "\\n");',
    "  if (words.at(-1) === id) {",
    "    rmSync(own);",
    "    const ids = JSON.parse(await Bun.file(index).text()).filter((each) => each !== id);",
    "    await Bun.write(index, JSON.stringify(ids));",
    "  }",
    "  await Bun.sleep(deleteMs);",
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
 * was asked as a line of `asked`, deletes that conversation's file and entry, as agy's own delete does, and takes
 * `DELETE_MS` to end, as a real delete takes time.
 */
function conversingAgent(
  folder: string,
  input: { readonly id: string; readonly store: string; readonly asked: string },
): string {
  const bin = `${folder}/agent-bin`;
  makeFolderSync(bin);
  const script = `${folder}/agent.ts`;
  writeExecutableSync(
    script,
    [
      'import { appendFileSync, rmSync } from "node:fs";',
      `const id = ${JSON.stringify(input.id)};`,
      `const deleteMs = ${String(DELETE_MS)};`,
      `const asked = ${JSON.stringify(input.asked)};`,
      `const index = ${JSON.stringify(`${input.store}/index.json`)};`,
      `const own = ${JSON.stringify(`${input.store}/conversations/${input.id}.db`)};`,
      ...deleteLines(),
      ...acpLines(),
    ].join("\n"),
  );
  writeExecutableSync(`${bin}/agy`, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  return bin;
}

/** A run's scene: a seatd root with short times, an agent store holding another conversation, and the scripted agy. */
async function forgetScene(folder: string): Promise<ForgetScene> {
  const scene = {
    root: `${folder}/root`,
    store: `${folder}/agent-store`,
    asked: `${folder}/asked.jsonl`,
    id: crypto.randomUUID(),
  };
  makeFolderSync(scene.root);
  await Bun.write(`${scene.store}/conversations/${crypto.randomUUID()}.db`, "another conversation");
  await Bun.write(`${scene.store}/index.json`, JSON.stringify(["another"]));
  await Bun.write(
    `${scene.root}/harness-profiles.json`,
    JSON.stringify([
      { provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check: SHORT_TIMES } } } },
    ]),
  );
  return { ...scene, before: storeOf(scene.store), bin: conversingAgent(folder, scene) };
}

interface ForgetScene {
  readonly root: string;
  readonly store: string;
  readonly asked: string;
  readonly id: string;
  readonly before: ReturnType<typeof storeOf>;
  readonly bin: string;
}

/** Starts a check run that is not kept, from source, against the scene's scripted agy. */
function startCheck(folder: string, scene: ForgetScene): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  return Bun.spawn([process.execPath, PIPE, "--check", "antigravity", "--root", scene.root], {
    env: Object.fromEntries([
      ["PATH", `${scene.bin}:${Bun.env.PATH ?? ""}`],
      ["HOME", folder],
      ["TMPDIR", folder],
      ["LANG", "C"],
    ]),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Every delete the scripted agy was asked for, in order. */
function askedOf(scene: ForgetScene): readonly unknown[] {
  return (readTextSync(scene.asked) ?? "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
}

/** Waits until `isDone` holds, or `deadline` passes; answers whether it held. */
async function until(isDone: () => boolean, deadline: number): Promise<boolean> {
  if (isDone()) {
    return true;
  }
  if (Date.now() > deadline) {
    return false;
  }
  await Bun.sleep(POLL_MS);
  return until(isDone, deadline);
}

test(
  "a run that is not kept changes nothing in the agent's store but through the agent's own delete of its conversation",
  () =>
    inFolder("seatd-check-forget-test-", async (folder) => {
      const scene = await forgetScene(folder);
      const check = startCheck(folder, scene);
      const [output] = await Promise.all([
        new Response(check.stdout).text(),
        new Response(check.stderr).text(),
      ]);
      await check.exited;

      expect(output).not.toContain("opened no conversation");
      expect(askedOf(scene)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(readRecords(scene.root, "antigravity").at(-1)?.conversation).toEqual({
        id: scene.id,
        isRemoved: true,
        reason: undefined,
      });
      expect(storeOf(scene.store)).toEqual(scene.before);
    }),
  TEST_MS,
);

test(
  "a stop signal, and another during the agent's delete, ask the agent to delete the conversation once",
  () =>
    inFolder("seatd-check-signal-test-", async (folder) => {
      const scene = await forgetScene(folder);
      const check = startCheck(folder, scene);
      const output = Promise.all([new Response(check.stdout).text(), new Response(check.stderr).text()]);
      const deadline = Date.now() + WAIT_MS;
      const isOpened = await until(
        () => readTextSync(`${scene.store}/conversations/${scene.id}.db`) !== undefined,
        deadline,
      );
      check.kill("SIGTERM");
      const isAsked = await until(() => askedOf(scene).length > 0, deadline);
      check.kill("SIGTERM");
      await output;

      expect({ isOpened, isAsked, code: await check.exited }).toEqual({
        isOpened: true,
        isAsked: true,
        code: INTERRUPTED_EXIT,
      });
      expect(askedOf(scene)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(storeOf(scene.store)).toEqual(scene.before);
    }),
  TEST_MS,
);

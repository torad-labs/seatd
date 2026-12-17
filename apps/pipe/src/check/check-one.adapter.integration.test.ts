import { expect, test } from "bun:test";
import { isMirroredWorkspace } from "../acp/agy-mirror-workspace.adapter.ts";
import {
  folderNamesSync,
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { readRecords } from "./check-host.adapter.ts";

/*
 * A kept check run, started from source as a person starts it with `--keep`, against a scripted agent whose wire
 * carries credentials: a `session/new` with an MCP server's bearer header, a token field and a token in a URL, and
 * a bearer on its stderr. The scripted agent is the edge; the translator, the recorder and the check are this
 * build's own. This protects that nothing a kept run leaves on disk holds a credential, while the line that carried
 * one is still recorded, and that the run's working folder is one the `--sync-agy` mirror never copies. And a run
 * that is not kept, against a scripted agent that opens a conversation in a store of its own: the check writes
 * nothing in that store, asks the agent's own delete for the conversation it created, by its id, and records it.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const NOT_RUN_EXIT = 3;
const TEST_MS = 90_000;
const SHORT_TIMES = { times: { startMs: 3000, scenarioMs: 3000, quietMs: 100, stopMs: 3000 } };
/** A value no kept file may hold, built so no source file holds one. */
const CREDENTIAL = ["kept", "run", "credential", "c41d"].join("-");

/**
 * Runs `body` in a private folder of its own, removed when it ends. Each test removes only its own: integration tests
 * run concurrently, so a shared list emptied after each test would remove a folder another test is still using.
 */
async function inFolder(prefix: string, body: (folder: string) => Promise<void>): Promise<void> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", prefix);
  try {
    await body(folder);
  } finally {
    removeFolderSync(folder);
  }
}

function sessionNewLine(): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "session/new",
    params: {
      cwd: "/tmp/elsewhere",
      mcpServers: [
        {
          type: "http",
          name: "seatd",
          url: `http://127.0.0.1:1/mcp?token=${CREDENTIAL}`,
          headers: [{ name: "Authorization", value: `Bearer ${CREDENTIAL}` }],
        },
      ],
      token: CREDENTIAL,
    },
  });
}

/** An agent that writes the credential-carrying lines, then reads its input and never answers. */
function talkativeAgent(folder: string): string {
  const bin = `${folder}/agent-bin`;
  makeFolderSync(bin);
  writeExecutableSync(
    `${bin}/agy`,
    `#!/bin/sh\nprintf '%s\\n' '${sessionNewLine()}'\necho 'agent: Authorization: Bearer ${CREDENTIAL}' >&2\nexec cat > /dev/null\n`,
  );
  return bin;
}

/** Every file under `folder`, with its text. */
function filesUnder(folder: string): readonly { readonly path: string; readonly text: string }[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: folder, dot: true, onlyFiles: true })].map((path) => ({
    path,
    text: readTextSync(`${folder}/${path}`) ?? "",
  }));
}

test(
  "a kept run whose agent's wire carried credentials keeps none, and its folder is never mirrored",
  () =>
    inFolder("seatd-check-kept-test-", async (folder) => {
      const root = `${folder}/root`;
      const keep = `${folder}/kept`;
      makeFolderSync(root);
      await Bun.write(
        `${root}/harness-profiles.json`,
        JSON.stringify([
          { provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check: SHORT_TIMES } } } },
        ]),
      );
      const bin = talkativeAgent(folder);
      const check = Bun.spawn(
        [process.execPath, PIPE, "--check", "antigravity", "--keep", keep, "--root", root],
        {
          env: Object.fromEntries([
            ["PATH", `${bin}:${Bun.env.PATH ?? ""}`],
            ["HOME", folder],
            ["TMPDIR", folder],
            ["LANG", "C"],
          ]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [output, errors] = await Promise.all([
        new Response(check.stdout).text(),
        new Response(check.stderr).text(),
      ]);
      const code = await check.exited;
      const [run] = folderNamesSync(keep) ?? [];
      const kept = `${keep}/${run ?? "missing"}`;
      const files = filesUnder(kept);

      expect({ code, errors }).toMatchObject({ code: NOT_RUN_EXIT });
      expect(output).toContain(kept);
      expect(files.map((file) => file.path)).toEqual(
        expect.arrayContaining(["wire.jsonl", "timeline.jsonl", "runs.json"]),
      );
      expect(files.filter((file) => file.text.includes(CREDENTIAL)).map((file) => file.path)).toEqual([]);
      expect(readTextSync(`${kept}/wire.jsonl`)).toContain("session/new");
      expect(readTextSync(`${kept}/wire.jsonl`)).toContain("[scrubbed]");
      expect(await isMirroredWorkspace(`${kept}/work`, () => undefined)).toBe(false);
    }),
  TEST_MS,
);

/** The lines of the scripted agent's own delete: it removes only what it wrote for conversation `id`. */
function deleteLines(): readonly string[] {
  return [
    "const words = process.argv.slice(2);",
    'if (words[0] === "conversations") {',
    "  await Bun.write(asked, JSON.stringify(words));",
    "  if (words.at(-1) === id) {",
    "    rmSync(own);",
    "    const ids = JSON.parse(await Bun.file(index).text()).filter((each) => each !== id);",
    "    await Bun.write(index, JSON.stringify(ids));",
    "  }",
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
 * conversation `id`, writing its file and its index entry; asked `conversations clean --yes <id>`, it notes what it
 * was asked in `asked` and deletes that conversation's file and entry, as agy's own delete does.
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
      'import { rmSync } from "node:fs";',
      `const id = ${JSON.stringify(input.id)};`,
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

/** Every file of the agent's store under `store`, with its text, in a fixed order. */
function storeOf(store: string): readonly { readonly path: string; readonly text: string }[] {
  return filesUnder(store).toSorted((left, right) => left.path.localeCompare(right.path));
}

test(
  "a run that is not kept changes nothing in the agent's store but through the agent's own delete of its conversation",
  () =>
    inFolder("seatd-check-forget-test-", async (folder) => {
      const root = `${folder}/root`;
      const store = `${folder}/agent-store`;
      const asked = `${folder}/asked.json`;
      const id = crypto.randomUUID();
      makeFolderSync(root);
      await Bun.write(`${store}/conversations/${crypto.randomUUID()}.db`, "another conversation");
      await Bun.write(`${store}/index.json`, JSON.stringify(["another"]));
      await Bun.write(
        `${root}/harness-profiles.json`,
        JSON.stringify([
          { provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check: SHORT_TIMES } } } },
        ]),
      );
      const before = storeOf(store);
      const bin = conversingAgent(folder, { id, store, asked });
      const check = Bun.spawn([process.execPath, PIPE, "--check", "antigravity", "--root", root], {
        env: Object.fromEntries([
          ["PATH", `${bin}:${Bun.env.PATH ?? ""}`],
          ["HOME", folder],
          ["TMPDIR", folder],
          ["LANG", "C"],
        ]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [output] = await Promise.all([
        new Response(check.stdout).text(),
        new Response(check.stderr).text(),
      ]);
      await check.exited;

      expect(output).not.toContain("opened no conversation");
      expect(JSON.parse(readTextSync(asked) ?? "null")).toEqual(["conversations", "clean", "--yes", id]);
      expect(readRecords(root, "antigravity").at(-1)?.conversation).toEqual({ id, isRemoved: true });
      expect(storeOf(store)).toEqual(before);
    }),
  TEST_MS,
);

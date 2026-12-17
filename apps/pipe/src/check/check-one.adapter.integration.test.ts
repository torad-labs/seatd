import { expect, test } from "bun:test";
import { isMirroredWorkspace } from "../acp/agy-mirror-workspace.adapter.ts";
import { rowsOf, writeSummariesIndex } from "../adapters/agy-state/_agy-summaries-scene.ts";
import {
  fileIdentitySync,
  folderNamesSync,
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
  writeExecutableSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { conversationDatabaseOf, conversationPathsOf } from "./check-conversation.policy.ts";
import { readAgentChecks } from "./check-data.policy.ts";
import builtIn from "./check-defaults.json" with { type: "json" };

/*
 * A kept check run, started from source as a person starts it with `--keep`, against a scripted agent whose wire
 * carries credentials: a `session/new` with an MCP server's bearer header, a token field and a token in a URL, and
 * a bearer on its stderr. The scripted agent is the edge; the translator, the recorder and the check are this
 * build's own. This protects that nothing a kept run leaves on disk holds a credential, while the line that carried
 * one is still recorded, and that the run's working folder is one the `--sync-agy` mirror never copies. And a run
 * that is not kept, against a scripted agent that opens a conversation: the conversation it created is removed when
 * it ends, its files and its rows in the agent's index of conversations, and nothing else of the agent's is touched.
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

const SHIPPED = Object.values(readAgentChecks({ builtIn, profiles: undefined }).checks).at(0);

/** The agent's files for conversation `id` under `home`, as the shipped check data names them. */
function conversationFilesOf(id: string, home: string): readonly string[] {
  return conversationPathsOf(SHIPPED?.conversationFiles ?? [], { id, home });
}

/** The agent's index of conversations under `home`, as the shipped check data names it. */
function conversationIndexOf(home: string): string {
  const rows = SHIPPED?.conversationRows;
  if (rows === undefined) {
    throw new Error("the shipped check names no index of conversations");
  }
  return conversationDatabaseOf(rows, home) ?? "";
}

/** Makes a conversation's files: the first a folder with a file in it, the rest files. */
function writeConversation(paths: readonly string[]): readonly Promise<number>[] {
  return paths.map((path, index) => {
    let file = path;
    if (index === 0) {
      file = `${path}/transcript.jsonl`;
    }
    return Bun.write(file, "conversation");
  });
}

/** An ACP agent that opens a conversation, keeping its files at `files`, and never answers a prompt. */
function conversingAgent(
  folder: string,
  input: { readonly id: string; readonly files: readonly string[] },
): string {
  const bin = `${folder}/agent-bin`;
  makeFolderSync(bin);
  const script = `${folder}/agent.ts`;
  writeExecutableSync(
    script,
    [
      `const id = ${JSON.stringify(input.id)};`,
      `const files = ${JSON.stringify(input.files)};`,
      "for await (const line of console) {",
      "  const message = JSON.parse(line);",
      '  if (message.id === undefined || message.method === "session/prompt") continue;',
      "  let result = {};",
      '  if (message.method === "initialize") result = { protocolVersion: 1, agentCapabilities: {} };',
      '  if (message.method === "session/new") {',
      '    await Bun.write(files[0] + "/transcript.jsonl", "");',
      '    for (const file of files.slice(1)) await Bun.write(file, "conversation");',
      "    result = { sessionId: id };",
      "  }",
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");',
      "}",
    ].join("\n"),
  );
  writeExecutableSync(`${bin}/agy`, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
  return bin;
}

test(
  "a run that is not kept removes the agent conversation it created, and nothing else of the agent's",
  () =>
    inFolder("seatd-check-forget-test-", async (folder) => {
      const root = `${folder}/root`;
      const own = conversationFilesOf(crypto.randomUUID(), folder);
      const id = own[0]?.slice(own[0].lastIndexOf("/") + 1) ?? "";
      const otherId = crypto.randomUUID();
      const other = conversationFilesOf(otherId, folder);
      const index = conversationIndexOf(folder);
      makeFolderSync(root);
      await Promise.all(writeConversation(other));
      writeSummariesIndex(index, [id, otherId]);
      await Bun.write(
        `${root}/harness-profiles.json`,
        JSON.stringify([
          { provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check: SHORT_TIMES } } } },
        ]),
      );
      const bin = conversingAgent(folder, { id, files: own });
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

      expect(own.length).toBeGreaterThan(0);
      expect(output).not.toContain("opened no conversation");
      expect(own.filter((path) => fileIdentitySync(path) !== undefined)).toEqual([]);
      expect(other.filter((path) => fileIdentitySync(path) === undefined)).toEqual([]);
      expect({ own: rowsOf(index, id), other: rowsOf(index, otherId) }).toEqual({
        own: { summaries: 0, search: 0 },
        other: { summaries: 1, search: 2 },
      });
    }),
  TEST_MS,
);

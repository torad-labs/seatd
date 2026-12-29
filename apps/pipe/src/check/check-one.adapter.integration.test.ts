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
import { realFolderOf } from "../adapters/host-files/real-place.adapter.ts";

/*
 * A kept check run, started from source as a person starts it with a relative `--keep`, against a scripted
 * agent whose wire carries credentials: a line with an MCP server's bearer header, a token field and a token in a URL, and
 * a bearer on its stderr. The scripted agent is the edge; the translator, the recorder and the check are this
 * build's own. This protects that nothing a kept run leaves on disk holds a credential, while the line that carried
 * one is still recorded, and that the run's working folder is one the `--sync-agy` mirror never copies. What a run
 * that is not kept does with the agent's conversation is in `check-one-forget.adapter.integration.test.ts`.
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

function serversLine(): string {
  return JSON.stringify({
    event: "status",
    status: {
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
    `#!/bin/sh\nprintf '%s\\n' '${serversLine()}'\necho 'agent: Authorization: Bearer ${CREDENTIAL}' >&2\nexec cat > /dev/null\n`,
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
        [process.execPath, PIPE, "--check", "antigravity", "--keep", "kept", "--root", root],
        {
          cwd: folder,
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
      // The folder a relative path is taken from is said by its real place, where macOS's /var is a link.
      expect(output).toContain(`run kept in ${realFolderOf(kept)}`);
      expect(files.map((file) => file.path)).toEqual(
        expect.arrayContaining(["wire.jsonl", "timeline.jsonl", "runs.json"]),
      );
      expect(files.filter((file) => file.text.includes(CREDENTIAL)).map((file) => file.path)).toEqual([]);
      expect(readTextSync(`${kept}/wire.jsonl`)).toContain("mcpServers");
      expect(readTextSync(`${kept}/wire.jsonl`)).toContain("[scrubbed]");
      expect(await isMirroredWorkspace(`${kept}/work`, () => undefined)).toBe(false);
    }),
  TEST_MS,
);

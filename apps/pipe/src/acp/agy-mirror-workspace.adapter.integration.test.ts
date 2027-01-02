import { afterAll, expect, test } from "bun:test";
import { createMirrorWorld, userLine } from "./_agy-mirror-world.ts";
import { syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyConversationSummary } from "./agy-mirror.types.ts";
import { isMirroredWorkspace, NO_MIRROR_MARK } from "./agy-mirror-workspace.adapter.ts";

/*
 * The `--sync-agy` mirror over real folders: it copies a conversation held in the person's folder into their project
 * list, and leaves out one held in a folder another program marked as its own, and one whose folder is gone. This
 * protects the person's project list from the conversations a program opens with `agy` for itself.
 */

const folders: string[] = [];

afterAll(async () => {
  for (const folder of folders.splice(0)) {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});

function summaryOf(conversationId: string, workspace: string): AgyConversationSummary {
  return {
    conversationId,
    title: conversationId,
    stepCount: 1,
    workspaceUris: JSON.stringify([`file://${workspace}`]),
  };
}

test("the mirror copies the person's conversations and leaves out another program's and a removed folder's", async () => {
  const made = await Bun.$`mktemp -d`.text();
  const folder = made.trim();
  folders.push(folder);
  const person = `${folder}/project`;
  const program = `${folder}/program`;
  await Bun.$`mkdir ${person} ${program}`.quiet();
  await Bun.write(`${program}/${NO_MIRROR_MARK}`, "");
  const warnings: string[] = [];
  const world = createMirrorWorld({
    conversations: [
      summaryOf("persons-chat", person),
      summaryOf("programs-chat", program),
      summaryOf("gone-chat", `${folder}/removed`),
    ],
    agyLogs: new Map([
      ["persons-chat", userLine("Hello")],
      ["programs-chat", userLine("Read all 132 pages before acting.")],
      ["gone-chat", userLine("Hello")],
    ]),
  });
  const deps = {
    ...world.deps,
    isWorkspaceDir: (cwd: string): Promise<boolean> =>
      isMirroredWorkspace(cwd, (message: string): void => {
        warnings.push(message);
      }),
  };

  await syncAgySessionsOnce(deps);

  expect([...world.claudeLogs.keys()]).toEqual(["persons-chat"]);
  expect([...world.sessionMaps.keys()]).toEqual(["persons-chat"]);
  expect(warnings).toEqual([]);
});

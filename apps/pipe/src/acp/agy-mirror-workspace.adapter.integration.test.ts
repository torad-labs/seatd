import { afterAll, expect, test } from "bun:test";
import {
  makeFolderSync,
  makePrivateFolderSync,
  removeFolderSync,
  writeOwnTextSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { CHECK_WORKSPACE_MARK, CHECK_WORKSPACE_MARK_TEXT } from "../check/check-workspace.policy.ts";
import { createMirrorWorld } from "./_agy-mirror-world.ts";
import { ASIDE_WORKSPACE_MARK, ASIDE_WORKSPACE_MARK_TEXT } from "./acp-aside.policy.ts";
import { syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyConversationSummary } from "./agy-mirror.types.ts";
import { isMirroredWorkspace, NO_MIRROR_MARK } from "./agy-mirror-workspace.adapter.ts";

/*
 * The `--sync-agy` mirror over real folders: it copies a conversation held in the person's folder into their project
 * list, and leaves out one held in a folder an agent check marked as its own, a session asked something aside in or
 * another program marked as its own, and one whose folder is gone. This
 * protects the person's project list from the conversations `seatd-pipe --check` opens with the real agent.
 */

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    removeFolderSync(folder);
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

function userStep(text: string): string {
  return `${JSON.stringify(
    Object.fromEntries([
      ["source", "USER_EXPLICIT"],
      ["type", "USER_INPUT"],
      ["created_at", "2026-12-17T06:30:00Z"],
      ["content", `<USER_REQUEST>\n${text}\n</USER_REQUEST>`],
    ]),
  )}\n`;
}

test("the mirror copies the person's conversations and leaves out an agent check's, one asked aside, another program's and a removed folder's", async () => {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-mirror-test-");
  folders.push(folder);
  const person = `${folder}/project`;
  const check = `${folder}/check/work`;
  const aside = `${folder}/aside`;
  const program = `${folder}/program`;
  makeFolderSync(person);
  makeFolderSync(check);
  makeFolderSync(aside);
  makeFolderSync(program);
  writeOwnTextSync(`${program}/${NO_MIRROR_MARK}`, "");
  writeOwnTextSync(`${check}/${CHECK_WORKSPACE_MARK}`, CHECK_WORKSPACE_MARK_TEXT);
  writePrivateFileSync(`${aside}/${ASIDE_WORKSPACE_MARK}`, ASIDE_WORKSPACE_MARK_TEXT);
  const warnings: string[] = [];
  const world = createMirrorWorld({
    conversations: [
      summaryOf("persons-chat", person),
      summaryOf("checks-chat", check),
      summaryOf("aside-chat", aside),
      summaryOf("programs-chat", program),
      summaryOf("gone-chat", `${folder}/removed`),
    ],
    agyLogs: new Map([
      ["persons-chat", userStep("Hello")],
      ["checks-chat", userStep("Reply with the single word DONE.")],
      ["aside-chat", userStep("What next?")],
      ["programs-chat", userStep("Read all 132 pages before acting.")],
      ["gone-chat", userStep("Hello")],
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

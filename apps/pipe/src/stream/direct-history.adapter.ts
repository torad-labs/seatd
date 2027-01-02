import { messageOf } from "@seatd/protocol/thrown-error";
import { claudeProjectFolderOf } from "../acp/acp-args.policy.ts";
import { claudeConfigDirOf, claudeTranscriptPathOf } from "../acp/acp-files.adapter.ts";
import { transcriptCopyOf } from "../acp/acp-transcript-rewind.policy.ts";
import { ownerRows } from "../adapters/host-files/agy-interactive-profile.adapter.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { missingLines } from "./direct-history.policy.ts";

interface ChatHistory {
  /** AGY's own profile, which holds its record of each conversation. */
  readonly profile: string;
  readonly version: string;
  /** The chat this one goes on from under another name, whose history comes first. */
  readonly from: string | undefined;
  log(line: string): void;
}

async function textAt(path: string): Promise<string> {
  const file = Bun.file(path);
  if (await file.exists()) {
    return await file.text();
  }
  return "";
}

/** Brings Claude Desktop's file of `conversation` up to AGY's own record of it. */
async function writeHistory(history: ChatHistory, conversation: string): Promise<void> {
  const cwd = process.cwd();
  const pathOf = (sessionId: string): string | undefined =>
    claudeTranscriptPathOf(claudeConfigDirOf(Bun.env), {
      projectSlug: claudeProjectFolderOf(cwd),
      sessionId,
    });
  const path = pathOf(conversation);
  const rows = ownerRows(
    `${history.profile}/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`,
  );
  if (path === undefined || rows === undefined) {
    return;
  }
  const { from, version } = history;
  let written = await textAt(path);
  let before = "";
  if (written === "" && from !== undefined && from !== conversation) {
    const earlier = await textAt(pathOf(from) ?? path);
    before = transcriptCopyOf(earlier, { sessionId: conversation, through: undefined }) ?? "";
    written = before;
  }
  const owner = { sessionId: conversation, cwd, version, entrypoint: "claude-desktop" };
  const lines = [before, ...missingLines(rows, written, owner)].filter((line) => line !== "");
  if (lines.length > 0) {
    appendFileTextSync(path, `${lines.join("\n")}\n`);
  }
}

/** Writes one after another, so each reads what the one before it wrote. A failure costs the chat nothing. */
function chatHistory(history: ChatHistory): (conversation: string | undefined) => Promise<void> {
  let last = Promise.resolve();
  return (conversation: string | undefined): Promise<void> => {
    if (conversation !== undefined && conversation !== "") {
      last = last
        .then(() => writeHistory(history, conversation))
        .catch((error: unknown) =>
          history.log(`seatd-pipe: the chat's history was not kept: ${messageOf(error)}`),
        );
    }
    return last;
  };
}

export { chatHistory };

#!/usr/bin/env bun
/**
 * Checks the law a Desktop turn on `agy` ends by against every conversation `agy` recorded on this machine: `agy`
 * writes no model step, its reply included, while a call of the step before has no result
 * (`apps/pipe/src/acp/agy-reply-law.policy.ts`). Run it after `agy` updates, since the turn's end rests on it:
 *
 *   bun scripts/agy-reply-law.ts [brain folder]
 *
 * The folder defaults to `~/.gemini/antigravity-cli/brain`. It prints counts, and for a breach the conversation's id
 * and the step's index, never what anyone wrote. Exits 1 on a breach, 2 when there is nothing to check.
 */
import {
  checkReplyLaw,
  createReplyLawTally,
  type ReplyLawBreach,
} from "../apps/pipe/src/acp/agy-reply-law.policy.ts";

const TRANSCRIPTS = "*/.system_generated/logs/transcript.jsonl";
const EXIT_CLEAN: number = 0;
const EXIT_BREACH: number = 1;
const EXIT_NOTHING: number = 2;

/** What the breaching step was: `agy`'s reply, or a step of further calls. */
function stepKindOf(breach: ReplyLawBreach): "reply" | "step" {
  if (breach.isReply) {
    return "reply";
  }
  return "step";
}

function brainFolder(): string {
  const [, , named] = Bun.argv;
  if (named !== undefined && named.length > 0) {
    return named;
  }
  return `${Bun.env.HOME ?? ""}/.gemini/antigravity-cli/brain`;
}

async function main(): Promise<number> {
  const root = brainFolder();
  const tally = createReplyLawTally();
  const breaches: string[] = [];
  let conversations = 0;
  for await (const path of new Bun.Glob(TRANSCRIPTS).scan({ cwd: root, dot: true })) {
    conversations += 1;
    const before = tally.breaches.length;
    checkReplyLaw(await Bun.file(`${root}/${path}`).text(), tally);
    const conversation = path.slice(0, path.indexOf("/"));
    for (const breach of tally.breaches.slice(before)) {
      breaches.push(
        `${conversation} step ${breach.stepIndex ?? "?"}: ${stepKindOf(breach)} with ${breach.openCalls} call(s) open`,
      );
    }
  }
  const { breaches: _listed, ...counts } = tally;
  console.log(JSON.stringify({ conversations, ...counts, breaches: breaches.length }));
  for (const line of breaches) {
    console.log(line);
  }
  if (conversations === 0) {
    console.error(`agy-reply-law: no transcript under ${root}`);
    return EXIT_NOTHING;
  }
  if (breaches.length > 0) {
    return EXIT_BREACH;
  }
  return EXIT_CLEAN;
}

process.exit(await main());

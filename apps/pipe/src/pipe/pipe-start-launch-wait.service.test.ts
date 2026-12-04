import { expect, test } from "bun:test";
import {
  CHILD,
  desktopArgs,
  FABLE_LAUNCH,
  kept,
  leaveAddressed,
  leaveCard,
  leaveNotice,
  NEON,
  NOW_MS,
  SOL,
  TITLE,
} from "./_pipe-start-scene.ts";
import { startArgsOf } from "./pipe-start-launch.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * How long a new session's launcher waits for the call that may have started it (32-pipe-seats.md section 2.1).
 * Claude Desktop launches a session and then answers the call that asked for it. For a session it gives a worktree
 * it first counts the commits the worktree lacks, and gives that count six seconds (`G1` beside `q1` in its
 * bundle), so its answer can follow the launch by that long. The launcher waits past that, so an answer Desktop is
 * still to give is never taken for none.
 */

/** The longest Desktop itself holds a start's answer after it launched the session. */
const DESKTOP_ANSWER_LAG_MS = 6000;
const NOTICE = "n.local_2c9c7404-6835-4311-8fff-b11ab2550f7c.call-1.json";

/**
 * The new session's launcher takes its first step on Desktop's own model, while Desktop answers the call beside it
 * `DESKTOP_ANSWER_LAG_MS` after the launch: `answered` is what the caller's launcher then does to the records.
 */
async function launchedWhileAnswerLags(
  store: StartRecordStore,
  answered: () => void,
): Promise<{ readonly args: readonly string[]; readonly said: readonly string[] }> {
  const said: string[] = [];
  let waitedMs = 0;
  let isAnswered = false;
  const args = await startArgsOf(
    {
      env: Object.fromEntries([
        ["CLAUDE_CODE_HOST_SESSION_ID", CHILD],
        ["CLAUDE_CODE_SESSION_NAME", TITLE],
      ]),
      err: (line: string): void => {
        said.push(line);
      },
      now: (): number => NOW_MS,
      sleep: (milliseconds: number): Promise<void> => {
        waitedMs += milliseconds;
        if (!isAnswered && waitedMs >= DESKTOP_ANSWER_LAG_MS) {
          isAnswered = true;
          answered();
        }
        return Promise.resolve();
      },
      startRecords: store,
    },
    desktopArgs({ model: FABLE_LAUNCH }),
  );
  return { args, said };
}

test("a session whose call Desktop answers as late as it ever does after the launch still starts on the model asked", async () => {
  const store = createMemoryStartRecords();
  leaveNotice(store, { model: NEON });
  const { args, said } = await launchedWhileAnswerLags(store, () => {
    leaveAddressed(store, { model: NEON });
    store.remove(NOTICE);
  });

  expect(args.join(" ")).toContain(`--model=${NEON}`);
  expect(said.filter((line) => line.includes("was not answered"))).toEqual([]);
});

test("a card clicked beside a call Desktop answers that late still starts on the card's model, and its record goes", async () => {
  const store = createMemoryStartRecords();
  leaveCard(store, { model: SOL });
  leaveNotice(store, { model: NEON });
  const { args, said } = await launchedWhileAnswerLags(store, () => {
    // The call started another session: its caller's launcher addresses that one, and withdraws the notice.
    store.remove(NOTICE);
  });

  expect(args.join(" ")).toContain(`--model=${SOL}`);
  expect(kept(store, "k")).toEqual([]);
  expect(said.filter((line) => line.includes("was not answered"))).toEqual([]);
});

test("a card clicked beside a same-titled notice whose caller never answers falls back safely, warns on stderr and keeps its card record", async () => {
  const store = createMemoryStartRecords();
  leaveCard(store, { model: SOL });
  leaveNotice(store, { model: NEON });
  const { args, said } = await launchedWhileAnswerLags(store, () => {
    // The caller launcher died before Desktop's answer reached it, so its notice never clears.
  });

  expect(args.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
  expect(kept(store, "k")).toHaveLength(1);
  expect(said.some((line) => line.includes("was not answered"))).toBe(true);
});

import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import { awaitDelivery, awaitValue } from "./_awaits.ts";
import { claudeSeatLauncher } from "./_claude-seat.ts";
import { createCleanups } from "./_cleanups.ts";
import { ACTUATED_OR_TERMINAL } from "./_fleet.ts";
import { type BootedDaemon, bootDaemon, drive, makeHome, refusalOf, unwrap } from "./_harness.ts";

/**
 * The latest input accepted for a run, from any path, defines its current work: a turn a host enters at the seat's
 * terminal, through `submit` or by pressing Enter on a draft through `submitDraft`, carries no work id, so it clears
 * the work an earlier message named, and a late Done for that work is refused, saying why. A look at the draft presses
 * nothing and clears nothing. Only the PTY is a fake: a Claude-like prompt box draws in the seat's terminal and takes
 * Enter as a turn.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const SEAT = "builder-a";
const ASKED = "build the parser";
const TYPED = "stop that and review the lexer instead";

interface Working {
  readonly daemon: BootedDaemon;
  readonly program: ClaudeBox;
  readonly asSeat: SeatdClient;
}

/** A seat that has been typed a message with the work id `task-1`, and has taken it as its turn. */
async function startWorking(): Promise<Working> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const programs = new Map<string, ClaudeBox>();
  const daemon = await bootDaemon(home, { launcher: claudeSeatLauncher(programs) });
  cleanups.add(async () => {
    await daemon.stop();
  });
  const { token } = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "claude" }));
  const asSeat = await daemon.connect(token);
  cleanups.add(() => {
    asSeat.close();
  });
  const sent = unwrap(await daemon.host.sendMessage({ seat: SEAT, text: ASKED, workId: "task-1" }));
  expect((await awaitDelivery(daemon, sent.messageId, { states: ACTUATED_OR_TERMINAL })).state).toBe(
    "actuated",
  );
  const program = programs.get(SEAT);
  if (program === undefined) {
    throw new Error("the seat's program was never started");
  }
  expect(program.turns()).toHaveLength(1);
  return { daemon, program, asSeat };
}

/** The work id the host reads as the run's current work, or undefined when it has none. */
async function currentWorkOf(daemon: BootedDaemon): Promise<string | undefined> {
  const now = unwrap(await daemon.host.result({ seat: SEAT }));
  expect(now).toMatchObject({ state: "running" });
  if ("workId" in now) {
    return now.workId;
  }
  return undefined;
}

test("a turn submitted at the terminal clears the work an earlier message named, and a late Done for it says why", async () => {
  const { daemon, program, asSeat } = await startWorking();
  expect(await currentWorkOf(daemon)).toBe("task-1");

  const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: SEAT, text: TYPED })));

  expect(receipt).toMatchObject({ isSubmitted: true });
  expect(program.turns().slice(1)).toEqual([TYPED]);
  expect(await currentWorkOf(daemon)).toBeUndefined();
  expect(
    refusalOf(await asSeat.done({ result: "the parser is built", workId: "task-1" })).reason,
  ).toStartWith("work-superseded:");
});

test("a look at a draft leaves the run's work; Enter pressed on the draft clears it", async () => {
  const { daemon, program, asSeat } = await startWorking();
  program.setBox(TYPED);

  const seen = unwrap(await drive(daemon.root, daemon.host.submitDraft({ seat: SEAT })));
  expect(seen).toMatchObject({ outcome: "draft", enterPresses: 0 });
  expect(await currentWorkOf(daemon)).toBe("task-1");
  if (seen.draft === undefined) {
    throw new Error("the look reported no draft");
  }

  const pressed = unwrap(
    await drive(daemon.root, daemon.host.submitDraft({ seat: SEAT, draft: seen.draft.id })),
  );

  expect(pressed).toMatchObject({ outcome: "submitted", enterPresses: 1 });
  expect(program.turns().slice(1)).toEqual([TYPED]);
  expect(await currentWorkOf(daemon)).toBeUndefined();
  expect(
    refusalOf(await asSeat.done({ result: "the parser is built", workId: "task-1" })).reason,
  ).toStartWith("work-superseded:");
});

test("a submit or draft press that sends no key restores the run's work when nothing else changed it", async () => {
  const { daemon, program, asSeat } = await startWorking();
  expect(await currentWorkOf(daemon)).toBe("task-1");

  const marker = "\u001b[201~";
  expect(
    refusalOf(await drive(daemon.root, daemon.host.submit({ seat: SEAT, text: `a${marker}b` }))).error,
  ).toBe("SPAWN_FAILED");
  expect(await currentWorkOf(daemon)).toBe("task-1");

  program.setBox(TYPED);
  const notEmpty = unwrap(await drive(daemon.root, daemon.host.submit({ seat: SEAT, text: "other" })));
  expect(notEmpty).toMatchObject({ isSubmitted: false, attempts: 0 });
  expect(await currentWorkOf(daemon)).toBe("task-1");

  const changed = unwrap(
    await drive(daemon.root, daemon.host.submitDraft({ seat: SEAT, draft: "0000000000000000" })),
  );
  expect(changed).toMatchObject({ outcome: "draftChanged", enterPresses: 0 });
  expect(await currentWorkOf(daemon)).toBe("task-1");
  expect(program.turns()).toHaveLength(1);
  expect(unwrap(await asSeat.done({ result: "the parser is built", workId: "task-1" }))).toMatchObject({
    workId: "task-1",
    isRepeated: false,
  });
});

test("a submit that sends no key does not restore work if another input arrived while it ran", async () => {
  const { daemon, program, asSeat } = await startWorking();
  program.setBox(TYPED);
  const secondHost = await daemon.connect(daemon.hostToken);
  cleanups.add(() => {
    secondHost.close();
  });

  const pending = daemon.host.submit({ seat: SEAT, text: "other" });
  await awaitValue(
    daemon,
    async () => {
      const now = unwrap(await secondHost.result({ seat: SEAT }));
      if (now.state === "running" && now.workId === undefined) {
        return true;
      }
    },
    { what: "submit cleared current work" },
  );
  unwrap(await secondHost.sendMessage({ seat: SEAT, text: "an intervening follow-up" }));
  const notEmpty = unwrap(await drive(daemon.root, pending));

  expect(notEmpty).toMatchObject({ isSubmitted: false, attempts: 0 });
  expect(await currentWorkOf(daemon)).toBeUndefined();
  expect(
    refusalOf(await asSeat.done({ result: "the parser is built", workId: "task-1" })).reason,
  ).toStartWith("work-superseded:");
});

test("while a run is closing after Done, submit and submitDraft with a draft are refused seat-closing and a look still works", async () => {
  const { daemon, program, asSeat } = await startWorking();
  program.setBox(TYPED);
  const seen = unwrap(await drive(daemon.root, daemon.host.submitDraft({ seat: SEAT })));
  if (seen.draft === undefined) {
    throw new Error("the look reported no draft");
  }
  unwrap(await asSeat.done({ result: "the parser is built", workId: "task-1" }));

  const refusedSubmit = refusalOf(await drive(daemon.root, daemon.host.submit({ seat: SEAT, text: TYPED })));
  expect(refusedSubmit.error).toBe("BACKEND_DENIED");
  expect(refusedSubmit.reason).toStartWith("seat-closing:");

  const refusedPress = refusalOf(
    await drive(daemon.root, daemon.host.submitDraft({ seat: SEAT, draft: seen.draft.id })),
  );
  expect(refusedPress.error).toBe("BACKEND_DENIED");
  expect(refusedPress.reason).toStartWith("seat-closing:");

  const stillLook = unwrap(await drive(daemon.root, daemon.host.submitDraft({ seat: SEAT })));
  expect(stillLook).toMatchObject({ outcome: "draft", enterPresses: 0, draft: { id: seen.draft.id } });
  expect(program.turns()).toHaveLength(1);
});

import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  typed,
} from "./_pipe-clear-scene.ts";
import { PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { switchPlan } from "./_pipe-switch-scene.ts";

/*
 * A clear that starts while the launcher registers its seat with a seatd that restarted. seatd goes by what it is told
 * last of the program and of the replacement its conversation began in, so that must be true of the program that runs.
 */

const ARGS = launchArgsOn(GEMINI);
const PLANNED = switchPlan(PROGRAM, ARGS);

type Session = Parameters<Parameters<typeof onSession>[1]>[0];

/** The session's launcher has lost seatd, and the next one leaves its `verb` unanswered. */
async function registeringWith(session: Session, verb: "identify" | "pipeSpawn"): Promise<void> {
  const { daemon, first } = session;
  first?.say(initOf(OLD_ID, GEMINI));
  const held = { pipeSpawn: PLANNED, identify: UNKNOWN_TOKEN, [verb]: "never" as const };
  const before = daemon.sent(verb).length;
  daemon.restart(held);
  await until(() => daemon.sent(verb).length > before, `the launcher sent ${verb}`);
}

async function clears({ host, first }: Session): Promise<void> {
  host.send(`${typed("/clear")}\n`);
  await answerDrain(first);
  await until(() => host.started.length === 2, "the fresh program was started");
  await until(() => inputOf(host.started[1]).includes('"initialize"'), "the fresh program took over");
  answerInitialize(host.started[1]);
}

/** What seatd was told last of the program that runs, by a registration. */
function lastRegistered({ daemon }: Session): unknown {
  return daemon.sent("pipeSpawn").at(-1)?.adopt;
}

for (const verb of ["identify", "pipeSpawn"] as const) {
  test(`a clear while seatd has not answered the launcher's ${verb} is told once it has`, async () => {
    await onSession(ARGS, async (session) => {
      const { daemon, host, running } = session;
      await registeringWith(session, verb);
      await clears(session);
      const [, fresh] = host.started;
      daemon.offer({ pipeSpawn: PLANNED, identify: UNKNOWN_TOKEN }[verb], verb);
      await Bun.sleep(300);
      console.log(verb, JSON.stringify(daemon.sent("pipeSpawn").map((a) => a.adopt)), JSON.stringify(daemon.reports()), fresh?.pid);
      expect(lastRegistered(session)).toMatchObject({ pid: fresh?.pid ?? 0, replacement: 1, conversationSince: 1 });
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });
}

test("a registration asked for while a clear is under way tells nothing until the clear is over", async () => {
  await onSession(ARGS, async (session) => {
    const { daemon, host, first, running } = session;
    await registeringWith(session, "identify");
    host.holdLooks();
    host.onStart(() => undefined);
    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === 2, "the fresh program was started");
    daemon.offer(UNKNOWN_TOKEN, "identify");
    await Bun.sleep(300);
    console.log("under way", JSON.stringify(daemon.sent("pipeSpawn").map((a) => a.adopt)), JSON.stringify(daemon.reports()));
    expect(daemon.sent("pipeSpawn")).toHaveLength(1);
    host.started[1]?.moveTo(SCOPE);
    host.releaseLooks();
    await until(() => daemon.sent("pipeSpawn").length === 2, "registered after the clear");
    expect(lastRegistered(session)).toMatchObject({
      pid: host.started[1]?.pid ?? 0,
      replacement: 1,
      conversationSince: 1,
    });
    host.started[1]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

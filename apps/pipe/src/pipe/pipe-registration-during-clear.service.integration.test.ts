import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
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
 * A clear that begins while the launcher registers its seat with a seatd that restarted. The launcher has no connection
 * to report the clear on, and seatd goes by the last registration: the program that runs, and the replacement its
 * conversation began in. Told of the old conversation under the new replacement's number, seatd would hand a message
 * sent before the clear to the conversation after it.
 */

const ARGS = launchArgsOn(GEMINI);
const PLANNED = switchPlan(PROGRAM, ARGS);
/** How long a launcher is given to send a registration it should not. */
const PAUSE_MS = 100;
/** The registration is of the conversation the fresh program began, not of the one before it. */
const FRESH = { adopt: { replacement: 1, conversationSince: 1 }, code: 0 };

type Session = Parameters<Parameters<typeof onSession>[1]>[0];

/** The launcher registers with the next seatd, which leaves its `verb` unanswered until the test calls what this answers. */
async function registering(
  { daemon, first }: Session,
  verb: "identify" | "pipeSpawn",
): Promise<{ answer(): void }> {
  first?.say(initOf(OLD_ID, GEMINI));
  const answers = { identify: UNKNOWN_TOKEN, pipeSpawn: PLANNED };
  const script: Record<"identify" | "pipeSpawn", JsonValue> = { ...answers };
  script[verb] = "never";
  const before = daemon.sent(verb).length;
  daemon.restart(script);
  await until(() => daemon.sent(verb).length > before, `the launcher sent ${verb}`);
  return {
    answer: (): void => {
      script[verb] = answers[verb];
      daemon.offer(answers[verb], verb);
    },
  };
}

/** Ends the session once seatd was given a registration of the fresh program. That registration, and the exit code. */
async function endedRegistered({
  daemon,
  host,
  running,
}: Session): Promise<{ readonly adopt: unknown; readonly code: number }> {
  const [, fresh] = host.started;
  await until(
    () => JSON.stringify(daemon.sent("pipeSpawn").at(-1)?.adopt ?? null).includes(`"pid":${fresh?.pid},`),
    "the fresh program was registered",
  );
  const adopt = daemon.sent("pipeSpawn").at(-1)?.adopt;
  fresh?.end({ code: 0, signal: undefined });
  return { adopt, code: await running };
}

async function takesOver({ host }: Session): Promise<void> {
  const [, fresh] = host.started;
  await until(() => inputOf(fresh).includes('"initialize"'), "the fresh program took over");
  answerInitialize(fresh);
}

test("a clear made while seatd has not answered a registration is told in the next one", async () => {
  await onSession(ARGS, async (session) => {
    const { host, first } = session;
    const seatd = await registering(session, "pipeSpawn");
    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === 2, "the fresh program was started");
    await takesOver(session);
    seatd.answer();
    expect(await endedRegistered(session)).toMatchObject(FRESH);
  });
});

test("a clear that begins once the registration has looked for one is registered only when it is over", async () => {
  await onSession(ARGS, async (session) => {
    const { daemon, host, first } = session;
    const seatd = await registering(session, "identify");
    // The fresh program does not reach its scope yet, so the clear stays under way.
    host.onStart((): void => host.holdLooks());
    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === 2, "the fresh program was started");
    seatd.answer();
    await Bun.sleep(PAUSE_MS);
    expect(daemon.sent("pipeSpawn")).toHaveLength(1);
    host.started[1]?.moveTo(SCOPE);
    host.releaseLooks();
    await takesOver(session);
    expect(await endedRegistered(session)).toMatchObject(FRESH);
  });
});

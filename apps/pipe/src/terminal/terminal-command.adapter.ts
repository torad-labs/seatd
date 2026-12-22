import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { framed, Lines, recordOf } from "../adapters-v2/pipe-lines.policy.ts";
import { SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { TerminalBridge } from "./terminal-bridge.service.ts";
import type { TerminalEvent, TerminalInput } from "./terminal-bridge.types.ts";
import { type Connect, ConnectedTerminal } from "./terminal-daemon.service.ts";

const TERMINAL_MODE_FLAG = "--terminal";
/** The terminal's seat, by its session's: the daemon ends the one with the other (managed-terminal.service.ts). */
const TERMINAL_SUFFIX = "-tty";
const USAGE_EXIT = 2;
const USAGE = `usage, inside a seat: seatd-pipe ${TERMINAL_MODE_FLAG} -- PROGRAM [ARGUMENTS]\n`;

/** This session's environment. The daemon drops what made it this session, since the terminal is a seat of its own. */
function programEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function inputOf(line: string): TerminalInput | undefined {
  const input = recordOf(line);
  if (typeof input?.id === "string" && typeof input.text === "string") {
    return { id: input.id, text: input.text };
  }
  return undefined;
}

async function* inputs(): AsyncGenerator<TerminalInput> {
  const lines = new Lines();
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    yield* lines
      .push(decoder.decode(chunk, { stream: true }))
      .map(inputOf)
      .filter((input) => input !== undefined);
  }
}

/** Sends what arrives, in order, until the launcher closes the input. */
async function sendAll(bridge: TerminalBridge): Promise<void> {
  for await (const input of inputs()) {
    await bridge.send(input);
  }
  bridge.finish();
}

function fail(reason: string): number {
  process.stderr.write(`seatd-pipe: ${reason}\n`);
  return 1;
}

/** `seatd-pipe --terminal -- PROGRAM ...`: runs a program in a terminal seat beside this one, for its launcher. */
async function runTerminal(args: readonly string[], connect: Connect): Promise<number> {
  const [separator, program, ...rest] = args;
  const own = Bun.env[SEATD_VARIABLE.seat.current];
  if (separator !== "--" || program === undefined || own === undefined) {
    process.stderr.write(USAGE);
    return USAGE_EXIT;
  }
  const seat = `${own}${TERMINAL_SUFFIX}`;
  const daemon = new ConnectedTerminal(connect, seat);
  const started = await daemon.start({
    seat,
    argv: [program, ...rest],
    cwd: process.cwd(),
    env: programEnvironment(Bun.env),
  });
  if (started.kind === "refused") {
    return fail(`the terminal did not start: ${started.reason}`);
  }
  if (started.kind === "unanswered") {
    return fail("the terminal did not start: the daemon did not answer");
  }
  const bridge = new TerminalBridge(daemon, {
    timer: SYSTEM_TIMER,
    say: (event: TerminalEvent): void => {
      process.stdout.write(framed(event));
    },
  });
  const stopping = Promise.withResolvers<void>();
  process.once("SIGTERM", stopping.resolve);
  process.once("SIGINT", stopping.resolve);
  await Promise.race([Promise.all([sendAll(bridge), bridge.follow()]), stopping.promise]);
  await daemon.stop();
  return 0;
}

export { runTerminal, TERMINAL_MODE_FLAG };

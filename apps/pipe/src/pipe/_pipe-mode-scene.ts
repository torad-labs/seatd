import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/* A Desktop pipe seat launched in a permission mode: the lines that ask for, answer and say a mode, and its edges. */

const MODE_FLAG = "--permission-mode";
const SECOND_LAUNCH = 2;

function askLine(id: string, mode: string): string {
  return `{"type":"control_request","request_id":"${id}","request":{"subtype":"set_permission_mode","mode":"${mode}"}}`;
}

function answerLine(id: string, answer: "success" | "error"): string {
  if (answer === "error") {
    return `{"type":"control_response","response":{"subtype":"error","request_id":"${id}","error":"refused"}}`;
  }
  return `{"type":"control_response","response":{"subtype":"success","request_id":"${id}","response":{}}}`;
}

function saidLine(mode: string): string {
  return `{"type":"system","subtype":"status","status":null,"permissionMode":"${mode}","session_id":"s-1"}`;
}

/** What Desktop was told of request `id`: the subtype of each answer it was handed. */
function toldOf(seen: readonly string[], id: string): readonly string[] {
  return seen
    .filter((line) => line.includes('"control_response"') && line.includes(`"request_id":"${id}"`))
    .map((line) => {
      if (line.includes('"subtype":"success"')) {
        return "success";
      }
      return "error";
    });
}

/** The modes named on a program's argv, in either spelling of the flag. */
function modesOn(argv: readonly string[]): readonly string[] {
  return argv.flatMap((arg, index) => {
    if (arg === MODE_FLAG) {
      return [argv[index + 1] ?? ""];
    }
    if (arg.startsWith(`${MODE_FLAG}=`)) {
      return [arg.slice(MODE_FLAG.length + 1)];
    }
    return [];
  });
}

/** The edges of a seat whose first program runs: Desktop's side, and every program the launcher started. */
interface ModeEdges {
  readonly host: Host;
  /** Every line Desktop was handed. */
  seen(): readonly string[];
}

async function untilRead(program: FakeProcess | undefined, text: string): Promise<void> {
  await until(() => program?.read?.join("").includes(text) === true, `the program read ${text}`);
}

/**
 * Runs `play` against a seat launched in `launched`, then ends the last program started. Gives what `play` gave; the
 * launcher must end cleanly.
 */
async function inModeScene<Played>(
  launched: string,
  play: (edges: ModeEdges) => Promise<Played>,
): Promise<Played> {
  const args = [...PLAIN_ARGS, `${MODE_FLAG}=${launched}`];
  let played: { readonly value: Played } | undefined;
  await inScene({ pipeSpawn: switchPlan(PROGRAM, args) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    played = { value: await play({ host, seen: (): readonly string[] => desktop.seen() }) };
    host.close();
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    if ((await running) !== 0) {
      throw new Error("the launcher did not end cleanly");
    }
  });
  if (played === undefined) {
    throw new Error("the scene ended before it was played");
  }
  return played.value;
}

/** Switches the seat to the translator and accepts the switch. Gives the modes the replacement was started with. */
async function modesAfterSwitch(host: Host): Promise<readonly string[]> {
  host.send(`${SET_TRANSLATOR}\n`);
  await until(() => host.started.length === SECOND_LAUNCH, "the replacement started");
  const [, next] = host.started;
  await acceptSwitch(next, "r1");
  return modesOn(next?.argv ?? []);
}

export type { ModeEdges };
export { answerLine, askLine, inModeScene, modesAfterSwitch, modesOn, saidLine, toldOf, untilRead };

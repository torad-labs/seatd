import { describe, expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The permission mode a replacement program is started in follows what became of each mode Desktop asked for, not
 * the asking. A mode the program refused, or never answered before it was replaced, is not handed to the program
 * after it, unless it could only restrict the session: moving to plan, or off bypass. Each case reads two edges:
 * what Desktop was told of each request, and the mode on the replacement's argv. That argv is a seed, not a reading
 * of the mode the replacement runs in.
 */

const MODE_FLAG = "--permission-mode";
const SECOND_LAUNCH = 2;

type Answer = "success" | "error" | "none";
/** One thing done before the switch: a mode asked and how the program answers, or a mode the program says. */
type Step =
  | {
      readonly ask: string;
      readonly answer: Answer;
      /** A mode the program says before it answers. */
      readonly first?: string;
    }
  | { readonly said: string };

const UNANSWERED_BEYOND_KEPT = 32;

interface Row {
  readonly name: string;
  readonly launched: string;
  readonly steps: readonly Step[];
  /** The mode on the replacement's argv. */
  readonly seeded: string;
}

const ROWS: readonly Row[] = [
  {
    name: "a mode the program accepted is the replacement's",
    launched: "default",
    steps: [{ ask: "plan", answer: "success" }],
    seeded: "plan",
  },
  {
    name: "a move to plan the program refused is still asked of the replacement",
    launched: "default",
    steps: [{ ask: "plan", answer: "error" }],
    seeded: "plan",
  },
  {
    name: "a move out of plan the program accepted is the replacement's",
    launched: "plan",
    steps: [{ ask: "default", answer: "success" }],
    seeded: "default",
  },
  {
    name: "a move out of plan the program refused leaves the replacement in plan",
    launched: "plan",
    steps: [{ ask: "default", answer: "error" }],
    seeded: "plan",
  },
  {
    name: "a bypass the program refused is not the replacement's",
    launched: "default",
    steps: [{ ask: "bypassPermissions", answer: "error" }],
    seeded: "default",
  },
  {
    name: "a mode of no known direction the program refused is not the replacement's",
    launched: "default",
    steps: [{ ask: "acceptEdits", answer: "error" }],
    seeded: "default",
  },
  {
    name: "a move off bypass the program refused is still asked of the replacement",
    launched: "bypassPermissions",
    steps: [{ ask: "default", answer: "error" }],
    seeded: "default",
  },
  {
    name: "a refusal goes back to the mode last accepted",
    launched: "default",
    steps: [
      { ask: "plan", answer: "success" },
      { ask: "default", answer: "error" },
    ],
    seeded: "plan",
  },
  {
    name: "a refused bypass after an accepted mode leaves the accepted mode",
    launched: "default",
    steps: [
      { ask: "acceptEdits", answer: "success" },
      { ask: "bypassPermissions", answer: "error" },
    ],
    seeded: "acceptEdits",
  },
  {
    name: "a bypass the program never answered is not the replacement's",
    launched: "default",
    steps: [{ ask: "bypassPermissions", answer: "none" }],
    seeded: "default",
  },
  {
    name: "a move out of plan the program never answered leaves the replacement in plan",
    launched: "plan",
    steps: [{ ask: "default", answer: "none" }],
    seeded: "plan",
  },
  {
    name: "a move to plan the program never answered is still asked of the replacement",
    launched: "bypassPermissions",
    steps: [{ ask: "plan", answer: "none" }],
    seeded: "plan",
  },
  {
    name: "a refusal goes back to the mode the program said it was in",
    launched: "default",
    steps: [{ said: "acceptEdits" }, { ask: "bypassPermissions", answer: "error" }],
    seeded: "acceptEdits",
  },
  {
    name: "the mode the program says after a refusal is the replacement's",
    launched: "default",
    steps: [{ ask: "bypassPermissions", answer: "error" }, { said: "acceptEdits" }],
    seeded: "acceptEdits",
  },
  {
    name: "a mode the program said before it accepted another is the earlier word",
    launched: "bypassPermissions",
    steps: [{ ask: "default", answer: "success", first: "bypassPermissions" }],
    seeded: "default",
  },
  {
    name: "a bypass never answered is not the replacement's however many requests follow it unanswered",
    launched: "default",
    steps: [
      { ask: "bypassPermissions", answer: "none" },
      ...Array.from({ length: UNANSWERED_BEYOND_KEPT }, (): Step => ({ ask: "acceptEdits", answer: "none" })),
    ],
    seeded: "default",
  },
];

function askLine(id: string, mode: string): string {
  return `{"type":"control_request","request_id":"${id}","request":{"subtype":"set_permission_mode","mode":"${mode}"}}`;
}

function answerLine(id: string, answer: Answer): string {
  if (answer === "error") {
    return `{"type":"control_response","response":{"subtype":"error","request_id":"${id}","error":"mode refused"}}`;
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

/** The edges one step is played at. */
interface Stage {
  /** Desktop sends a line to the launcher. */
  send(line: string): void;
  /** The running program writes a line. */
  say(line: string): void;
  /** Whether the running program has read `text`. */
  hasRead(text: string): boolean;
  /** Every line Desktop was handed. */
  seen(): readonly string[];
}

/** Plays one step before the switch. Says how the program answered when the step asked for a mode under `id`. */
async function play(stage: Stage, step: Step, id: string): Promise<Answer | undefined> {
  if ("said" in step) {
    stage.say(saidLine(step.said));
    await until(() => stage.seen().includes(saidLine(step.said)), "the program's mode reached Desktop");
    return undefined;
  }
  stage.send(`${askLine(id, step.ask)}\n`);
  await until(() => stage.hasRead(askLine(id, step.ask)), "the program was asked");
  if (step.first !== undefined) {
    stage.say(saidLine(step.first));
  }
  if (step.answer !== "none") {
    stage.say(answerLine(id, step.answer));
    await until(() => toldOf(stage.seen(), id).length > 0, "Desktop was told the answer");
  }
  return step.answer;
}

describe("the mode a replacement program is started in", () => {
  test.each(ROWS)("$name", async (row) => {
    const args = [...PLAIN_ARGS, `${MODE_FLAG}=${row.launched}`];
    await inScene({ pipeSpawn: switchPlan(PROGRAM, args) }, async ({ daemon, host, deps }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, args), desktop.deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      const [first] = host.started;
      const asked: { readonly id: string; readonly answer: Answer }[] = [];
      const stage: Stage = {
        send: (line: string): void => host.send(line),
        say: (line: string): void => first?.say(line),
        hasRead: (text: string): boolean => first?.read?.join("").includes(text) === true,
        seen: (): readonly string[] => desktop.seen(),
      };
      for (const step of row.steps) {
        const id = `m${asked.length + 1}`;
        const answer = await play(stage, step, id);
        if (answer !== undefined) {
          asked.push({ id, answer });
        }
      }

      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "the replacement started");
      const [, next] = host.started;
      const seeded = modesOn(next?.argv ?? []);
      await acceptSwitch(next, "r1");
      await until(
        () => asked.every(({ id }) => toldOf(desktop.seen(), id).length > 0),
        "every request was answered",
      );
      const told = asked.map(({ id }) => toldOf(desktop.seen(), id));
      host.close();
      next?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);

      // A request the replaced program left unanswered is answered for it: it failed.
      expect(told).toEqual(asked.map(({ answer }) => [answer.replace("none", "error")]));
      expect(seeded).toEqual([row.seeded]);
    });
  });
});

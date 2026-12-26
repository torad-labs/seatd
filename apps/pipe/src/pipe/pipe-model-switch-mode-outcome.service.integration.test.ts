import { expect, test } from "bun:test";
import { inputOf } from "./_pipe-clear-scene.ts";
import {
  answerLine,
  askLine,
  inModeScene,
  type ModeEdges,
  modesAfterSwitch,
  saidLine,
  toldOf,
  untilRead,
} from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";

/*
 * The permission mode a replacement program is started in follows what became of each mode Desktop asked for, not
 * the asking. A mode the program refused, or never answered before it was replaced, is not handed to the program
 * after it as its seed, unless it could only restrict the session: moving to plan, or off bypass. One never answered is
 * asked of that program, which answers it itself. Each case reads two edges:
 * what Desktop was told of each request, and the mode on the replacement's argv. That argv is a seed, not a reading
 * of the mode the replacement runs in.
 */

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

interface Rule {
  readonly invariant: string;
  readonly cases: readonly Row[];
}

const RULES: readonly Rule[] = [
  {
    invariant: "an accepted mode becomes the seed, even over earlier requests still waiting",
    cases: [
      {
        name: "a mode the program accepted is the replacement's",
        launched: "default",
        steps: [{ ask: "plan", answer: "success" }],
        seeded: "plan",
      },
      {
        name: "a move out of plan the program accepted is the replacement's",
        launched: "plan",
        steps: [{ ask: "default", answer: "success" }],
        seeded: "default",
      },
      {
        name: "a mode the program accepted stands over an earlier request it never answered",
        launched: "default",
        steps: [
          { ask: "plan", answer: "none" },
          { ask: "acceptEdits", answer: "success" },
        ],
        seeded: "acceptEdits",
      },
      {
        name: "a bypass the program accepted stands over an earlier request it never answered",
        launched: "default",
        steps: [
          { ask: "acceptEdits", answer: "none" },
          { ask: "bypassPermissions", answer: "success" },
        ],
        seeded: "bypassPermissions",
      },
    ],
  },
  {
    invariant: "refused or unanswered relaxations never replace the launch mode",
    cases: [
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
    ],
  },
  {
    invariant: "a restriction survives even without acceptance",
    cases: [
      {
        name: "a move to plan the program refused is still asked of the replacement",
        launched: "default",
        steps: [{ ask: "plan", answer: "error" }],
        seeded: "plan",
      },
      {
        name: "a move off bypass the program refused is still asked of the replacement",
        launched: "bypassPermissions",
        steps: [{ ask: "default", answer: "error" }],
        seeded: "default",
      },
      {
        name: "a move to plan the program never answered is still asked of the replacement",
        launched: "bypassPermissions",
        steps: [{ ask: "plan", answer: "none" }],
        seeded: "plan",
      },
    ],
  },
  {
    invariant: "a refusal preserves the last accepted mode",
    cases: [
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
    ],
  },
  {
    invariant: "a program's changed status wins over a refused request in either order",
    cases: [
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
    ],
  },
  {
    invariant: "repeating the original bypass does not override a move off it",
    cases: [
      {
        name: "a mode the program said before it accepted another is the earlier word",
        launched: "bypassPermissions",
        steps: [{ ask: "default", answer: "success", first: "bypassPermissions" }],
        seeded: "default",
      },
      {
        name: "the bypass the program says it is still in does not drop a refused move off it",
        launched: "bypassPermissions",
        steps: [{ ask: "default", answer: "error", first: "bypassPermissions" }],
        seeded: "default",
      },
    ],
  },
  {
    invariant: "overflow cannot promote a discarded unanswered bypass",
    cases: [
      {
        name: "a bypass never answered is not the replacement's however many requests follow it unanswered",
        launched: "default",
        steps: [
          { ask: "bypassPermissions", answer: "none" },
          ...Array.from(
            { length: UNANSWERED_BEYOND_KEPT },
            (): Step => ({ ask: "acceptEdits", answer: "none" }),
          ),
        ],
        seeded: "default",
      },
    ],
  },
];

async function requestModes({ host, seen }: ModeEdges, steps: readonly Step[]): Promise<Map<string, string>> {
  const [first] = host.started;
  const answers = new Map<string, string>();
  for (const step of steps) {
    if ("said" in step) {
      first?.say(saidLine(step.said));
      await until(() => seen().includes(saidLine(step.said)), "the program's mode reached Desktop");
    } else {
      const id = `m${answers.size + 1}`;
      const line = askLine(id, step.ask);
      host.send(`${line}\n`);
      await untilRead(first, line);
      if (step.first !== undefined) {
        first?.say(saidLine(step.first));
      }
      if (step.answer !== "none") {
        first?.say(answerLine(id, step.answer));
        await until(() => toldOf(seen(), id).length > 0, `Desktop answered ${id}`);
      }
      answers.set(id, step.answer.replace("none", "error"));
    }
  }

  return answers;
}

test("each replacement seed reflects the last effective mode, with every request answered exactly once", async () => {
  for (const { invariant, cases } of RULES) {
    for (const row of cases) {
      const label = `${invariant}: ${row.name}`;
      const result = await inModeScene(row.launched, async ({ host, seen }) => {
        const answers = await requestModes({ host, seen }, row.steps);
        const seeded = await modesAfterSwitch(host);
        const ids = [...answers.keys()];
        const [, replacement] = host.started;
        // What the first program left unanswered is the replacement's to answer. A request a later one overtook is not
        // asked again, and is answered for the first program.
        for (const id of ids) {
          await until(
            () => toldOf(seen(), id).length > 0 || inputOf(replacement).includes(`"${id}"`),
            `${label}: ${id} answered or asked again`,
          );
          if (toldOf(seen(), id).length === 0) {
            replacement?.say(answerLine(id, "error"));
          }
        }
        await until(
          () => ids.every((id) => toldOf(seen(), id).length > 0),
          `${label}: every request answered`,
        );
        return { seeded, seen, answers };
      });
      expect(result.seeded, label).toEqual([row.seeded]);
      for (const [id, answer] of result.answers) {
        expect(toldOf(result.seen(), id), `${label}: ${id}`).toEqual([answer]);
      }
    }
  }
});

test("a mode a later accepted one overtook is not asked of the replacement, which would undo the later one", async () => {
  await inModeScene("default", async ({ host, seen }) => {
    await requestModes({ host, seen }, [
      { ask: "acceptEdits", answer: "none" },
      { ask: "plan", answer: "success" },
    ]);
    expect(await modesAfterSwitch(host)).toEqual(["plan"]);
    expect(inputOf(host.started[1])).not.toContain('"m1"');
    expect(toldOf(seen(), "m1")).toEqual(["error"]);
  });
});

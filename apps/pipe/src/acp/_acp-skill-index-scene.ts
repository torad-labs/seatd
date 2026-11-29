import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import {
  appendedPromptOf,
  blocksOfPrompt,
  callsOf,
  commandRowsOf,
  createSkillsAgy,
  finishSkills,
  helloWithAppend,
  initializeSkills,
  promptCallsOf,
  startSkillsWorld,
  userLine,
  userTurnIn,
} from "./_acp-skills-scene.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";
import type { SkillCatalog } from "./acp-skills.adapter.ts";

/*
 * What the skill-index integration tests share: a skill document, the real path a link leads to, and one new
 * session opened over a catalog that read folders the test wrote, saying what `agy` and Desktop were each given.
 */

/** What Desktop's menu shows for a skill whose document lies outside the project and the person's folders. */
function outsideMenu(file: string, description = ""): string {
  const where = `Outside this project: ${file}`;
  if (description.length === 0) {
    return where;
  }
  return `${where} — ${description}`;
}

/** A skill document whose frontmatter describes it. */
function described(description: string, body = "Body\n"): string {
  return `---\ndescription: ${description}\n---\n${body}`;
}

/** The real path, links followed, or the path itself when nothing is there. */
async function realOf(path: string): Promise<string> {
  return (await realPathOf(path)) ?? path;
}

interface Opened {
  /** The skill index `agy` was given as the new session's appended system prompt, line by line. */
  readonly index: readonly string[];
  /** What Desktop's slash menu offers: each name the person can type, with the description shown. */
  readonly menu: ReadonlyMap<string, string | undefined>;
  /** The text `agy` was prompted with, one entry per typed line. */
  readonly sent: readonly string[];
}

/** Opens a new session over the catalog, types each line of `typed`, and says what each side was given. */
async function openedOver(catalog: SkillCatalog, typed: readonly string[] = []): Promise<Opened> {
  const agy = createSkillsAgy({ hello: helloWithAppend(true), rosterOnOpen: [] });
  const world = startSkillsWorld({ agy, discoverSkills: () => catalog.load() });
  const reply = await initializeSkills(world);
  for (const [at, text] of typed.entries()) {
    await userTurnIn(world, userLine(`u-${at}`, text));
  }
  await finishSkills(world);
  return {
    index: (appendedPromptOf(callsOf(agy, "session/new")[0]) ?? "").split("\n"),
    menu: new Map(
      commandRowsOf(reply).map((row) => [stringField(row, "name") ?? "", stringField(row, "description")]),
    ),
    sent: promptCallsOf(agy).map((call) => {
      const [block] = blocksOfPrompt(call);
      if (!isJsonRecord(block)) {
        return "";
      }
      return stringField(block, "text") ?? "";
    }),
  };
}

export type { Opened };
export { described, openedOver, outsideMenu, realOf };

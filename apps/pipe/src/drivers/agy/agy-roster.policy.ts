import type { AgyModelEntry, AgyRoster } from "../../acp/acp.types.ts";
import { DEFAULT_CONTEXT_WINDOW, isKeptClaudeModel } from "../../acp/acp-args.policy.ts";

/*
 * The models `agy models` lists, one `<model>-<effort><TAB><name> (<Effort>)` a line: each model once, with its
 * efforts.
 */

const MODEL_LINE = /^(?<id>[\w.-]+)\t(?<label>.+)$/u;
const EFFORT_OF_ID = /-(?<effort>minimal|low|medium|high|xhigh|max)$/u;
const EFFORT_OF_LABEL = / \([^)]*\)$/u;

function agyRosterOf(listed: string): AgyRoster {
  const models = new Map<string, AgyModelEntry & { readonly efforts: string[] }>();
  for (const line of listed.split("\n")) {
    const { id, label } = MODEL_LINE.exec(line.trimEnd())?.groups ?? {};
    if (id !== undefined && label !== undefined) {
      const effort = EFFORT_OF_ID.exec(id)?.groups?.effort;
      if (effort === undefined) {
        models.set(id, { id, label, efforts: [], defaultEffort: undefined });
      } else {
        const model = id.slice(0, -effort.length - 1);
        const entry = models.get(model) ?? {
          id: model,
          label: label.replace(EFFORT_OF_LABEL, ""),
          efforts: [],
          defaultEffort: undefined,
        };
        entry.efforts.push(effort);
        models.set(model, entry);
      }
    }
  }
  return { models: [...models.values()], contextWindow: DEFAULT_CONTEXT_WINDOW };
}

/** The models Desktop's picker has of AGY's. A Claude model is left out: Desktop runs those itself. */
function pickerRosterOf(roster: AgyRoster): AgyRoster {
  return { ...roster, models: roster.models.filter(({ id }) => !isKeptClaudeModel(id)) };
}

export { agyRosterOf, pickerRosterOf };

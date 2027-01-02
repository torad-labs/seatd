import { messageOf } from "@seatd/protocol/thrown-error";
import { readClaudeMemory } from "../../acp/acp-memory.adapter.ts";
import { claudeMemorySectionOf } from "../../acp/acp-memory.policy.ts";
import { createSkillCatalog } from "../../acp/acp-skills.adapter.ts";
import {
  type ClaudePlaces,
  typedSkillPromptOf,
} from "../../adapters/host-files/claude-typed-skill.adapter.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";

/*
 * What AGY is told of the person's own Claude setup, read from disk each time it is needed and kept nowhere: their
 * memory files and the index of their skills before each model call, and a skill they type as its line is sent.
 * AGY reads its own rules (AGENTS.md, GEMINI.md) and its own skills itself, so neither is told twice.
 */

interface ClaudeContext {
  readonly memory?: string | undefined;
  readonly skillIndex?: string | undefined;
}

/** The person's memory files and skill index as they are on disk now, for a chat in `cwd`. */
async function readClaudeContext(
  cwd: string,
  places: ClaudePlaces,
  log: (line: string) => void,
): Promise<ClaudeContext> {
  const catalog = createSkillCatalog({
    cwd,
    configDir: places.configDir,
    homeDir: places.homeDir,
    pluginDir: places.pluginDir,
    log,
  });
  const [memory, skills] = await Promise.all([
    readClaudeMemory({ cwd, configDir: places.configDir, home: places.homeDir }),
    catalog.load(),
  ]);
  return { memory: claudeMemorySectionOf(memory), skillIndex: skills.index };
}

/** A message that types one of the person's skills or commands, as its prompt; any other message as it is. */
function withTypedSkill(
  command: Input,
  at: { readonly cwd: string | undefined; readonly places: ClaudePlaces | undefined },
  log: (line: string) => void,
): Input {
  const { cwd, places } = at;
  if (cwd === undefined || places === undefined) {
    return command;
  }
  let prompt: string | undefined;
  try {
    prompt = typedSkillPromptOf(command.parts.join(""), cwd, places);
  } catch (error: unknown) {
    log(
      `seatd-pipe: the skill this message names could not be read, so it is sent as typed: ${messageOf(error)}`,
    );
    return command;
  }
  if (prompt === undefined) {
    return command;
  }
  return { ...command, parts: [prompt] };
}

export type { ClaudeContext };
export { readClaudeContext, withTypedSkill };

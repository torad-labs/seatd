/*
 * Shapes for the Claude skills and slash commands `seatd-pipe --agy` finds on disk: the entry Desktop offers in
 * autocomplete, what one discovery pass hands a session, and the fuller record a discovered skill or command
 * carries while the catalog decides who may invoke it (`user-invocable` / `disable-model-invocation`) and whether
 * `agy` already serves it.
 */

/** Whose folder a skill or command was found in. */
type SkillSource = "user" | "project";

interface AgyCommand {
  readonly name: string;
  readonly description: string;
  readonly hint: string;
  readonly body?: string | undefined;
  /**
   * The real outside path of a project's skill or command that escapes the project, so typing it refuses to send
   * the document or base directory and points to Desktop's menu instead of naming the path to `agy`. `undefined`
   * for every other entry.
   */
  readonly unaccountedFile?: string | undefined;
  readonly source?: SkillSource | undefined;
  /** A local skill's real folder, so a typed invocation can say where its `scripts/` and `references/` resolve. */
  readonly folder?: string | undefined;
}

export type { AgyCommand, SkillSource };

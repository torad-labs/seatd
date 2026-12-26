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

interface DiscoveredSkills {
  /** What the person can type: the discovered skills and commands that do not set `user-invocable: false`. */
  readonly commands: readonly AgyCommand[];
  readonly skillNames: readonly string[];
  /** The bounded index of skills `agy` does not find itself, for a new session's appended system prompt. */
  readonly index?: string | undefined;
}

/**
 * One skill or command as the catalog found it. `description` is only what its frontmatter said, and
 * `fallbackDescription` the summary taken from its body when frontmatter gave none. `file` and `folder` are real
 * paths with every link followed, `root` is the discovery folder as declared, before links, and `indexPath` is the
 * path the startup skill index names it by — keeping them apart lets the slash menu honor every alias while the
 * index names only what its folder's owner may send.
 */
interface LocalSkillItem {
  readonly name: string;
  readonly description: string;
  readonly fallbackDescription: string;
  readonly hint: string;
  /** The body below the frontmatter, read bounded at discovery; `undefined` when it could not be established. */
  readonly body: string | undefined;
  readonly file: string;
  /** A skill's real folder; a command is a lone Markdown file and has none. */
  readonly folder: string | undefined;
  readonly root: string;
  readonly source: SkillSource;
  /** Where the startup index says the skill is; `undefined` when the index may not name it, and for a command. */
  readonly indexPath: string | undefined;
  /**
   * A project's skill or command whose real folder or document lies outside the project: that real path, which
   * Desktop's menu says in place of a body summary nobody can vouch for. `undefined` otherwise.
   */
  readonly unaccountedFile: string | undefined;
  readonly isUserInvocable: boolean;
  readonly isModelInvocable: boolean;
}

export type { AgyCommand, DiscoveredSkills, LocalSkillItem, SkillSource };

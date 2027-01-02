import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { DesktopOwner } from "../../adapters/host-files/agy-desktop-owner.adapter.ts";
import type { ClaudePlaces } from "../../adapters/host-files/claude-typed-skill.adapter.ts";
import type { HeldProgram } from "./agy-held-terminal.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

interface Options {
  readonly ui?: TerminalProfile;
  /** AGY's own profile, as the person keeps it. There is no other place this adapter runs AGY. */
  standard: DesktopOwner;
  binary: string;
  prefix: string;
  model: string | undefined;
  effort: string | undefined;
  launch: ClaudeLaunchArgs;
  /** Where the person's Claude memory, skills and commands are. Without it AGY is told none of them. */
  readonly claude?: ClaudePlaces;
  witness: LaunchWitness;
  /** The pipe's own start, on the terminal the pipe holds. Nothing else here can start AGY or open a terminal. */
  start(argv: readonly string[], env: Record<string, string>): HeldProgram;
  log(text: string): void;
}

export type { Options };

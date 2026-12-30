import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { DesktopOwner } from "../../adapters/host-files/agy-desktop-owner.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

interface Options {
  readonly ui?: TerminalProfile;
  standard?: DesktopOwner;
  binary: string;
  prefix: string;
  model: string | undefined;
  effort: string | undefined;
  launch: ClaudeLaunchArgs;
  witness: LaunchWitness;
  log(text: string): void;
}

export type { Options };

import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.types.ts";

interface DirectOptions {
  readonly state: AgyState;
  log(line: string): void;
  readonly binary: string;
  readonly children: AgyChildren;
  readonly witness: LaunchWitness;
}

export type { DirectOptions };

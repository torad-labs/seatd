import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { AgyOpening } from "../../acp/agy-connection.types.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.types.ts";

type BoundaryRead =
  | {
      readonly channel: "registration";
      readonly names: readonly string[];
      readonly manifests: JsonRecord;
    }
  | { readonly channel: "eof"; readonly reason: string; readonly conversation: string }
  | { readonly channel: "launch"; readonly argv: readonly string[] }
  | { readonly channel: "stdin"; readonly line: string }
  | { readonly channel: "version"; readonly argv: readonly string[] }
  | {
      readonly channel: "transcript" | "taskWitness";
      readonly conversation: string;
      readonly operation: string;
      readonly target?: string;
    };

interface IsolatedBoundary {
  readonly opening: AgyOpening;
  readonly binary: string;
  readonly hookDirectory: string;
  uuid(): string;
  capture(effect: BoundaryRead): void;
}

interface DirectOptions {
  readonly picker?: string | undefined;
  readonly launchMcp?: readonly string[];
  readonly state: AgyState;
  log(line: string): void;
  readonly binary: string;
  readonly children: AgyChildren;
  readonly witness: LaunchWitness;
  readonly opening: AgyOpening;
}

export type { BoundaryRead, DirectOptions, IsolatedBoundary };

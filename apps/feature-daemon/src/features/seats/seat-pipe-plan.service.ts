import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ProcessSpec } from "./seat-launcher.port.ts";
import type { PipePlan } from "./seat-pipe-launch.port.ts";
import { pipeSeatEnvOf } from "./spawn-env.policy.ts";

/** What a program's profile says of how its pipe seat runs: its input usage and its model switches. */
interface PipeProfileLookups {
  readonly usageOf?: ((executable: AbsolutePath) => "turn" | undefined) | undefined;
  readonly modelSwitchOf?: ((executable: AbsolutePath) => PipeModelSwitch | undefined) | undefined;
  readonly modelSwitchesOf?:
    | ((executable: AbsolutePath) => readonly PipeModelSwitch[] | undefined)
    | undefined;
}

/** Re-evaluate the same profile and map as a fresh launch, including older single-route profiles. */
function switchesOf(profiles: PipeProfileLookups, executable: AbsolutePath): readonly PipeModelSwitch[] {
  const switches = profiles.modelSwitchesOf?.(executable);
  if (switches !== undefined && switches.length > 0) {
    return switches;
  }
  const single = profiles.modelSwitchOf?.(executable);
  if (single === undefined) {
    return [];
  }
  return [single];
}

/** The plan a launch's caller is answered with: the argv it runs, scope wrapper first, and the variables it sets. */
function planOf(profiles: PipeProfileLookups, spec: ProcessSpec): PipePlan {
  const modelSwitches = profiles.modelSwitchesOf?.(spec.executable);
  return {
    seat: spec.owner.seat,
    token: spec.owner.token,
    argv: [...(spec.scope?.argvPrefix ?? []), spec.executable, ...spec.args],
    env: pipeSeatEnvOf(spec.env, Object.keys(spec.scope?.env ?? {})),
    scope: spec.scope?.scope,
    pipeUsage: profiles.usageOf?.(spec.executable),
    modelSwitch: profiles.modelSwitchOf?.(spec.executable) ?? modelSwitches?.[0],
    ...(modelSwitches !== undefined && modelSwitches.length > 0 && { modelSwitches }),
  };
}

export type { PipeProfileLookups };
export { planOf, switchesOf };

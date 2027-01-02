import type { AgyPipeDeps } from "./agy-pipe.types.ts";
import { pipeArgsOf } from "./agy-pipe-lines.policy.ts";

interface AgyProcessOptions {
  readonly hasNativeApproval?: boolean;
  readonly folders: readonly string[];
  readonly binary: string;
}
/** The session's hook decides every call, and `agy`'s own deny rules still hold (agy 1.6.2). */
const ASKS_ONLY_THE_HOOK = "--dangerously-skip-permissions";
const ADD_DIR = "--add-dir";

function approvalFlags(options: Pick<AgyProcessOptions, "hasNativeApproval">): readonly string[] {
  if (options.hasNativeApproval === true) {
    return [];
  }
  return [ASKS_ONLY_THE_HOOK];
}
function agyCommand(
  options: Pick<AgyProcessOptions, "binary" | "folders" | "hasNativeApproval">,
  started: Pick<Parameters<AgyPipeDeps["start"]>[0], "settings" | "conversation">,
): string[] {
  return [
    options.binary,
    ...pipeArgsOf(started.settings, started.conversation),
    ...approvalFlags(options),
    ...[...(started.settings.folders ?? []), ...options.folders].flatMap((folder) => [ADD_DIR, folder]),
  ];
}

export { agyCommand };

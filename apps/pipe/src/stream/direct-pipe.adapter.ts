import { isHostSession } from "@seatd/protocol/host-session";
import type { ClaudeLaunchArgs } from "../acp/acp.types.ts";
import { processAgyChildren } from "../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../acp/acp-agy-state.adapter.ts";
import {
  type LaunchWitness,
  makeLaunchWitness,
  newWitnessName,
  runtimeRootsOf,
} from "../acp/acp-launch-witness.adapter.ts";
import type { AcpShutdownSignals } from "../acp/acp-shutdown-signals.adapter.ts";
import type { DesktopOwner } from "../adapters/host-files/agy-desktop-owner.adapter.ts";
import { resolveMcpLaunchInputs } from "../adapters/host-files/mcp-launch-files.adapter.ts";
import { DirectAgy } from "../drivers/agy/agy-direct.adapter.ts";
import { resolvePicker } from "../drivers/agy/agy-direct-model.policy.ts";
import { InteractiveAgy } from "../drivers/agy/agy-interactive.adapter.ts";
import { readRoster } from "../drivers/agy/agy-roster.adapter.ts";
import { loadTerminalProfile } from "../drivers/agy/agy-terminal-profile.adapter.ts";
import { desktopOperations } from "../translators/desktop-operations.service.ts";
import { directLines } from "./direct-lines.service.ts";
import { bindOperations } from "./operation-binding.service.ts";
import type { ToolLookup } from "./tool-lookup.types.ts";

/** An explicit direct launch. No session takeover, saved Desktop conversation, or automatic replay. */
interface Launch {
  readonly binary: string;
  readonly prefix: string;
  readonly isInteractive: boolean;
  readonly isScheduleOwner: boolean;
  readonly standard?: DesktopOwner;
  readonly isStandIn: boolean;
  readonly lookup?: ToolLookup;
  readonly launch: ClaudeLaunchArgs;
  readonly shutdown: Promise<unknown>;
  readonly cleanup: AcpShutdownSignals["cleanup"];
  log(line: string): void;
}
async function runDirect(options: Launch): Promise<void> {
  const { launch } = options;
  if (launch.fork !== undefined || (!options.standard && launch.permissionMode !== "default")) {
    throw new Error("Direct launch requires default permissions, no fork");
  }
  const root = runtimeRootsOf(Bun.env)[0] ?? "/tmp";
  const made = makeLaunchWitness(
    { root, name: newWitnessName() },
    { env: Bun.env, isScheduleDenied: options.isScheduleOwner, generation: crypto.randomUUID() },
  );
  if ("failure" in made) {
    throw new Error("Unable to create a private hook directory");
  }
  const { witness } = made;
  options.cleanup.add((): void => witness.close());
  const adapter = await createAdapter(options, witness);
  const host = Bun.env.CLAUDE_CODE_HOST_SESSION_ID;
  let first: string | undefined;
  if (host && isHostSession(host)) {
    first = host.slice("local_".length);
  } else {
    first = undefined;
  }
  const translator = desktopOperations(
    {
      ...(options.lookup && { lookup: options.lookup }),
      ...(options.isStandIn && { contractVersion: launch.version }),
      sessionId: desktopSession(launch, first),
      uuid: (): string => crypto.randomUUID(),
    },
    (line: string): void => {
      process.stdout.write(line);
    },
  );
  const binding = bindOperations({ translator, adapter }, root);
  options.log(`seatd-pipe: private exchange journal ${binding.path}`);
  const failed = Promise.withResolvers<never>();
  const read = async (): Promise<void> => {
    for await (const line of directLines(process.stdin, (reason): void =>
      options.log(`Discarded incomplete Desktop record: ${reason}`),
    )) {
      // UserPromptSubmit replies arrive on this same stream. Waiting here
      // for the previous input's review would prevent reading its answer.
      // Only competing writes wait in the binding. Controls stay receptive.
      const handoff = binding.read(line);
      if (typeof handoff !== "string") {
        void handoff.catch(failed.reject);
      }
    }
  };
  try {
    await Promise.race([read(), failed.promise, options.shutdown, binding.ended]);
  } finally {
    await binding.close();
  }
}
async function createAdapter(options: Launch, witness: LaunchWitness): Promise<DirectAgy | InteractiveAgy> {
  const { launch, binary } = options;
  const state = createTranslatorAgyState(Bun.env.HOME);
  let picker: string | undefined;
  if (launch.model?.startsWith(options.prefix)) {
    picker = launch.model;
  } else {
    picker = undefined;
  }
  let { model } = launch;
  if (picker !== undefined) {
    const listed = await readRoster({
      binary,
      env: Bun.env,
      children: processAgyChildren,
      retryPasswordStore: state.retryPasswordStore,
      log: options.log,
    });
    model = resolvePicker(picker, options.prefix, listed);
  }
  if (options.isInteractive) {
    return new InteractiveAgy({
      ui: await loadTerminalProfile(options.log),
      ...(options.standard && { standard: options.standard }),
      binary,
      model,
      effort: launch.effort,
      prefix: options.prefix,
      launch,
      log: options.log,
      witness,
    });
  }
  return new DirectAgy({
    picker,
    binary,
    launchMcp: resolveMcpLaunchInputs(launch.mcpConfigs ?? []),
    state,
    log: options.log,
    witness,
    children: processAgyChildren,
    opening: {
      conversation: launch.resume,
      model,
      effort: launch.effort,
      folders: launch.addDirs,
    },
  });
}

function desktopSession(launch: ClaudeLaunchArgs, host?: string): string {
  if (launch.sessionId !== undefined && launch.sessionId !== "") {
    return launch.sessionId;
  }
  if (launch.resume !== undefined && launch.resume !== "") {
    return launch.resume;
  }
  return host ?? crypto.randomUUID();
}

export { desktopSession, runDirect };

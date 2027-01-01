import {isHostSession} from "@seatd/protocol/host-session";
import { readRoster } from "../drivers/agy/agy-roster.adapter.ts";
import { resolvePicker } from "../drivers/agy/agy-direct-model.policy.ts";
import type { ClaudeLaunchArgs } from "../acp/acp.types.ts";
import { processAgyChildren } from "../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../acp/acp-agy-state.adapter.ts";
import {directLines} from "./direct-lines.service.ts";
import { makeLaunchWitness, newWitnessName, runtimeRootsOf } from "../acp/acp-launch-witness.adapter.ts";
import type { AcpShutdownSignals } from "../acp/acp-shutdown-signals.adapter.ts";
import {resolveMcpLaunchInputs} from "../adapters/host-files/mcp-launch-files.adapter.ts";
import { DirectAgy } from "../drivers/agy/agy-direct.adapter.ts";
import { desktopOperations, interactiveDesktopOperations } from "../translators/desktop-operations.service.ts";
import { bindOperations } from "./operation-binding.service.ts";

/** An explicit direct launch. No session takeover, saved Desktop conversation, or automatic replay. */
async function runDirect(options: {
  readonly binary: string;
  readonly prefix: string;
  readonly interactive:boolean;
  readonly standard?:import("../drivers/agy/agy-desktop-owner.adapter.ts").DesktopOwner;
  readonly standIn: boolean;
  readonly lookup?: import("./operation.types.ts").ToolLookup;
  readonly launch: ClaudeLaunchArgs;
  readonly shutdown: Promise<unknown>;
  readonly cleanup: AcpShutdownSignals["cleanup"];
  log(line: string): void;
}): Promise<void> {
  const { launch, binary } = options;
  if (
    launch.fork !== undefined ||
    (!options.standard && launch.permissionMode !== "default")
  ) {
    throw new Error("Direct launch requires default permissions, no fork");
  }
  const root = runtimeRootsOf(Bun.env)[0] ?? "/tmp";
  const made = makeLaunchWitness(
    { root, name: newWitnessName() },
    { env: Bun.env, isScheduleDenied: true, generation: crypto.randomUUID() },
  );
  if ("failure" in made) {
    throw new Error("Unable to create a private hook directory");
  }
  const { witness } = made;
  options.cleanup.add((): void => witness.close());
  const state = createTranslatorAgyState(Bun.env.HOME);
  const picker = launch.model?.startsWith(options.prefix) ? launch.model : undefined;
  let model = launch.model;
  if (picker !== undefined) {
    const listed = await readRoster({
      binary, env: Bun.env, children: processAgyChildren,
      retryPasswordStore: state.retryPasswordStore, log: options.log,
    });
    model = resolvePicker(picker, options.prefix, listed);
  }
  const adapter = options.interactive ?
      new (await import("../drivers/agy/agy-interactive.adapter.ts")).InteractiveAgy({
        ...(options.standard && {standard:options.standard}), binary, model, effort: launch.effort, prefix:options.prefix, launch, log:options.log, witness,
      }) : new DirectAgy({
    picker,
    binary,
    launchMcp:resolveMcpLaunchInputs(launch.mcpConfigs??[]),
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
  const host=Bun.env.CLAUDE_CODE_HOST_SESSION_ID;
  const first=host && isHostSession(host)?host.slice("local_".length):undefined;
  let projection = desktopOperations;
  if (options.interactive) {
    projection = interactiveDesktopOperations;
  }
  const translator = projection(
    { ...(options.lookup && {lookup: options.lookup}), ...(options.standIn && {contractVersion:launch.version}),sessionId: launch.sessionId ?? first ?? crypto.randomUUID(), uuid: (): string => crypto.randomUUID() },
    (line: string): void => {
      process.stdout.write(line);
    },
  );
  const binding = bindOperations({ translator, adapter }, root);
  options.log(`seatd-pipe: private exchange journal ${binding.path}`);
  const failed = Promise.withResolvers<never>();
  const read = async (): Promise<void> => {
    for await (const line of directLines(process.stdin,(reason):void=>options.log("Discarded incomplete Desktop record: "+reason))) {
      // UserPromptSubmit replies arrive on this same stream. Waiting here
      // for the previous input's review would prevent reading its answer.
      // Only competing writes wait in the binding. Controls stay receptive.
      const handoff = binding.read(line);
      if (typeof handoff !== "string") void handoff.catch(failed.reject);
    }
  };
  try {
    await Promise.race([read(), failed.promise, options.shutdown, binding.ended]);
  } finally {
    await binding.close();
  }
}

export { runDirect };

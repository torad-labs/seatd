import type { ClaudeLaunchArgs } from "../acp/acp.types.ts";
import { processAgyChildren } from "../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../acp/acp-agy-state.adapter.ts";
import { linesOfBytes } from "../acp/acp-files.adapter.ts";
import { makeLaunchWitness, newWitnessName, runtimeRootsOf } from "../acp/acp-launch-witness.adapter.ts";
import type { AcpShutdownSignals } from "../acp/acp-shutdown-signals.adapter.ts";
import { DirectAgy } from "../drivers/agy/agy-direct.adapter.ts";
import { desktopOperations } from "../translators/desktop-operations.service.ts";
import { bindOperations } from "./operation-binding.service.ts";

/** An explicit direct launch. No session takeover, saved Desktop conversation, or automatic replay. */
async function runDirect(options: {
  readonly binary: string;
  readonly launch: ClaudeLaunchArgs;
  readonly shutdown: Promise<unknown>;
  readonly cleanup: AcpShutdownSignals["cleanup"];
  log(line: string): void;
}): Promise<void> {
  const { launch, binary } = options;
  if (
    launch.fork !== undefined ||
    (launch.mcpConfigs?.length ?? 0) > 0 ||
    launch.permissionMode !== "default"
  ) {
    throw new Error("Direct launch requires default permissions, no fork and no Desktop MCP manifest");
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
  const adapter = new DirectAgy({
    binary,
    state: createTranslatorAgyState(Bun.env.HOME),
    log: options.log,
    witness,
    children: processAgyChildren,
    opening: {
      conversation: launch.resume,
      model: launch.model,
      effort: launch.effort,
      folders: launch.addDirs,
    },
  });
  const translator = desktopOperations(
    { sessionId: launch.sessionId ?? crypto.randomUUID(), uuid: (): string => crypto.randomUUID() },
    (line: string): void => {
      process.stdout.write(line);
    },
  );
  const binding = bindOperations({ translator, adapter }, root);
  options.log(`seatd-pipe: private exchange journal ${binding.path}`);
  const read = async (): Promise<void> => {
    for await (const line of linesOfBytes(process.stdin)) {
      binding.read(line);
    }
  };
  try {
    await Promise.race([read(), options.shutdown, binding.ended]);
  } finally {
    await binding.close();
  }
}

export { runDirect };

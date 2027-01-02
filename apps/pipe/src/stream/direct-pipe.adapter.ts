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
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { pipeHost } from "../composition/platform.ts";
import { resolvePicker } from "../drivers/agy/agy-direct-model.policy.ts";
import { InteractiveAgy } from "../drivers/agy/agy-interactive.adapter.ts";
import { readRoster } from "../drivers/agy/agy-roster.adapter.ts";
import { terminalSize } from "../drivers/agy/agy-terminal-launch.adapter.ts";
import { loadTerminalProfile } from "../drivers/agy/agy-terminal-profile.adapter.ts";
import type { PipeChild } from "../pipe/pipe-run.types.ts";
import { SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import { desktopOperations } from "../translators/desktop-operations.service.ts";
import { chatHistory } from "./direct-history.adapter.ts";
import { directLines } from "./direct-lines.service.ts";
import { openedLines } from "./direct-opening.policy.ts";
import type { Command, Observation } from "./operation.types.ts";
import { bindOperations } from "./operation-binding.service.ts";
import { streamChildren } from "./pipe-stream.service.ts";
import type { ToolLookup } from "./tool-lookup.types.ts";

/** AGY on the terminal the pipe holds. No session takeover, saved Desktop conversation, or automatic replay. */
interface Launch {
  readonly binary: string;
  readonly prefix: string;
  readonly standard: DesktopOwner;
  readonly isStandIn: boolean;
  readonly lookup?: ToolLookup;
  readonly launch: ClaudeLaunchArgs;
  readonly shutdown: Promise<unknown>;
  readonly cleanup: AcpShutdownSignals["cleanup"];
  log(line: string): void;
}
type Translator = ReturnType<typeof desktopOperations>;
function createTranslator({ launch, lookup, isStandIn }: Launch): Translator {
  const host = Bun.env.CLAUDE_CODE_HOST_SESSION_ID;
  let first: string | undefined;
  if (host && isHostSession(host)) {
    first = host.slice("local_".length);
  }
  return desktopOperations(
    {
      ...(lookup && { lookup }),
      ...(isStandIn && { contractVersion: launch.version }),
      sessionId: desktopSession(launch, first),
      uuid: (): string => crypto.randomUUID(),
    },
    (line: string): void => {
      process.stdout.write(line);
    },
  );
}
async function runDirect(options: Launch): Promise<void> {
  const { launch } = options;
  const named = runtimeRootsOf(Bun.env)[0] ?? "/tmp";
  // The folder itself, whatever name the host gave it: the exchange journal sits under real folders only, and a
  // host's temporary folder is often named through a link, with a slash after it.
  const root = (await realPathOf(named)) ?? named;
  const made = makeLaunchWitness(
    { root, name: newWitnessName() },
    { env: Bun.env, generation: crypto.randomUUID(), isEditorHeld: true },
  );
  if ("failure" in made) {
    throw new Error("Unable to create a private hook directory");
  }
  const { witness } = made;
  options.cleanup.add((): void => witness.close());
  const adapter = await createAdapter(options, witness);
  const translator = createTranslator(options);
  const failed = Promise.withResolvers<never>();
  const history = chatHistory({
    profile: options.standard.folder,
    version: launch.version,
    from: launch.fork?.from ?? launch.resume,
    log: options.log,
  });
  const binding = bindOperations(
    {
      adapter,
      translator: {
        read: (line: string): Command => translator.read(line),
        tell: (event: Observation): void => {
          translator.tell(event);
          if (event.kind === "terminal") {
            void history(adapter.currentOwner()).catch(failed.reject);
          }
        },
      },
    },
    root,
  );
  options.log(`seatd-pipe: private exchange journal ${binding.path}`);
  const read = async (): Promise<void> => {
    const lines = directLines(process.stdin, (reason): void =>
      options.log(`Discarded incomplete Desktop record: ${reason}`),
    );
    for await (const line of openedLines(lines)) {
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
    const conversation = adapter.currentOwner();
    await binding.close();
    await history(conversation);
  }
}
async function createAdapter(options: Launch, witness: LaunchWitness): Promise<InteractiveAgy> {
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
  // The pipe's one start (`pipe-child-start.adapter.ts`), on a terminal the pipe holds. The adapter is given this
  // and nothing else to start AGY with.
  const pipe = streamChildren({ signals: pipeHost().signals, timer: SYSTEM_TIMER, terminal: terminalSize });
  return new InteractiveAgy({
    start: (argv: readonly string[], env: Record<string, string>): PipeChild =>
      pipe.start(argv, { cwd: process.cwd(), env, isRelayed: true, isStdoutRelayed: true }),
    ui: await loadTerminalProfile(options.log),
    standard: options.standard,
    binary,
    model,
    effort: launch.effort,
    prefix: options.prefix,
    launch,
    log: options.log,
    witness,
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

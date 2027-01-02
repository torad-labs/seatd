import { isHostSession } from "@seatd/protocol/host-session";
import type { ClaudeLaunchArgs } from "../acp/acp.types.ts";
import { processAgyChildren } from "../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../acp/acp-agy-state.adapter.ts";
import { claudeConfigDirOf } from "../acp/acp-files.adapter.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  type LaunchWitness,
  makeLaunchWitness,
  newWitnessName,
  runtimeRootsOf,
} from "../acp/acp-launch-witness.adapter.ts";
import type { PeerSocketMode } from "../acp/acp-peer-record.policy.ts";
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
import type { HistoryNote } from "./direct-history.policy.ts";
import { directLines } from "./direct-lines.service.ts";
import { openedLines } from "./direct-opening.policy.ts";
import { ChatPresence } from "./direct-presence.adapter.ts";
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
  readonly peerSocket: PeerSocketMode | undefined;
  readonly lookup?: ToolLookup;
  readonly launch: ClaudeLaunchArgs;
  readonly shutdown: Promise<unknown>;
  readonly cleanup: AcpShutdownSignals["cleanup"];
  log(line: string): void;
}
type Translator = ReturnType<typeof desktopOperations>;
/** The name Desktop has for the chat as it opens it. */
function openedSession(launch: ClaudeLaunchArgs): string {
  const host = Bun.env.CLAUDE_CODE_HOST_SESSION_ID;
  let first: string | undefined;
  if (host && isHostSession(host)) {
    first = host.slice("local_".length);
  }
  return desktopSession(launch, first);
}
function createTranslator({ launch, lookup, isStandIn }: Launch, sessionId: string): Translator {
  return desktopOperations(
    {
      ...(lookup && { lookup }),
      ...(isStandIn && { contractVersion: launch.version }),
      sessionId,
      uuid: (): string => crypto.randomUUID(),
    },
    (line: string): void => {
      process.stdout.write(line);
    },
  );
}
/** Gives every line of Desktop's, until it hangs up. */
async function readDesktop(
  options: Launch,
  presence: ChatPresence,
  give: (line: string) => void,
): Promise<void> {
  const lines = directLines(process.stdin, (reason): void =>
    options.log(`Discarded incomplete Desktop record: ${reason}`),
  );
  for await (const line of openedLines(lines)) {
    give(presence.heard(line));
  }
}
/** How other programs find the chat and write to it. `keep` writes in its history what became of their messages. */
function createPresence(
  { launch, peerSocket, cleanup, log }: Launch,
  sessionId: string,
  keep: (conversation: string, note: HistoryNote) => void,
): ChatPresence {
  return new ChatPresence({
    version: launch.version,
    sessionId,
    peerSocket,
    cleanup,
    show: (frame: JsonRecord): void => {
      process.stdout.write(`${JSON.stringify(frame)}\n`);
    },
    keep,
    log,
  });
}
function createWitness(root: string): LaunchWitness {
  const made = makeLaunchWitness(
    { root, name: newWitnessName() },
    { env: Bun.env, generation: crypto.randomUUID(), isEditorHeld: true },
  );
  if ("failure" in made) {
    throw new Error("Unable to create a private hook directory");
  }
  return made.witness;
}
/** The chat's history, which goes on from the chat this one was opened from. */
function createHistory({ launch, standard, log }: Launch): ReturnType<typeof chatHistory> {
  const from = launch.fork?.from ?? launch.resume;
  return chatHistory({ profile: standard.folder, version: launch.version, from, log });
}
async function runDirect(options: Launch): Promise<void> {
  const { launch } = options;
  const named = runtimeRootsOf(Bun.env)[0] ?? "/tmp";
  // The folder itself, whatever name the host gave it: the exchange journal sits under real folders only, and a
  // host's temporary folder is often named through a link, with a slash after it.
  const root = (await realPathOf(named)) ?? named;
  const witness = createWitness(root);
  options.cleanup.add((): void => witness.close());
  const adapter = await createAdapter(options, witness);
  const sessionId = openedSession(launch);
  const translator = createTranslator(options, sessionId);
  const failed = Promise.withResolvers<never>();
  const history = createHistory(options);
  const presence = createPresence(options, sessionId, (conversation: string, note: HistoryNote): void => {
    void history(conversation, note).catch(failed.reject);
  });
  const binding = bindOperations(
    {
      adapter,
      translator: {
        read: (line: string): Command => translator.read(line),
        tell: (event: Observation): void => {
          translator.tell(event);
          presence.tell(event);
          if (event.kind === "terminal") {
            const read = { rows: adapter.cursor, operations: [] };
            void history(adapter.currentOwner(), read).catch(failed.reject);
          }
        },
      },
    },
    root,
  );
  options.log(`seatd-pipe: private exchange journal ${binding.path}`);
  const give = (line: string): void => {
    // UserPromptSubmit replies arrive on this same stream. Waiting here
    // for the previous input's review would prevent reading its answer.
    // Only competing writes wait in the binding. Controls stay receptive.
    const handoff = binding.read(line);
    if (typeof handoff !== "string") {
      void handoff.catch(failed.reject);
    }
  };
  presence.listen(give);
  try {
    await Promise.race([
      readDesktop(options, presence, give),
      failed.promise,
      options.shutdown,
      binding.ended,
    ]);
  } finally {
    const conversation = adapter.currentOwner();
    await binding.close();
    // A peer may be slow to take the word of its message, so the chat's history does not wait for that.
    await history(conversation);
    await presence.close();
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
    claude: {
      configDir: claudeConfigDirOf(Bun.env),
      homeDir: Bun.env.HOME,
      pluginDir: Bun.env.CLAUDE_CODE_DESKTOP_SKILLS_PLUGIN_DIR,
    },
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

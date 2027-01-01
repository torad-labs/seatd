import { messageOf } from "@seatd/protocol/thrown-error";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import { ownerProfile, resumeCursor } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { resolveMcpLaunchInputs } from "../../adapters/host-files/mcp-launch-files.adapter.ts";
import { stripChildCredentials } from "../../child-credentials.policy.ts";
import { NativeTerminal } from "../../composition/platform.ts";
import type { Command } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { offeredModel } from "./agy-direct-model.policy.ts";
import { leftOutServers } from "./agy-direct-tool-config.policy.ts";
import { holdTerminal } from "./agy-held-terminal.adapter.ts";
import { readRoster } from "./agy-roster.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/** The size of the terminal AGY is read on. The pipe is asked for one of this size, and the screen is read as one. */
const terminalSize = { cols: 112, rows: 35 };
type Opening = Extract<Command, { kind: "open" }>;
type Profile = ReturnType<typeof ownerProfile>;
function prepare(connection: TerminalOwner, command: Opening, opened: Profile): string[] {
  const { standard, launch, witness } = connection.options;
  const { profile, cwd, settings } = opened;
  const additions = [...(launch.addDirs ?? []), ...(command.folders ?? [])].flatMap((dir) => [
    "--add-dir",
    dir,
  ]);
  if (standard.mode !== undefined && standard.mode !== "") {
    additions.push("--mode", standard.mode);
  }
  if (standard.trust !== undefined) {
    // For this session only: AGY saves nothing it is told this way.
    const told = connection.keyboard.ui.launch;
    additions.push(told.settings, JSON.stringify({ [told.trust]: [standard.trust] }));
  }
  if (launch.resume !== undefined && launch.resume !== "") {
    connection.cursor = resumeCursor(profile, launch.resume);
    additions.push("--conversation", launch.resume);
    connection.queries.identity = { conversation: launch.resume, model: undefined };
  }
  const mode = settings?.queuedMessages ?? "queue";
  if (mode === "queue" || mode === "send-immediately") {
    connection.queueKey = mode;
  } else {
    connection.queueKey = undefined;
  }
  connection.routes.cwd = cwd;
  connection.routes.configure(command.desktop);
  connection.listener = listenForHooks(witness.dir, (hook) => receiveHook(connection, hook));
  additions.push("--add-dir", witness.dir);
  return additions;
}
async function openTerminal(connection: TerminalOwner, command: Opening): Promise<void> {
  const { binary, log, standard, launch } = connection.options;
  const opened = ownerProfile(standard);
  connection.profile = opened.profile;
  connection.roster = await readRoster({
    binary,
    env: Bun.env,
    children: processAgyChildren,
    log,
    retryPasswordStore: async () => false,
  });
  if (connection.isStopped) {
    return;
  }
  const additions = prepare(connection, command, opened);
  const configs = resolveMcpLaunchInputs(launch.mcpConfigs ?? []);
  const tools = command.tools ?? { names: [], manifests: {} };
  leftOutServers(tools, configs).forEach(log);
  additions.push(
    "--add-dir",
    await connection.tools.start(tools, connection.observe, configs, { lookup: command.lookup }),
  );
  if (connection.isStopped) {
    return;
  }
  connection.screen = NativeTerminal({ ...terminalSize, libraryPath: standard.library });
  startTerminal(connection, [...choiceOf(connection, command), ...additions]);
}
/** The model and effort AGY is started on: the opening's own when it names one AGY offers, else the launch's. */
function choiceOf(connection: TerminalOwner, asked: Opening): string[] {
  const { model, effort, launch, prefix } = connection.options;
  const chosen = { model, effort: asked.effort ?? effort };
  if (asked.model !== undefined && asked.model !== launch.model) {
    chosen.model = offeredModel(asked.model, prefix, required(connection.roster)) ?? model;
  }
  return Object.entries(chosen).flatMap(([name, value]) => {
    if (value === undefined || value === "") {
      return [];
    }
    return [`--${name}`, value];
  });
}
function startTerminal(connection: TerminalOwner, additions: string[]): void {
  const { binary } = connection.options;
  // The pipe starts AGY, on the terminal the pipe holds. This adapter types on it and reads what is drawn.
  const child = connection.options.start([binary, "--no-server", ...additions], {
    ...stripChildCredentials(Bun.env),
    [wireNames.nativePath]: `${connection.options.witness.binDir}:${Bun.env.PATH}`,
    [wireNames.term]: "xterm-256color",
  });
  processAgyChildren.own({ exited: child.exited, kill: (signal: string): void => child.signal(signal) });
  connection.term = holdTerminal(child, {
    show: (bytes: Uint8Array): void => {
      if (!connection.isStopped) {
        connection.redraw(bytes);
      }
    },
    lost: (error: unknown): void =>
      connection.options.log(`seatd-pipe: AGY's terminal failed: ${messageOf(error)}`),
  });

  child.exited.then(
    () => connection.finish(),
    (error: unknown) => {
      if (error instanceof Error) {
        connection.log("terminal exit failure");
      }
      connection.finish();
    },
  );
}

export { openTerminal, terminalSize };

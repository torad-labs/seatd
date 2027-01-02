import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { join } from "../../adapters/host-files/agy-folder.policy.ts";
import { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import {
  ownerEntries,
  ownerProfile,
  resumeCursor,
  watchFolder,
} from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { resolveMcpLaunchInputs } from "../../adapters/host-files/mcp-launch-files.adapter.ts";
import { stripChildCredentials } from "../../child-credentials.policy.ts";
import { hasLinuxTerminal, NativeTerminal } from "../../composition/platform.ts";
import type { Command } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { validTools } from "./agy-direct-tool-config.policy.ts";
import { readRoster } from "./agy-roster.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

const terminalSize = { cols: 112, rows: 35 };
type Opening = Extract<Command, { kind: "open" }>;
type Profile = ReturnType<typeof ownerProfile>;
function applyStandardFlags(connection: TerminalOwner, profile: string, additions: string[]): void {
  const { standard, launch } = connection.options;
  if (standard?.mode !== undefined && standard.mode !== "") {
    additions.push("--mode", standard.mode);
  }
  if (standard?.isBypassPermissions === true) {
    additions.push("--dangerously-skip-permissions");
  }
  if (standard?.trustedWorkspaces !== undefined && standard.trustedWorkspaces.length > 0) {
    additions.push("--settings", JSON.stringify({ trustedWorkspaces: standard.trustedWorkspaces }));
  }
  let resumed = launch.resume;
  if (standard !== undefined) {
    resumed = standard.nativeConversation;
  }
  if (resumed !== undefined && resumed !== "") {
    connection.cursor = resumeCursor(profile, resumed);
    additions.push("--conversation", resumed);
    connection.queries.identity = { conversation: resumed, model: undefined };
  }
}
function prepare(connection: TerminalOwner, command: Opening, opened: Profile): string[] {
  const { standard, launch } = connection.options;
  const { profile, cwd, settings } = opened;
  const additions = [...(launch.addDirs ?? []), ...(command.folders ?? [])].flatMap((dir) => [
    "--add-dir",
    dir,
  ]);
  applyStandardFlags(connection, profile, additions);
  connection.routes.review = command.review;
  const mode = settings?.queuedMessages ?? "queue";
  if (mode === "queue" || mode === "send-immediately") {
    connection.queueKey = mode;
  } else {
    connection.queueKey = undefined;
  }
  connection.routes.cwd = cwd;
  connection.routes.configure(command.desktop);
  if (standard || command.desktop || command.review) {
    const { witness } = connection.options;
    connection.listener = listenForHooks(witness.dir, (hook) => receiveHook(connection, hook));
    additions.push("--add-dir", witness.dir);
  }
  return additions;
}
async function openTerminal(connection: TerminalOwner, command: Opening): Promise<void> {
  const { binary, log, model } = connection.options;
  const { standard } = connection.options;
  if (!hasLinuxTerminal()) {
    throw new Error("Linux terminal unavailable");
  }
  const opened = ownerProfile(standard, model, AGY_PROFILE);
  const { home, profile } = opened;
  connection.profile = profile;
  connection.roster = await readRoster({
    binary,
    env: Bun.env,
    children: processAgyChildren,
    log,
    retryPasswordStore: connection.state.retryPasswordStore,
  });
  if (connection.isStopped) {
    return;
  }
  const additions = prepare(connection, command, opened);
  const namespace = await registerTools(connection, command, { home, additions });
  if (connection.isStopped) {
    return;
  }
  if (!standard) {
    connection.initial = new Set(ownerEntries(profile));
  }
  connection.screen = NativeTerminal({
    ...terminalSize,
    libraryPath: standard?.library ?? Bun.env[SEATD_VARIABLE.screenLibrary.current],
  });

  if (standard && namespace) {
    connection.catalog = new TerminalCatalog(
      profile,
      namespace,
      connection.options.witness.dir,
      standard.namespace.length > 0,
    );
  }
  startTerminal(connection, opened, additions, namespace);
}
async function registerTools(
  connection: TerminalOwner,
  command: Opening,
  { home, additions }: { home: string; additions: string[] },
): Promise<string[] | undefined> {
  const { standard, launch } = connection.options;
  let namespace: string[] | undefined;
  if (standard) {
    namespace = [...standard.namespace];
  } else {
    namespace = undefined;
  }
  const configs = resolveMcpLaunchInputs(launch.mcpConfigs ?? []);
  if (standard || command.tools || configs.length > 0 || command.desktop) {
    const tools = command.tools ?? { names: [], manifests: {} };
    if (!validTools(tools, configs)) {
      throw new Error("Unmapped launch server");
    }
    let selectedMount: { home: string; namespace: string[] } | undefined;
    if (namespace) {
      selectedMount = { home, namespace };
    } else {
      selectedMount = undefined;
    }
    additions.push(
      "--add-dir",
      await connection.tools.start(tools, connection.observe, {
        launch: configs,
        lookup: command.lookup,
        terminal: selectedMount,
      }),
    );
  }

  return namespace;
}
function sandbox({ isMounted, folder, profile, cwd }: Profile): string[] {
  let selectedIsolation: string[];
  if (isMounted) {
    selectedIsolation = [];
  } else {
    selectedIsolation = [
      "/usr/bin/bwrap",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--unshare-pid",
      "--proc",
      "/proc",
      "--die-with-parent",
      "--bind",
      profile,
      folder,
      "--ro-bind",
      join(folder, "cache/onboarding.json"),
      join(folder, "cache/onboarding.json"),
      "--bind",
      cwd,
      cwd,
      "--chdir",
      cwd,
    ];
  }

  return selectedIsolation;
}
function startTerminal(
  connection: TerminalOwner,
  opened: Profile,
  additions: string[],
  namespace: string[] | undefined,
): void {
  const { binary, model, effort, standard } = connection.options;
  const { profile } = opened;
  let selectedModelArgs: string[];
  if (model !== undefined && model !== "") {
    selectedModelArgs = ["--model", model];
  } else {
    selectedModelArgs = [];
  }
  let selectedEffortArgs: string[];
  if (effort !== undefined && effort !== "") {
    selectedEffortArgs = ["--effort", effort];
  } else {
    selectedEffortArgs = [];
  }
  const child = Bun.spawn({
    cmd: [
      ...(namespace ?? sandbox(opened)),
      binary,
      "--no-server",
      ...selectedModelArgs,
      ...selectedEffortArgs,
      ...additions,
    ],
    env: {
      ...stripChildCredentials(Bun.env),
      [wireNames.nativePath]: `${connection.options.witness.binDir}:${Bun.env.PATH}`,
      [wireNames.term]: "xterm-256color",
    },
    terminal: {
      ...terminalSize,
      name: "xterm-256color",
      data: (_: Bun.Terminal, bytes: Uint8Array<ArrayBuffer>) => {
        if (connection.isStopped) {
          return;
        }
        connection.redraw(bytes);
      },
    },
  });
  processAgyChildren.own(child);
  connection.term = child.terminal;
  if (!standard) {
    connection.watcher = watchFolder(join(profile, "brain"), () => connection.redraw());
  }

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

export { openTerminal };

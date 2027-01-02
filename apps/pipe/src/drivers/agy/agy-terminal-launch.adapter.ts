import { messageOf } from "@seatd/protocol/thrown-error";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { arrayField, recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { DRAFT_EDITOR } from "../../acp/acp-launch-witness.policy.ts";
import { parseInitializeMcpRequest } from "../../acp/acp-mcp.policy.ts";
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
import { launchRules } from "./agy-launch-rules.policy.ts";
import { readRoster } from "./agy-roster.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/** The size of the terminal AGY is read on. The pipe is asked for one of this size, and the screen is read as one. */
const terminalSize = { cols: 112, rows: 35 };
type Opening = Extract<Command, { kind: "open" }>;
type Profile = ReturnType<typeof ownerProfile>;
/** What AGY is told for this session only: it saves nothing it is told this way. */
function sessionSettings({ keyboard, options }: TerminalOwner, saved: JsonRecord | undefined): string[] {
  const { trust, mode, isUnasked } = options.standard;
  const { launch } = keyboard.ui;
  const { allow, deny } = launchRules(options.launch.toolRules);
  const told: [string, unknown][] = [];
  if (trust !== undefined) {
    told.push([launch.trust, [trust]]);
  }
  if (isUnasked !== true && (mode === undefined || mode === "")) {
    // AGY starts in its automatic mode unless it is told another. The one that asks has an empty name, and no flag.
    told.push([launch.mode, ""]);
  }
  if (allow.length + deny.length > 0) {
    // What AGY is told here takes the place of what it has saved, so the person's own rules are told with these.
    const own = recordField(saved, launch.rules);
    told.push([
      launch.rules,
      { ...own, allow: [...arrayField(own, "allow"), ...allow], deny: [...arrayField(own, "deny"), ...deny] },
    ]);
  }
  if (told.length === 0) {
    return [];
  }
  return [launch.settings, JSON.stringify(Object.fromEntries(told))];
}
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
  additions.push(...sessionSettings(connection, settings));
  if (standard.isUnasked === true) {
    additions.push(connection.keyboard.ui.launch.unasked);
  }
  resume(connection, profile, additions);
  const mode = settings?.queuedMessages ?? "queue";
  if (mode === "queue" || mode === "send-immediately") {
    connection.queueKey = mode;
  } else {
    connection.queueKey = undefined;
  }
  connection.routes.cwd = cwd;
  connection.routes.configure(command.desktop);
  const left = [...(standard.omitted ?? []), ...launchRules(launch.toolRules).omitted];
  if (left.length > 0) {
    connection.routes.omitted = [...(connection.routes.omitted ?? []), ...left];
  }
  connection.listener = listenForHooks(witness.dir, (hook) => receiveHook(connection, hook));
  additions.push("--add-dir", witness.dir);
  return additions;
}
/**
 * The conversation AGY goes on with. One it has no record of it starts anew, under a name of its own. One that is to be
 * forked it opens first, and its fork gets a name of its own: both are named by AGY's first hook.
 */
function resume(connection: TerminalOwner, profile: string, additions: string[]): void {
  const { resume: conversation, fork } = connection.options.launch;
  const from = fork?.from ?? conversation ?? "";
  if (from === "") {
    return;
  }
  additions.push("--conversation", from);
  const cursor = resumeCursor(profile, from);
  if (fork === undefined && cursor !== undefined) {
    connection.cursor = cursor;
    connection.queries.identity = { conversation: from, model: undefined };
  }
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
  leftOutServers(command.tools, configs).forEach(log);
  const tools = command.tools ?? parseInitializeMcpRequest({});
  additions.push(
    "--add-dir",
    await connection.tools.start(tools, connection.observe, configs, {
      lookup: command.lookup,
    }),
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
  // AGY splits its editor's name at spaces and adds the file it is to edit.
  const editor = `/bin/sh ${connection.options.witness.binDir}/${DRAFT_EDITOR}`;
  const child = connection.options.start([binary, "--no-server", ...additions], {
    ...stripChildCredentials(Bun.env),
    [wireNames.nativePath]: `${connection.options.witness.binDir}:${Bun.env.PATH}`,
    [wireNames.editor]: editor,
    [wireNames.visual]: editor,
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

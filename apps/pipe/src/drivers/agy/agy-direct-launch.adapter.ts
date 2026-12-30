import type { AgyOpening } from "../../acp/agy-connection.types.ts";
import type { Command } from "../../stream/operation.types.ts";
import { agyCommand } from "./agy-command.policy.ts";
import { startNativeAgy } from "./agy-connection.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { DirectOwner } from "./agy-direct-owner.types.ts";
import { validTools } from "./agy-direct-tool-config.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { terminalHook } from "./agy-terminal-end.policy.ts";

type Open = Extract<Command, { kind: "open" }>;
function ownerSettings(connection: DirectOwner, command: Open): AgyOpening | undefined {
  const original = connection.options.opening;
  let model: string | undefined;
  if ("picker" in connection.options && command.model === connection.options.picker) {
    ({ model } = original);
  } else {
    ({ model } = command);
  }
  if (
    (model !== undefined && original.model !== undefined && model !== original.model) ||
    (command.effort !== undefined && original.effort !== undefined && command.effort !== original.effort)
  ) {
    return;
  }
  return {
    ...original,
    model: model ?? original.model,
    effort: command.effort ?? original.effort,
    folders: [...(original.folders ?? []), ...(command.folders ?? [])],
  };
}
function hasOwner(connection: DirectOwner): boolean {
  return (
    connection.owner !== undefined || connection.identity !== undefined || connection.opening !== undefined
  );
}
function openOwner(
  connection: DirectOwner,
  command: Open,
  routes: DirectHooks,
): "requested" | "isolated" | "scope_mismatch" | "busy" {
  const { id } = command;
  const opening = ownerSettings(connection, command);
  if (!opening) {
    return "scope_mismatch";
  }
  if (hasOwner(connection)) {
    return "busy";
  }

  let launch: readonly string[];
  if ("capture" in connection.options) {
    launch = [];
  } else {
    launch = connection.options.launchMcp ?? [];
  }
  const tools = command.tools ?? { names: [], manifests: {} };
  if (command.tools !== undefined || !("capture" in connection.options || connection.tools.folder)) {
    if (!validTools(tools, launch)) {
      return "scope_mismatch";
    }
    if ("capture" in connection.options) {
      connection.options.capture({ channel: "registration", ...tools });
    } else {
      register(connection, command, routes, launch);
      return "requested";
    }
  }
  routes.review = command.review;
  routes.configure(command.desktop);
  if ("capture" in connection.options) {
    const { binary, hookDirectory } = connection.options;
    connection.options.capture({
      channel: "launch",
      argv: agyCommand(
        { binary, folders: [hookDirectory], hasNativeApproval: true },
        { settings: opening, conversation: opening.conversation },
      ),
    });
    return "isolated";
  }
  return start(connection, opening, routes, id);
}
function register(
  connection: DirectOwner,
  command: Open,
  routes: DirectHooks,
  launch: readonly string[],
): void {
  const { id } = command;
  const tools = command.tools ?? { names: [], manifests: {} };
  connection.opening = id;
  const fail = (): void => {
    if (connection.opening === id) {
      connection.tools.close();
      connection.opening = undefined;
      routes.observe({ kind: "unavailable", id, reason: "io_error" });
    }
  };
  connection.tools
    .start(tools, routes.observe, launch, { lookup: command.lookup })
    .then((folder): void => {
      if (connection.opening !== id) {
        connection.tools.close();
        return;
      }
      connection.opening = undefined;
      const { tools: _registered, ...base } = command;
      try {
        const result = connection.open({ ...base, folders: [...(command.folders ?? []), folder] }, routes);
        if (result === "requested") {
          return;
        }
      } catch (error: unknown) {
        if (!(error instanceof Error)) {
          throw error;
        }
        /* report exactly one correlated initialization failure */
      }
      connection.opening = id;
      fail();
    })
    .catch(fail);
}
function start(connection: DirectOwner, opening: AgyOpening, routes: DirectHooks, id: string): "requested" {
  if ("capture" in connection.options) {
    throw new Error("No owner in capture mode");
  }
  const { binary, witness, children } = connection.options;
  connection.opening = id;
  try {
    const owner = startNativeAgy({
      binary,
      witness,
      children,
      started: {
        conversation: opening.conversation,
        settings: opening,
        onLine: (line: string): void => connection.line(line, routes.observe),
      },
      hook: (run: AgyHookRun) => onHook(connection, owner, routes, run),
      onWords: (line: string): void => {
        if (line.includes("closed its input")) {
          connection.owner?.program.close();
        }
      },
    });
    connection.owner = owner;
    const ended = (): void => disconnectAfterWrite(connection);
    owner.program.exited.then(ended, ended);
    return "requested";
  } catch (error: unknown) {
    connection.opening = undefined;
    throw error;
  }
}
function disconnectAfterWrite(connection: DirectOwner): void {
  // An unanswered review has no outstanding byte write. A dead owner
  // cannot receive the eventual verdict. Close its address immediately.
  if (!connection.sending) {
    connection.disconnect();
    return;
  }
  const close = (): void => connection.disconnect();
  connection.sending.then(close, close);
}
function onHook(
  connection: DirectOwner,
  owner: ReturnType<typeof startNativeAgy>,
  routes: DirectHooks,
  run: AgyHookRun,
): void {
  if (
    run.root !== connection.identity?.conversation ||
    (run.process !== undefined && run.process !== owner.program.id)
  ) {
    run.answer({ decision: "deny", reason: "Unknown owner" });
    return;
  }
  if (run.root === run.conversation && terminalHook(run)) {
    connection.endStep(run.root, run.step);
  }
  const row = routes.tasks.children.get(run.conversation);
  if (row === undefined || row.root !== run.root || "capture" in connection.options) {
    routes.take(run);
    return;
  }
  const resume = (): void => {
    if (connection.owner === owner && routes.tasks.children.get(run.conversation) === row) {
      routes.take(run);
    } else {
      run.answer({ decision: "deny", reason: "Expired owner" });
    }
  };
  connection.childWire
    .atHook(run, row.call, connection.options.state.whole, routes.observe)
    .then(resume, (error: unknown): void => {
      if (!(error instanceof Error)) {
        throw error;
      }
      routes.observe({
        kind: "childProgress",
        id: row.task,
        child: row.task,
        step: run.step ?? 0,
        state: "unavailable",
        description: "Child transcript read failed",
      });
      resume();
    });
}

export { openOwner };

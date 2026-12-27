import { ownInstall } from "../adapters/host-files/install-folder.adapter.ts";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { type GlobalTake, takeGlobalOptions } from "./global-options.policy.ts";
import { printFamilyHelp } from "./help-run.service.ts";

const PROGRAM_HELP = new Map([
  ["run", "seatd run <program.ts | plan.json | command> [subject or arguments] [--objective FILE]"],
  ["build", "seatd build PROGRAM.ts [-o PLAN.json] [--map MAP.json]"],
  ["check", "seatd check PROGRAM.ts|PLAN.json [--objective FILE]"],
  ["test", "seatd test PROGRAM.ts|PLAN.json FIXTURES.json"],
  ["replay", "seatd replay RUN-ID | seatd replay PLAN.json HISTORY.json"],
  ["inspect", "seatd inspect ID"],
  ["choose", "seatd choose ID [SELECTION.json] [--role ROLE]"],
  ["events", "seatd events ID [deltas] SUBSCRIBER REVISION AFTER LIMIT | seatd events ID ack SUBSCRIBER REVISION THROUGH"],
]);

declare const SEATD_MULTICALL: boolean | undefined;

/** Source and release both use the coordinator from this tree, never a different install on PATH. */
function workflowsProgram(): readonly string[] {
  if (!import.meta.dir.startsWith("/$bunfs/")) {
    const main = Bun.fileURLToPath(new URL("../../../workflows/src/main.ts", import.meta.url));
    return [process.execPath, main];
  }
  if (typeof SEATD_MULTICALL === "boolean" && SEATD_MULTICALL === true) {
    return [process.execPath, "workflows"];
  }
  const install = ownInstall();
  if (!install.ok) {
    throw new Error(install.error);
  }
  return [`${install.value.folder}/seatd-workflows`];
}

function workflowHelp(argv: readonly string[], prefix: GlobalTake): GlobalTake | undefined {
  const [command, first] = prefix.rest;
  if (command === "workflow") {
    if (prefix.isHelp || first === undefined) {
      return prefix;
    }
    if (!first.startsWith("-")) {
      return;
    }
  } else if (command !== "help") {
    return;
  }
  const page = takeGlobalOptions(argv, () => undefined);
  let topic = page.rest;
  if (topic[0] === "help") {
    topic = topic.slice(1);
  }
  if (page.failure === undefined && topic.length === 1 && topic[0] === "workflow") {
    return page;
  }
}

/** Only family help is seatd's. The client gets the action and all its operands verbatim, including option-like data. */
export async function runWorkflowCli(
  argv: readonly string[],
  environment: CliEnvironment,
): Promise<number | undefined> {
  const prefix = takeGlobalOptions(argv, () => undefined, { isAtArgvEnd: false, shouldStopAtCommand: true });
  if (prefix.failure !== undefined) {
    return;
  }
  const help = workflowHelp(argv, prefix);
  if (help !== undefined) {
    return printFamilyHelp({ family: "workflow", drawing: help, environment });
  }
  const [command, ...args] = prefix.rest;
  if (command === undefined) {
    return;
  }
  if (command !== "workflow") {
    const usage = PROGRAM_HELP.get(command === "help" ? args[0] ?? "" : command);
    if (!usage) {
      return;
    }
    if (command === "help" || prefix.isHelp || args[0] === "--help" || args[0] === "-h") {
      environment.output.out(usage);
      return 0;
    }
    if (command === "run" && args.length === 0) {
      environment.output.err(usage);
      return 2;
    }
    if (command === "choose") {
      args.unshift(args[1] === undefined || args[1].startsWith("--") ? "menu" : "select");
    } else if (command === "events") {
      const id = args.shift();
      if (!id) {
        environment.output.err(usage);
        return 1;
      }
      const ack = args[0] === "ack";
      if (ack || args[0] === "deltas") {
        args.shift();
      }
      args.unshift(ack ? "ack" : "deltas", id);
    } else {
      args.unshift(command);
    }
  }
  // Workflow results are already JSON. Leading color switches affect help only, never a case or file name.
  const globals: string[] = [];
  if (prefix.root !== undefined && !args.some((arg) => arg === "--root" || arg.startsWith("--root="))) {
    globals.push("--root", prefix.root);
  }
  const child = Bun.spawn([...workflowsProgram(), "client", ...args, ...globals], {
    cwd: environment.cwd,
    env: { ...environment.env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await child.exited;
}

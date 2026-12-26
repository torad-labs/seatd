import { ownInstall } from "../adapters/host-files/install-folder.adapter.ts";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { type GlobalTake, takeGlobalOptions } from "./global-options.policy.ts";
import { printFamilyHelp } from "./help-run.service.ts";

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
  if (!argv.includes("workflow")) {
    return;
  }
  const prefix = takeGlobalOptions(argv, () => undefined, { isAtArgvEnd: false, shouldStopAtCommand: true });
  if (prefix.failure !== undefined) {
    return;
  }
  const help = workflowHelp(argv, prefix);
  if (help !== undefined) {
    return printFamilyHelp({ family: "workflow", drawing: help, environment });
  }
  const [command, ...args] = prefix.rest;
  if (command !== "workflow") {
    return;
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

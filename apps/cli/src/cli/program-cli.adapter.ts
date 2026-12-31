import { runReviewWorkerCli } from "@seatd/gym/review-worker";
import { COMPILED_MODULE_ROOT, isMulticallBinary } from "@seatd/protocol/compiled-program";
import { ownInstall } from "../adapters/host-files/install-folder.adapter.ts";
import { exitPassingSignals } from "./child-signals.adapter.ts";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { type GlobalTake, takeGlobalOptions } from "./global-options.policy.ts";
import { printFamilyHelp } from "./help-run.service.ts";

const PROGRAM_HELP = new Map([
  [
    "console",
    "seatd console [--root DIR] [--role ROLE]\n" +
      "Serve the program console on loopback until Ctrl-C. Use the daemon owner's login and the default root or an absolute DIR. --role selects the decision credential, not a restricted view.\n" +
      "Keep the printed URL private. Its fragment grants access and stays in the address bar for reloads. Browser history and terminal scrollback may retain it. Stop the console to revoke it.",
  ],
  [
    "run",
    "seatd run [--id ID] [--command | --] COMMAND [ARG ...] | seatd run [--program] FILE [SUBJECT] [--input JSON|@FILE] [--objective FILE] [--signals FILE] [--take]\n" +
      "If a failed cleanup left tools holding the workspace, the run reports it and waits. --take stops those tools and claims the workspace.",
  ],
  [
    "take",
    "seatd take ID\n" +
      "Resume a waiting run or batch by stopping the tools that still hold its resources after a failed cleanup.",
  ],
  ["reset-workspace", "seatd reset-workspace ABSOLUTE_PATH"],
  ["show", "seatd show ID [--slot SLOT]"],
  ["withdraw", "seatd withdraw ID SLOT"],
  ["abandon", "seatd abandon ID SLOT ORIGINAL-RUN"],
  ["receipt", "seatd receipt ID RECEIPT"],
  ["reconcile", "seatd reconcile ID [RECEIPT]"],
  ["cursors", "seatd cursors ID [--slot SLOT]"],
  ["project", "seatd project ID FILE [--slot SLOT]"],
  ["observe", "seatd observe ID FILE [--slot SLOT]"],
  ["batch", "seatd batch PLAN WORK --id ID [--objective FILE] [--signals FILE] [--take]"],
  [
    "link",
    "seatd link attach ID PORT TRIGGER REVISION PLAN | links ID | trigger|prepare|ready|barrier|activate|cancel ID PORT TRIGGER EPOCH [--role ROLE]",
  ],
  [
    "tap",
    "seatd tap subscribe ID PROFILE | read ID SUBSCRIBER REVISION AFTER LIMIT | ack ID SUBSCRIBER REVISION THROUGH | annotate ID RECORD | revoke ID SUBSCRIBER REVISION [--slot SLOT]",
  ],
  ["decisions", "seatd decisions ID [--slot SLOT]"],
  ["cancel", "seatd cancel PROGRAM-ID"],
  ["build", "seatd build PROGRAM.ts [-o PLAN.json] [--map MAP.json]"],
  ["check", "seatd check PROGRAM.ts|PLAN.json [--objective FILE]"],
  ["test", "seatd test PROGRAM.ts|PLAN.json FIXTURES.json"],
  ["replay", "seatd replay RUN-ID | seatd replay PLAN.json HISTORY.json"],
  ["inspect", "seatd inspect ID"],
  ["choose", "seatd choose ID [SELECTION.json] [--slot SLOT] [--role ROLE] [--served-checkpoint CHECKPOINT]"],
  ["awake", "seatd awake ID TOKEN PAYLOAD [--awakeable-id ID]"],
  ["keyed", "seatd keyed ID SCOPE KEY EVENT PAYLOAD [--event-id ID]"],
  [
    "review",
    "seatd review [--jsonl] --cwd DIR [--sealed PATH] [--read-only-from DIR] [--verdict-option VALUE] [--instructions TEXT] [--tries PATH] [--logs PATH] [--data PATH] [--mlflow URI] [--history PATH] [--trigger EVENT] [--summary TEXT] [--skill PATH] [--model MODEL] [--effort LEVEL] [--max-turns N] [--timeout-ms MS]",
  ],
  [
    "events",
    "seatd events ID [deltas] SUBSCRIBER REVISION AFTER LIMIT | seatd events ID ack SUBSCRIBER REVISION THROUGH",
  ],
]);

function executableAt(cwd: string): (name: string) => boolean {
  return (name: string): boolean => Bun.which(name, { cwd }) !== null;
}

/** Source and release both use the coordinator from this tree, never a different install on PATH. */
function workflowsProgram(): readonly string[] {
  if (!import.meta.dir.startsWith(COMPILED_MODULE_ROOT)) {
    const main = Bun.fileURLToPath(new URL("../../../programs/src/main.ts", import.meta.url));
    return [process.execPath, main];
  }
  if (isMulticallBinary()) {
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
  const page = takeGlobalOptions(argv);
  let topic = page.rest;
  if (topic[0] === "help") {
    topic = topic.slice(1);
  }
  if (page.failure === undefined && topic.length === 1 && topic[0] === "workflow") {
    return page;
  }
}

function eventArgs(args: string[]): boolean {
  const id = args.shift();
  if (id === undefined) {
    return false;
  }
  let action = "deltas";
  if (args[0] === "ack") {
    action = "ack";
  }
  if (args[0] === action) {
    args.shift();
  }
  args.unshift(action, id);
  return true;
}

function linkActionArgs(args: string[]): boolean {
  if (args[0] === "cancel") {
    args[0] = "cancelChild";
    return true;
  }
  return ["attach", "links", "prepare", "ready", "barrier", "activate", "trigger"].includes(args[0] ?? "");
}

function tapActionArgs(args: string[]): boolean {
  if (args[0] === "read") {
    args[0] = "deltas";
    return true;
  }
  return ["subscribe", "annotate", "revoke", "deltas", "ack"].includes(args[0] ?? "");
}

function chooseActionArgs(args: string[]): boolean {
  let action = "menu";
  if (args[1] !== undefined && !args[1].startsWith("--")) {
    action = "select";
  }
  args.unshift(action);
  return true;
}

function actionArgs(command: string, args: string[]): boolean {
  if (command === "reconcile" || command === "receipt") {
    args.unshift(command);
    return true;
  }
  if (command === "link") {
    return linkActionArgs(args);
  }
  if (command === "tap") {
    return tapActionArgs(args);
  }
  if (command === "choose") {
    return chooseActionArgs(args);
  }
  if (command === "events") {
    return eventArgs(args);
  }
  if (args.length === 0) {
    return false;
  }
  args.unshift(command);
  return true;
}

function programCommand(
  prefix: GlobalTake,
  args: string[],
  environment: CliEnvironment,
): "send" | number | undefined {
  const [command = ""] = prefix.rest;
  let name = command;
  if (command === "help") {
    name = args[0] ?? "";
  }
  const usage = PROGRAM_HELP.get(name);
  if (usage === undefined) {
    return;
  }
  if (command === "help" || prefix.isHelp || args[0] === "--help" || args[0] === "-h") {
    environment.output.out(usage);
    return 0;
  }
  if (command !== "console" && !actionArgs(command, args)) {
    environment.output.err(usage);
    return 2;
  }
  return "send";
}

/** Only family help is seatd's. The client gets the action and all its operands verbatim, including option-like data. */
async function runProgramCli(
  argv: readonly string[],
  environment: CliEnvironment,
): Promise<number | undefined> {
  const prefix = takeGlobalOptions(argv, { isAtArgvEnd: false, shouldStopAtCommand: true });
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
    const result = programCommand(prefix, args, environment);
    if (result !== "send") {
      return result;
    }
  }
  if (command === "review") {
    await runReviewWorkerCli(prefix.rest.slice(1));
    return 0;
  }
  // Workflow results are already JSON. Leading color switches affect help only, never a case or file name.
  const globals: string[] = [];
  let options = args;
  if (command === "run" && args.includes("--")) {
    options = args.slice(0, args.indexOf("--"));
  }
  if (prefix.root !== undefined && !options.some((arg) => arg === "--root" || arg.startsWith("--root="))) {
    globals.push("--root", prefix.root);
  }
  let entry = "client";
  if (command === "console") {
    entry = "console";
  }
  const child = Bun.spawn([...workflowsProgram(), entry, ...globals, ...args], {
    cwd: environment.cwd,
    env: { ...environment.env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (command !== "console") {
    return await child.exited;
  }
  // Terminating the CLI must also revoke the URL, even without a foreground terminal group.
  return await exitPassingSignals(child, "SIGTERM");
}

export { executableAt, runProgramCli };

import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { witnessLaunchesOf } from "../../acp/acp-command-stop.adapter.ts";
import { readAgyTaskLog } from "../../acp/acp-context.adapter.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { launchBindingsOf } from "../../acp/acp-launch-bindings.adapter.ts";
import { isToken } from "../../acp/acp-launch-identity.policy.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import { launchNameOfTask } from "../../acp/acp-launch-witness.policy.ts";
import type { NamedLaunch } from "../../acp/acp-task-lifecycle.types.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.adapter.ts";
import { stripChildCredentials } from "../../child-credentials.policy.ts";
import { hostBootId, hostPidDomain, hostProcesses } from "../../composition/platform.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { hooksFileOf } from "./agy-hooks-file.policy.ts";

const VERSION = /\b\d+\.\d+\.\d+\b/u;
interface ActionOptions {
  readonly binary: string;
  readonly children: AgyChildren;
  readonly witness: LaunchWitness;
  readonly state: AgyState;
  log(line: string): void;
}
type TaskCommand = Extract<Command, { kind: "stopTask" | "taskOutput" }>;

/** An unambiguous direct launch may be addressed by task or call ID, never a bare process ID. */
function witnessedTarget(binding: NamedLaunch, conversation: string, target: string): string | undefined {
  if (
    typeof binding !== "object" ||
    binding.task === undefined ||
    !binding.token ||
    !isToken(binding.token) ||
    !binding.task.startsWith(`${conversation}/task-`) ||
    launchNameOfTask(binding.task) !== binding.task ||
    (binding.task !== target && binding.callId !== target)
  ) {
    return undefined;
  }
  return binding.task;
}

/** Only this binding's unique launch identity may name a command, never a bare PID or agent ID. */
class DirectActions {
  readonly options: ActionOptions;
  readonly launches: ReturnType<typeof witnessLaunchesOf>;
  constructor(options: ActionOptions) {
    this.options = options;
    const { witness } = options;
    this.launches = witnessLaunchesOf({
      witnessDir: witness.dir,
      origin: witness.origin,
      facts: hostProcesses,
      host: { pidDomain: hostPidDomain(), bootId: hostBootId() },
      log: (line: string): void => options.log(line),
    });
  }

  async version(id: string): Promise<Observation> {
    const { binary, children } = this.options;
    if (!children.mayStart()) {
      return { id, kind: "unavailable", reason: "unavailable" };
    }
    const child = Bun.spawn({
      cmd: [Bun.which(binary) ?? binary, "--version"],
      env: stripChildCredentials(Bun.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    children.own(child);
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const version = VERSION.exec(out)?.[0];
    if (code !== 0 || version === undefined) {
      return { id, kind: "unavailable", reason: "unavailable" };
    }
    return { kind: "version", id, facts: { version } };
  }

  matches(task: string, call: string): boolean {
    const { witness, log } = this.options;
    const address = launchBindingsOf(witness, log).bindingOf?.(task);
    return (
      typeof address === "object" &&
      address.callId === call &&
      address.task === task &&
      isToken(address.token)
    );
  }
  async task(command: TaskCommand, conversation: string): Promise<Observation> {
    const { id, target } = command;
    const { witness, state, log } = this.options;
    const binding = launchBindingsOf(witness, log).bindingOf?.(target);
    const task = witnessedTarget(binding, conversation, target);
    if (task === undefined || typeof binding !== "object") {
      return { kind: "unavailable", id, reason: "unavailable" };
    }
    if (command.kind === "taskOutput") {
      const read = await readAgyTaskLog(state, task);
      if (read === undefined) {
        return { kind: "unavailable", id, reason: "unavailable" };
      }
      return {
        kind: "taskOutput",
        id,
        facts: wireObject([
          ["output", read.tail],
          ["total_bytes", read.bytes],
        ]),
      };
    }
    const stop = await this.launches.stopCommand({ taskId: target, token: binding.token });
    if (stop.outcome === "stopped") {
      return { kind: "ack", id, facts: { stopped: true } };
    }
    if (stop.outcome === "pending" || stop.outcome === "uncertain") {
      return { kind: "unavailable", id, reason: "uncertain" };
    }
    return { kind: "unavailable", id, reason: "unavailable" };
  }
}

function directHookListing(id: string): Observation {
  const hooks = hooksFileOf("")["seatd-pipe"];
  const events = Object.keys(hooks ?? {}).map((name) => ({ name, hookCount: 1 }));
  return { kind: "hooks", id, facts: { events, source: "native launch registration" } };
}

export { DirectActions, directHookListing };

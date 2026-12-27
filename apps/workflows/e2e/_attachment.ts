import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type CheckObjective, compileReactions, type ReactionPlan } from "@seatd/workflow/reactions";
import {
  bootTransportDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchangeDedicated as exchange } from "../src/control/socket.adapter.ts";
import { PRESS } from "./_attachment-peer.ts";
import { PEER } from "./_endpoint-peer.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PORT = "sheet";
const ROLE = "editor";
const PRINT_MS = 20_000;
const PUBLISH_MS = 60_000;
const KEY: { port: string; trigger: string } = { port: PORT, trigger: "first-print" };

function objective(cwd: string, action: string, timeoutMs: number): CheckObjective {
  return {
    action,
    timeoutMs,
    endpoint: {
      template: {
        id: action,
        workspace: "shared",
        cwd,
        argv: [process.execPath, PRESS, cwd, action],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
      },
      catalog: { adapter: "printer", revision: "1" },
      actions: [action],
      cleanupMs: 5000,
    },
  };
}

function plan(name: string, goal: CheckObjective): ReactionPlan {
  return compileReactions(
    name,
    [
      { id: "start", when: "program.started", intent: goal.action },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "resolve", when: "check.unknown", intent: "uncertain" },
      { id: "timeout", when: "check.expired", intent: "expired" },
    ],
    { objective: goal },
  );
}

function publication(home: string, child: CheckObjective): CheckObjective {
  return {
    ...objective(home, "publish", PUBLISH_MS),
    requires: [{ id: PORT, producer: PORT, generation: 1, after: [] }],
    extension: {
      maxProposals: 4,
      maxChildren: 1,
      maxActions: 2,
      maxDepth: 1,
      ports: [{ id: PORT, child, actions: [child.action], successor: ROLE, reserveMs: 10_000 }],
    },
  };
}

async function fixture(resources: AsyncDisposableStack): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootTransportDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
    [SEATD_VARIABLE.roles.current]: ROLE,
  });
  resources.defer(() => daemon.close());
  await client(["init", "--program-root", place.root]);
  return daemon;
}

interface Command {
  readonly action: string;
  readonly [key: string]: unknown;
}

async function send(daemon: PlainDaemon, command: Command): Promise<unknown> {
  const { root } = daemon.place;
  let { token } = daemon;
  if (command.role === ROLE) {
    token = (await Bun.file(`${root}/${ROLE}.token`).text()).trim();
  }
  return exchange(`${root}/workflows.sock`, { token, id: "edition", ...command });
}

async function attach(daemon: PlainDaemon, subject: string): Promise<Record<string, unknown>> {
  const { home } = daemon.place;
  const child = objective(home, "typeset", PRINT_MS);
  const goal = publication(home, child);
  const run = { action: "run", plan: plan("edition", goal), objective: goal, subject };
  const started = await send(daemon, run);
  const observation = {
    id: PORT,
    producer: PORT,
    generation: 1,
    version: 1,
    subject,
    reference: "unprinted",
    isPositive: true,
  };
  const forged = await send(daemon, { action: "observe", observation });
  const proposal = { action: "attach", ...KEY, revision: 0, child: plan("print", child) };
  const pinned = await send(daemon, proposal);
  const conflict = { ...proposal, child: plan("reprint", child) };
  const changed = await send(daemon, conflict);
  const parent = await send(daemon, { action: "show" });
  return { started, forged, pinned, changed, parent };
}

export { attach, fixture, KEY, PORT, plan, publication, ROLE, send };

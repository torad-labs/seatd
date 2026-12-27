import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import {
  bootTransportDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchangeDedicated as exchange } from "../src/control/socket.adapter.ts";
import type { History, Request } from "../src/run/reactions.policy.ts";

const CYLINDER_SERIAL = "private-cylinder-serial";
const LIMIT_MS = 30_000;
const objective: CheckObjective = {
  action: "measure",
  timeoutMs: LIMIT_MS,
  contract: {
    scope: "bench",
    proof: "reading",
    limit: 2,
    effects: {
      measure: { input: { serial: "string" }, outcomes: { reading: { stable: "boolean" } } },
    },
  },
};
const plan = compileProgram(
  program({
    name: "pressure",
    initial: { serial: "", stable: false },
    reducers: [
      reduce({ id: "identify", when: "program.started" }, { serial: "subject" }),
      reduce({ id: "update", when: "reading" }, { stable: "stable" }),
    ],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("measure", { serial: "serial" })),
      on({ id: "repeat", when: "reading" }, ({ choose, request, stop }) =>
        choose("stable", { yes: stop("success"), no: request("measure", { serial: "serial" }) }),
      ),
    ],
  }),
  objective,
);
const START: Command = { action: "run", plan, objective, subject: CYLINDER_SERIAL };

async function fixture(resources: AsyncDisposableStack): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootTransportDaemon(place, { [SEATD_VARIABLE.roles.current]: "analyst,clerk" });
  resources.defer(() => daemon.close());
  await client(["init", "--program-root", place.root]);
  return daemon;
}

function open({ place: { root } }: PlainDaemon): Disposable {
  using resources = new DisposableStack();
  resources.use(
    programHost(resources.use(new WorkflowStore(`${root}/workflows.sqlite`)), root, {
      failed(error: unknown): never {
        throw error;
      },
    }),
  );
  return resources.move();
}

interface Command {
  readonly action: string;
  readonly role?: string;
  readonly [key: string]: unknown;
}

interface Envelope<T> {
  readonly ok: unknown;
  readonly reply: T;
}

async function send(daemon: PlainDaemon, command: Command): Promise<unknown> {
  const { root } = daemon.place;
  let { token } = daemon;
  if (command.role !== undefined) {
    token = (await Bun.file(`${root}/${command.role}.token`).text()).trim();
  }
  const response = await exchange(`${root}/workflows.sock`, { id: "observed", ...command, token });
  if (command.role !== undefined) {
    const wire = JSON.stringify(response);
    if (wire.includes(CYLINDER_SERIAL) || wire.includes(token)) {
      throw new Error(`Private content in role response to ${command.action}`);
    }
  }
  return response;
}

async function accepted<T>(daemon: PlainDaemon, command: Command): Promise<T> {
  const response: Envelope<T> = JSON.parse(JSON.stringify(await send(daemon, command)));
  if (response.ok !== true) {
    throw new Error(`Workflow rejected ${command.action}`);
  }
  return response.reply;
}

function answer(request: Request, isStable: boolean): Command {
  const receipt = {
    request,
    application: String(isStable),
    outcome: "reading",
    fields: { stable: isStable },
  };
  return { action: "answer", receipt };
}

async function finish(daemon: PlainDaemon, id: string, first: Request): Promise<History> {
  const { dispatch } = await accepted<{ dispatch: Request }>(daemon, { ...answer(first, false), id });
  if (dispatch.operation === first.operation) {
    throw new Error("Repeated measurement reused the first operation");
  }
  const result = await accepted<{ cut: { disposition: string } }>(daemon, { ...answer(dispatch, true), id });
  if (result.cut.disposition !== "success" || "dispatch" in result) {
    throw new Error("Stable reading did not finish the run without another dispatch");
  }
  const { history } = await accepted<{ history: History }>(daemon, { action: "show", id });
  return history;
}

export { accepted, CYLINDER_SERIAL, finish, fixture, LIMIT_MS, open, START, send };

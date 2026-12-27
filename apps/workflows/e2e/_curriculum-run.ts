import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../feature-daemon/e2e/_real-holder.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { wire } from "./_curriculum-attachment.ts";
import { bindings, type Session } from "./_curriculum-bindings.ts";
import { campaign } from "./_curriculum-program.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const REPLAY = Bun.fileURLToPath(new URL("./_curriculum-replay.ts", import.meta.url));
const OPTIONAL = /(?:@seatd|packages)\/(?:gym|signals)(?:\/|$)/u;

async function stripped(home: string, histories: History[]) {
  const built = await Bun.build({
    entrypoints: [REPLAY],
    target: "bun",
    format: "esm",
    plugins: [{
      name: "core-only",
      setup(builder) {
        builder.onResolve({ filter: OPTIONAL }, ({ path }) => {
          throw new Error("Optional dependency in executor: " + path);
        });
      },
    }],
  });
  const [entry] = built.outputs;
  if (!entry || built.outputs.length !== 1) throw new Error("Expected a single executable module");
  const file = home + "/executor.mjs";
  await Bun.write(file, entry);
  const processRun = Bun.spawn([process.execPath, "--no-install", file], {
    cwd: home,
    env: { HOME: home },
    stdin: new Response(JSON.stringify(histories)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, text, failure] = await Promise.all([
    processRun.exited, new Response(processRun.stdout).text(), new Response(processRun.stderr).text(),
  ]);
  if (status !== 0) throw new Error(failure);
  const replayed: Cut[] = JSON.parse(text);
  if (!Bun.deepEquals(replayed, histories.map(({ entries }) => entries.at(-1)?.cut))) {
    throw new Error("Stripped replay changed the committed cut");
  }
}

type Run = Pick<Session, "config" | "reverse" | "duplicate" | "recycle" | "wrongParent">;

async function runCourse(options: Run) {
  await using resources = new AsyncDisposableStack();
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const { home, root } = place;
  const holder = await startRealHolder(root);
  resources.defer(() => holder.stop());
  const daemon = await bootPlainDaemon(place, {
    SEATD_TERMINAL_HOLDER: "on",
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
  resources.defer(() => daemon.close());
  const id = "qualification";
  const socket = place.dir + "/training.sock";
  const sealed = place.dir + "/sealed";
  await Bun.write(sealed + "/exam.json", JSON.stringify(options.config.measures), { createPath: true });
  const store = resources.use(new WorkflowStore(root + "/workflows.sqlite"));
  const providers = bindings({ ...options, id, store, daemon, socket, sealed });
  const server = Bun.serve({ unix: socket, fetch: providers.fetch, idleTimeout: 120 });
  resources.defer(async () => { await server.stop(true); });
  const plan = await campaign(home, socket, options.reverse);
  await wire(daemon, { action: "run", id, plan, objective: plan.objective, subject: "initial" });
  const journal = reactions(store);
  const { cut, revision } = journal.read(id);
  const history = journal.history(id);
  await stripped(home, [history, ...providers.history]);
  if (journal.read(id).revision !== revision) throw new Error("Replay changed the source journal");
  const trace = history.entries.flatMap(({ input }) => input.kind === "receipt"
    ? [{ action: input.receipt.request.action, outcome: input.receipt.outcome }]
    : []);
  return { cut, reports: providers.reports, labels: providers.labels, slots: providers.slots, writes: providers.writes, trace };
}

export { runCourse };

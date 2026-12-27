import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Report } from "../../../examples/programs/curriculum-examiner.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../daemon/e2e/_real-holder.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { Cut, History } from "../src/run/reactions.policy.ts";
import { wire } from "./_curriculum-attachment.ts";
import { bindings } from "./_curriculum-bindings.ts";
import type { Course } from "./_curriculum-evidence.ts";
import { Interruption } from "./_curriculum-interrupt.ts";
import { campaign } from "./_curriculum-program.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const REPLAY = Bun.fileURLToPath(new URL("./_curriculum-replay.ts", import.meta.url));
const HOME_KEY = "HOME";
const REQUEST_SECONDS = 120;
const OPTIONAL = /(?:@seatd|packages)\/(?:gym|signals)(?:\/|$)/u;

async function stripped(home: string, histories: History[]): Promise<void> {
  const built = await Bun.build({
    entrypoints: [REPLAY],
    target: "bun",
    format: "esm",
    plugins: [
      {
        name: "core-only",
        setup(builder: Bun.PluginBuilder): void {
          builder.onResolve({ filter: OPTIONAL }, ({ path }) => {
            throw new Error(`Optional dependency in executor: ${path}`);
          });
        },
      },
    ],
  });
  const [entry] = built.outputs;
  if (!entry || built.outputs.length !== 1) {
    throw new Error("Expected a single executable module");
  }
  const file = `${home}/executor.mjs`;
  await Bun.write(file, entry);
  const processRun = Bun.spawn([process.execPath, "--no-install", file], {
    cwd: home,
    env: { [HOME_KEY]: home },
    stdin: Response.json(histories),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, text, failure] = await Promise.all([
    processRun.exited,
    new Response(processRun.stdout).text(),
    new Response(processRun.stderr).text(),
  ]);
  if (status !== 0) {
    throw new Error(failure);
  }
  const replayed: Cut[] = JSON.parse(text);
  if (
    !Bun.deepEquals(
      replayed,
      histories.map(({ entries }) => entries.at(-1)?.cut),
    )
  ) {
    throw new Error("Stripped replay changed the committed cut");
  }
}

interface Run
  extends Record<"reverse", boolean>,
    Partial<Record<"duplicate" | "recycle" | "wrongParent", boolean>> {
  config: Course;
  interrupt?: number;
}

interface Result {
  cut: Cut;
  reports: Report[];
  labels: number[];
  slots: number[];
  writes: string[];
  trace: { action: string; outcome: string }[];
}

async function replayResult(
  store: WorkflowStore,
  { home, id, providers }: { home: string; id: string; providers: ReturnType<typeof bindings> },
): Promise<Result> {
  const journal = reactions(store);
  const { cut, revision } = journal.read(id);
  const history = journal.history(id);
  const links = new Links(store).list(id);
  const returns = history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt" && input.receipt.request.attachment) {
      return [input.receipt];
    }
    return [];
  });
  if (
    links.length !== providers.history.length ||
    returns.length !== links.length ||
    links.some(
      (link, index) =>
        link.state !== "returned" ||
        link.trigger !== returns[index]?.request.operation ||
        link.child !== returns[index]?.fields?.child ||
        link.child !== providers.history[index]?.admission.run ||
        link.digest !== returns[index]?.attachment?.digest ||
        !returns[index]?.attachment?.isSettled ||
        link.result?.value !== returns[index]?.fields?.result ||
        link.result?.status !== "success" ||
        returns[index]?.attachment?.reference !== providers.history[index]?.entries.at(-1)?.cut.proof,
    )
  ) {
    throw new Error("The parent history and settled children disagree");
  }
  await stripped(home, [history, ...providers.history]);
  if (journal.read(id).revision !== revision) {
    throw new Error("Replay changed the source journal");
  }
  const trace = history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [{ action: input.receipt.request.action, outcome: input.receipt.outcome }];
    }
    return [];
  });
  return {
    cut,
    reports: providers.reports,
    labels: providers.labels,
    slots: providers.slots,
    writes: providers.writes,
    trace,
  };
}

async function runCourse(options: Run): Promise<Result> {
  await using resources = new AsyncDisposableStack();
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const { home, root } = place;
  const holder = await startRealHolder(root);
  resources.defer(() => holder.stop());
  const settings = {
    [SEATD_VARIABLE.terminalHolder.current]: "on",
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  };
  let daemon = await bootPlainDaemon(place, settings);
  resources.defer(() => daemon.close());
  const id = "qualification";
  const socket = `${place.dir}/training.sock`;
  const sealed = `${place.dir}/sealed`;
  await Bun.write(`${sealed}/exam.json`, JSON.stringify({ run: id, coverage: 100 }), { createPath: true });
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const providers = bindings({
    config: options.config,
    shouldReverse: options.reverse,
    shouldDuplicate: options.duplicate,
    shouldRecycle: options.recycle,
    hasWrongParent: options.wrongParent,
    id,
    store,
    get daemon(): PlainDaemon {
      return daemon;
    },
    socket,
    sealed,
  });
  await using transport = new AsyncDisposableStack();
  const interruption = serveCourse(transport, socket, providers, options.interrupt);
  const plan = await campaign(home, { socket, shouldReverse: options.reverse });
  const request = { action: "run", id, plan, objective: plan.objective, subject: "initial" };
  const pending = wire(daemon, request);
  if (interruption) {
    await interruption.interrupt(store, id, pending, async () => {
      await daemon.kill();
      daemon = await bootPlainDaemon(place, settings);
      return daemon;
    });
    const journal = reactions(store);
    const prior = journal.history(id);
    const duplicate = await wire<{ cut: Cut }>(daemon, request);
    if (
      !(Bun.deepEquals(duplicate.cut, journal.read(id).cut) && Bun.deepEquals(prior, journal.history(id)))
    ) {
      throw new Error("Repeated admission changed the recovered parent");
    }
  } else {
    await pending;
  }
  return await replayResult(store, { home, id, providers });
}

function serveCourse(
  transport: AsyncDisposableStack,
  socket: string,
  providers: ReturnType<typeof bindings>,
  interrupt: number | undefined,
): Interruption | undefined {
  let interruption: Interruption | undefined;
  if (interrupt !== undefined && interrupt !== 0) {
    interruption = new Interruption(interrupt);
  }
  const server = Bun.serve({
    unix: socket,
    fetch(request: Request, connection: Bun.Server<undefined>): Promise<Response> {
      connection.timeout(request, REQUEST_SECONDS);
      if (interruption) {
        return interruption.intercept(request, providers.fetch);
      }
      return providers.fetch(request);
    },
  });
  transport.defer(async () => {
    await server.stop(true);
  });
  return interruption;
}

export { runCourse };

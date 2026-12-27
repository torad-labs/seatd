import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { PEER } from "./_native-binding-cli.ts";
import { preview } from "./_program-entry.ts";
import { cli, isolated, snapshot } from "./_program-session.ts";

interface Peers {
  agent: readonly string[];
  provider: readonly string[];
}

function declaration(home: string, namespace: string, peers: Peers): string {
  const ledger = `${home}/builds`;
  const peer = (kind: string): string => JSON.stringify([process.execPath, PEER, kind, ledger]);
  const base = preview(home, namespace)
    .replace(peer("chat"), JSON.stringify(peers.agent))
    .replace(peer("lines"), JSON.stringify([...peers.provider, ledger]));
  const pool = base.slice(base.indexOf("const pool ="), base.indexOf("const Revision"));
  if (namespace === "neighbor") {
    return `
import { awakeable, cap, cluster, on, port, scope, stop } from "@seatd/program";
${pool}
const Again = port("revision",{head:"string"});
const Done = port("done",{head:"string"});
export default cluster("neighbor", {
  seats:{}, clients:{buildPool}, wires:[], budget:{maxActions:8,maxWallMs:120000},
  scopes:[scope.keyed("changes",{keyField:"head",policy:"replace-by-key",events:["revision","done"]})],
  rules:[
    on({when:"program.started",wakes:[Again],stops:["failure"]},()=>awakeable(Again,{deadlineMs:90000,onExpire:stop("failure")})),
    on({when:Again,requests:[buildPool.actions.compile]},()=>buildPool.actions.compile({})),
    on({when:"Built",wakes:[Done],stops:["failure"]},()=>awakeable(Done,{deadlineMs:90000,onExpire:stop("failure")})),
    on({when:Done,stops:["success"]},()=>stop("success")),
    on({when:"Error",stops:["failure"]},()=>stop("failure"))
  ]
});`;
  }
  return base
    .replace(
      "const server =",
      `
const upper=cap.program("upper",{cwd:${JSON.stringify(home)},cmd:["tr","a-z","A-Z"],actions:{
  convert:{input:{text:"string"},stdio:{stdin:{field:"text"}},outcomes:{Converted:{stdout:"string"},Error:{}}}
}});
const match=cap.program("match",{cwd:${JSON.stringify(home)},cmd:["grep","-Fx","ORCHARD"],actions:{
  find:{input:{line:"string"},stdio:{stdin:{field:"line"}},outcomes:{Found:{stdout:"string"},Error:{}}}
}});
const server =`,
    )
    .replace("seats:{server,checker}", "seats:{server,checker,upper,match}")
    .replace(
      'when:"program.started",requests:[server.actions.readScreen',
      `when:"program.started",requests:[upper.actions.convert]},data=>upper.actions.convert({text:data.subject})),
    on({when:"Converted",requests:[match.actions.find]},data=>match.actions.find({line:data.stdout})),
    on({when:"Found",requests:[server.actions.readScreen`,
    )
    .replace('brief:"inspect"', 'brief:"Inspect: what is 16 plus 12?"')
    .replace('brief:"close"', 'brief:"Close: double your last answer."')
    .replace('"turn.completed":{}', '"turn.completed":{summary:"string"}')
    .replace('io:"agent",', 'io:"agent",cleanupMs:30000,');
}

const DISCONNECTED = /disconnect|ECONNRESET|connection reset|closed|ended/iu;

function verify(actual: unknown, expected: unknown, field: string): void {
  if (!Bun.deepEquals(actual, expected)) {
    throw new Error(`${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function change(daemon: PlainDaemon, id: string, key: string, event = "revision"): Promise<unknown> {
  try {
    return await daemon.host.programs.keyed(
      { id, scope: "changes", key, event, payload: { head: key } },
      { timeoutMs: 90_000 },
    );
  } catch (cause) {
    const { cut, endpoint } = await snapshot(daemon, id);
    throw new Error(`${id} ${event} ${key}: ${cut.phase}, cleanup ${cut.cleanup}, fault ${endpoint.fault}`, {
      cause,
    });
  }
}

async function recoverySummary(
  daemon: PlainDaemon,
  before: Awaited<ReturnType<typeof snapshot>>,
): Promise<unknown> {
  const recovered = await snapshot(daemon, "preview");
  verify(recovered.cut.phase, "waiting", "recovered phase");
  for (const capability of ["server", "checker", "upper", "match"]) {
    const old = before.endpoint.leaseBindings?.[capability];
    const active = recovered.endpoint.leaseBindings?.[capability];
    if (!(old && active) || active.fence <= old.fence) {
      throw new Error(`Missing a fresh fence for ${capability}`);
    }
  }
  const terminal = before.endpoint.capLives?.server;
  if (terminal?.kind !== "terminal") {
    throw new Error("No holder seat");
  }
  verify(recovered.endpoint.capLives?.server, terminal, "holder binding");
  const read = await daemon.host.readScreen(terminal.seat);
  verify(read.ok, true, "screen read");
  const receipts = recovered.history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [input.receipt];
    }
    return [];
  });
  verify(
    receipts.map((r) => r.request.action),
    ["upper.convert", "match.find", "server.readScreen", "checker.prompt"],
    "receipt actions",
  );
  const prompts = recovered.history.entries.filter(
    ({ input, cut }) => input.kind === "dispatch" && cut.request?.action === "checker.prompt",
  );
  verify(
    prompts.map(({ cut }) => cut.request?.operation),
    [before.cut.request?.operation],
    "prompt dispatches",
  );
  verify(receipts[0]?.fields?.stdout, "ORCHARD", "converted text");
  verify(receipts.at(-1)?.request.operation, before.cut.request?.operation, "prompt operation");
  const summary = receipts.at(-1)?.fields?.summary;
  if (typeof summary !== "string") {
    throw new Error("Missing checker summary");
  }
  return summary;
}

async function settle(daemon: PlainDaemon, ledger: string): Promise<{ drains: string[]; calls: string[] }> {
  await change(daemon, "preview", "one");
  await change(daemon, "preview", "two");
  await change(daemon, "preview", "one", "done");
  const replaced = await snapshot(daemon, "preview");
  verify(replaced.cut.keyedScopes?.changes?.activeKey, "two", "active key");
  verify(replaced.cut.archivedReplies?.at(-1)?.key, "one", "archived reply");
  await change(daemon, "preview", "two", "done");
  const settled = await snapshot(daemon, "preview");
  verify(settled.cut.disposition, "success", "settled disposition");
  const drains = settled.history.entries.flatMap(({ input }) => {
    if (input.kind !== "drainFinalizer") {
      return [];
    }
    const entry = settled.cut.finalizers?.find((f) => f.id === input.id);
    if (entry) {
      return [entry.action];
    }
    return [];
  });
  verify(drains, ["checker.prompt", "server.kill"], "drained actions");
  await change(daemon, "neighbor", "two");
  await change(daemon, "neighbor", "two", "done");
  const original = await Bun.file(ledger).text();
  const rows = original
    .trim()
    .split("\n")
    .map((line): { pid: number; namespace: string } => JSON.parse(line));
  const calls = rows.map((row) => row.namespace);
  verify(calls, ["neighbor", "preview", "preview", "neighbor"], "provider clients");
  verify(new Set(rows.map((row) => row.pid)).size, 1, "provider process count");
  const replay = await cli(daemon.place, "replay", "preview");
  if (
    typeof replay !== "object" ||
    replay === null ||
    !("disposition" in replay) ||
    replay.disposition !== "success"
  ) {
    throw new Error("Preview replay did not succeed");
  }
  verify((await snapshot(daemon, "preview")).history, settled.history, "replay history");
  verify(await Bun.file(ledger).text(), original, "replay ledger");
  return { drains, calls };
}

async function combined(peers: Peers): Promise<{ summary: unknown; drains: string[]; calls: string[] }> {
  await using resources = new AsyncDisposableStack();
  const session = await isolated(resources);
  let { daemon } = session;
  const { place } = daemon;
  const { home } = place;
  const ledger = `${home}/builds`;
  await Bun.write(ledger, "");
  const gate = Promise.withResolvers<Bun.Socket<undefined>>();
  const listener = Bun.listen<undefined>({
    unix: `${home}/prompt.sock`,
    socket: {
      data(socket: Bun.Socket<undefined>): void {
        gate.resolve(socket);
      },
    },
  });
  resources.defer(() => listener.stop(true));
  async function start(id: string): Promise<unknown> {
    const text = declaration(home, id, { ...peers, agent: [...peers.agent, `${home}/prompt.sock`] });
    await Bun.write(`${home}/${id}.ts`, text);
    return cli(place, "run", `${id}.ts`, "orchard", "--id", id);
  }
  await start("neighbor");
  await change(daemon, "neighbor", "one");
  const pending = start("preview");
  const agent = await Promise.race([
    gate.promise,
    pending.then((): never => {
      throw new Error("Expected the agent to hold a live prompt");
    }),
  ]);
  const before = await snapshot(daemon, "preview");
  daemon = await restartPrompt(session, before, pending, agent);
  const summary = await recoverySummary(daemon, before);
  const { drains, calls } = await settle(daemon, ledger);
  return { summary, drains, calls };
}

async function restartPrompt(
  session: Awaited<ReturnType<typeof isolated>>,
  before: Awaited<ReturnType<typeof snapshot>>,
  pending: Promise<unknown>,
  agent: Bun.Socket<undefined>,
): Promise<PlainDaemon> {
  let { daemon } = session;
  if (before.cut.phase !== "sent" || before.cut.request?.action !== "checker.prompt") {
    throw new Error("No outstanding checker prompt");
  }
  const terminal = before.endpoint.capLives?.server;
  if (terminal?.kind !== "terminal") {
    throw new Error("No holder seat");
  }
  const prior = daemon.pid;
  const lost = pending.catch((error: unknown) => String(error));
  daemon = await session.restart();
  const failure = await lost;
  if (typeof failure !== "string" || !DISCONNECTED.test(failure)) {
    throw new Error(`Expected CLI disconnection, got ${String(failure)}`);
  }
  if (daemon.pid === prior) {
    throw new Error("Daemon did not restart");
  }
  const during = await snapshot(daemon, "preview");
  verify(during.cut.request, before.cut.request, "pending request");
  verify(
    during.endpoint.capLives?.checker?.binding,
    before.endpoint.capLives?.checker?.binding,
    "checker binding",
  );
  agent.write("release");
  await daemon.host.programs.recover({ id: "preview" }, { timeoutMs: 90_000 });
  return daemon;
}

export { combined };

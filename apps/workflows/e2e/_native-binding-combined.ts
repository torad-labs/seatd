import { expect } from "bun:test";
import { PEER } from "./_native-binding-cli.ts";
import { preview } from "./_program-entry.ts";
import { cli, isolated, snapshot } from "./_program-session.ts";

interface Peers {
  agent: readonly string[];
  provider: readonly string[];
}

function declaration(home: string, namespace: string, peers: Peers): string {
  const ledger = home + "/builds";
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
  return base.replace('const server =', `
const upper=cap.program("upper",{cwd:${JSON.stringify(home)},cmd:["tr","a-z","A-Z"],actions:{
  convert:{input:{text:"string"},stdio:{stdin:{field:"text"}},outcomes:{Converted:{stdout:"string"},Error:{}}}
}});
const match=cap.program("match",{cwd:${JSON.stringify(home)},cmd:["grep","-Fx","ORCHARD"],actions:{
  find:{input:{line:"string"},stdio:{stdin:{field:"line"}},outcomes:{Found:{stdout:"string"},Error:{}}}
}});
const server =`).replace("seats:{server,checker}", "seats:{server,checker,upper,match}")
    .replace('when:"program.started",requests:[server.actions.readScreen', `when:"program.started",requests:[upper.actions.convert]},data=>upper.actions.convert({text:data.subject})),
    on({when:"Converted",requests:[match.actions.find]},data=>match.actions.find({line:data.stdout})),
    on({when:"Found",requests:[server.actions.readScreen`)
    .replace('brief:"inspect"', 'brief:"Inspect: what is 16 plus 12?"')
    .replace('brief:"close"', 'brief:"Close: double your last answer."')
    .replace('"turn.completed":{}', '"turn.completed":{summary:"string"}')
    .replace('io:"agent",', 'io:"agent",cleanupMs:30000,');
}

async function combined(peers: Peers): Promise<{ summary: unknown; drains: string[]; calls: string[] }> {
  await using resources = new AsyncDisposableStack();
  const session = await isolated(resources);
  let { daemon } = session;
  const { place } = daemon;
  const { home } = place;
  const ledger = home + "/builds";
  await Bun.write(ledger, "");
  const gate = Promise.withResolvers<Bun.Socket<undefined>>();
  const listener = Bun.listen<undefined>({
    unix: home + "/prompt.sock",
    socket: { data(socket: Bun.Socket<undefined>): void { gate.resolve(socket); } },
  });
  resources.defer(() => listener.stop(true));
  async function start(id: string): Promise<unknown> {
    const text = declaration(home, id, { ...peers, agent: [...peers.agent, home + "/prompt.sock"] });
    await Bun.write(home + "/" + id + ".ts", text);
    return cli(place, "run", id + ".ts", "orchard", "--id", id);
  }
  const change = (id: string, key: string, event = "revision") =>
    daemon.host.programs.keyed({ id, scope:"changes", key, event, payload:{head:key} });
  await start("neighbor");
  await change("neighbor","one");
  const pending = start("preview");
  const agent = await Promise.race([gate.promise, pending.then((): never => {
    throw new Error("Expected the agent to hold a live prompt");
  })]);
  const before = await snapshot(daemon,"preview");
  expect(before.cut).toMatchObject({phase:"sent", request:{action:"checker.prompt"}});
  const terminal = before.endpoint.capLives?.server;
  if (terminal?.kind !== "terminal") {
    throw new Error("No holder seat");
  }
  const prior = daemon.pid;
  const lost = pending.catch((error: unknown) => String(error));
  daemon = await session.restart();
  expect(await lost).toMatch(/disconnect|ECONNRESET|connection reset|closed|ended/iu);
  expect(daemon.pid).not.toBe(prior);
  const during = await snapshot(daemon, "preview");
  expect(during.cut.request).toEqual(before.cut.request);
  expect(during.endpoint.capLives?.checker?.binding).toEqual(before.endpoint.capLives?.checker?.binding);
  agent.write("release");
  await daemon.host.programs.recover({id:"preview"},{timeoutMs:90000});
  const recovered = await snapshot(daemon, "preview");
  expect(recovered.cut.phase).toBe("waiting");
  for (const capability of ["server", "checker", "upper", "match"]) {
    const old = before.endpoint.leaseBindings?.[capability];
    const active = recovered.endpoint.leaseBindings?.[capability];
    if (!old || !active || active.fence <= old.fence) {
      throw new Error("Missing a fresh fence for " + capability);
    }
  }
  expect(recovered.endpoint.capLives?.server).toEqual(terminal);
  const read = await daemon.host.readScreen(terminal.seat);
  expect(read.ok).toBe(true);
  const receipts = recovered.history.entries.flatMap(({input}) => input.kind === "receipt" ? [input.receipt] : []);
  expect(receipts.map(r => r.request.action)).toEqual(["upper.convert","match.find","server.readScreen","checker.prompt"]);
  expect(receipts[0]?.fields?.stdout).toBe("ORCHARD");
  expect(receipts.at(-1)?.request.operation).toBe(before.cut.request?.operation);
  const summary = receipts.at(-1)?.fields?.summary;
  expect(summary).toBeTruthy();
  await change("preview","one");
  await change("preview","two");
  await change("preview","one","done");
  const replaced = await snapshot(daemon,"preview");
  expect(replaced.cut.keyedScopes?.changes?.activeKey).toBe("two");
  expect(replaced.cut.archivedReplies?.at(-1)?.key).toBe("one");
  await change("preview","two","done");
  const settled = await snapshot(daemon,"preview");
  expect(settled.cut.disposition).toBe("success");
  const drains = settled.history.entries.flatMap(({ input }) => {
    if (input.kind !== "drainFinalizer") return [];
    const entry=settled.cut.finalizers?.find(f=>f.id===input.id);
    return entry ? [entry.action] : [];
  });
  expect(drains).toEqual(["checker.prompt","server.kill"]);
  await change("neighbor","two");
  await change("neighbor","two","done");
  const original = await Bun.file(ledger).text();
  const rows = original.trim().split("\n").map((line): {pid:number;namespace:string}=>JSON.parse(line));
  const calls = rows.map(row=>row.namespace);
  expect(calls).toEqual(["neighbor","preview","preview","neighbor"]);
  expect(new Set(rows.map(row=>row.pid)).size).toBe(1);
  expect(await cli(place,"replay","preview")).toMatchObject({disposition:"success"});
  expect((await snapshot(daemon,"preview")).history).toEqual(settled.history);
  expect(await Bun.file(ledger).text()).toBe(original);
  return {summary,drains,calls};
}

export { combined };

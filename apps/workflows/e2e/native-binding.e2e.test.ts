import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../feature-daemon/e2e/_real-holder.ts";

const CLI = Bun.fileURLToPath(new URL("../../cli/src/cli/seatd-entry.ts", import.meta.url));
const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("./_native-binding-peer.ts", import.meta.url));
const LIMIT_MS = 60_000;
const ENV: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: PIPE,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};

async function invoke(place: { root: string; home: string }, ...args: string[]): Promise<void> {
  const child = Bun.spawn([process.execPath, CLI, ...args, "--root", place.root], {
    env: Object.fromEntries([
      ["HOME", place.home],
      ["PATH", process.env.PATH],
      [SEATD_VARIABLE.root.current, place.root],
    ]),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`Program CLI exited ${code}: ${err} ${out}`);
  }
}

function dispatch(home: string): string {
  return `
import {cap,on,port,program,reduce,stop} from "@seatd/program";
const upper = cap.program("upper",{
  cmd:["tr","a-z","A-Z"],cwd:${JSON.stringify(home)},
  actions:{convert:{input:{text:"string"},stdio:{stdin:{field:"text"}},outcomes:{Converted:{stdout:"string"},Failed:{}}}}
});
const filter = cap.program("filter",{
  cmd:["grep","-Fx","--"],cwd:${JSON.stringify(home)},
  actions:{match:{input:{text:"string",pattern:"string"},stdio:{stdin:{field:"text"},argv:["pattern"]},outcomes:{Matched:{exitCode:"number"},Missed:{}}}}
});
const Converted = port<{stdout:string}>("Converted",{stdout:"string"});
export default program({name:"dispatch",initial:{converted:""},caps:[upper,filter],rules:[
  reduce(Converted,(_,data)=>({converted:data.stdout})),
  on({when:"program.started",requests:[upper.actions.convert]},data=>upper.actions.convert({text:data.subject})),
  on({when:Converted,requests:[filter.actions.match]},data=>filter.actions.match({text:data.stdout,pattern:"HELLO"})),
  on({when:"Matched",stops:["success"]},()=>stop("success")),
  on({when:"Failed",stops:["failure"]},()=>stop("failure")),
  on({when:"Missed",stops:["failure"]},()=>stop("failure")),
]});`;
}

test(
  "one daemon dispatches ordinary binaries with declared success and failure and replays after restart",
  async () => {
    const place = await plainPlace("private");
    let daemon = await bootPlainDaemon(place, ENV);
    try {
      const source = `${place.home}/dispatch.ts`;
      await Bun.write(source, dispatch(place.home));
      await invoke(place, "run", source, "hello", "--id", "match");
      const before = await daemon.host.programs.show({ id: "match" });
      expect(before).toMatchObject({ cut: { phase: "closed", disposition: "success", values: { converted: "HELLO" } } });
      await invoke(place, "run", source, "bye", "--id", "miss");
      expect(await daemon.host.programs.show({ id: "miss" })).toMatchObject({
        cut: { phase: "closed", disposition: "failure" },
      });
      await daemon.kill();
      daemon = await bootPlainDaemon(place, ENV);
      await invoke(place, "replay", "match");
      expect(await daemon.host.programs.show({ id: "match" })).toMatchObject({
        cut: { phase: "closed", disposition: "success" },
      });
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

function preview(home: string, ledger: string, keeper = false): string {
  const cmd = (mode: string): string => JSON.stringify([process.execPath, PEER, mode, ledger]);
  const provider = `
const provider=cap.service("build",{
  access:"shared",revision:"r1",capacity:2,queue:1,cwd:${JSON.stringify(home)},cmd:${cmd("lines")},io:"jsonl",
  actions:{
    compile:{input:{},outcomes:{Built:{serial:"number",pid:"number"},Error:{}}},
    hold:{input:{},outcomes:{Resumed:{},Error:{}}}
  }
});`;
  if (keeper) {
    return `
import {cap,on,program,stop} from "@seatd/program";
${provider}
const keeper=provider.client("keeper",{use:["hold","compile"],namespace:"keeper",snapshot:"r1"});
export default program({name:"keep",caps:[keeper],timeoutMs:45000,rules:[
  on({when:"program.started",requests:[keeper.actions.hold]},()=>keeper.actions.hold({})),
  on({when:"Resumed",requests:[keeper.actions.compile]},()=>keeper.actions.compile({})),
  on({when:"Built",stops:["success"]},()=>stop("success")),
  on({when:"Error",stops:["failure"]},()=>stop("failure")),
]});`;
  }
  const terminal = ["/bin/sh", "-c", 'printf READY; read line; test -f "$1"', "server", `${ledger}.reviewed`];
  return `
import {cap,cluster,on,program,stop} from "@seatd/program";
const server=cap.program("server",{
  cwd:${JSON.stringify(home)},cmd:${JSON.stringify(terminal)},io:"pty",cleanupMs:5000,
  actions:{readScreen:{input:{expect:"string"},outcomes:{Ready:{screen:"string"},Error:{}}},
    write:{input:{text:"string"},outcomes:{"input.done":{},Error:{}}},
    waitExit:{input:{},outcomes:{"terminal.done":{exitCode:"number"},Error:{}}}}
});
const checker=cap.program("checker",{
  cwd:${JSON.stringify(home)},cmd:${cmd("chat")},io:"agent",dependsOn:["server"],
  actions:{prompt:{input:{brief:"string"},outcomes:{"review.done":{turnId:"string"},Error:{}}}}
});
${provider}
const buildPool=provider.client("buildPool",{use:["compile"],namespace:"preview",snapshot:"r1"});
const unit=cluster("preview",{
  seats:{server,checker},clients:{buildPool},budget:{maxActions:8,maxWallMs:30000},rules:[
    on({when:"program.started",requests:[server.actions.readScreen,server.actions.waitExit,server.actions.write,checker.actions.prompt]},
      ()=>server.actions.readScreen({expect:"READY"},{onExit:[
        server.actions.waitExit({}),server.actions.write({text:"done\\n"}),checker.actions.prompt({brief:"finish review"})
      ]})),
    on({when:"Ready",requests:[checker.actions.prompt]},()=>checker.actions.prompt({brief:"Review this build"})),
    on({when:"review.done",requests:[buildPool.actions.compile]},()=>buildPool.actions.compile({})),
    on({when:"Built",stops:["success"]},()=>stop("success")),
    on({when:"Error",stops:["failure"]},()=>stop("failure")),
  ]
});
export default program({name:"preview-run",clusters:[unit],rules:[]});`;
}

test(
  "a holder terminal, conversational peer and shared JSONL client execute under one daemon; replay sends nothing",
  async () => {
    const place = await plainPlace("private");
    const holder = await startRealHolder(place.root);
    const daemon = await bootPlainDaemon(place, { ...ENV, [SEATD_VARIABLE.terminalHolder.current]: "on" });
    const ledger = `${place.home}/calls`;
    const waiting = Promise.withResolvers<() => void>();
    const gate = Bun.listen<undefined>({
      unix: `${ledger}.gate`,
      socket: {
        data(socket: Bun.Socket<undefined>): void {
          waiting.resolve(() => {
            socket.write("resume");
          });
        },
      },
    });
    try {
      const source = `${place.home}/preview.ts`;
      await Bun.write(ledger, "");
      await Bun.write(source, preview(place.home, ledger));
      const other = `${place.home}/keeper.ts`;
      await Bun.write(other, preview(place.home, ledger, true));
      const keeper = invoke(place, "run", other, "background", "--id", "other");
      const release = await Promise.race([
        waiting.promise,
        keeper.then((): never => {
          throw new Error("Second client left before admission");
        }),
      ]);
      await invoke(place, "run", source, "preview", "--id", "sample");
      expect(await daemon.host.programs.show({ id: "sample" })).toMatchObject({
        cut: {
          phase: "closed",
          disposition: "success",
          finalizers: [{ status: "drained" }, { status: "drained" }, { status: "drained" }],
        },
      });
      release();
      await keeper;
      expect(await daemon.host.programs.show({ id: "other" })).toMatchObject({
        cut: { phase: "closed", disposition: "success" },
      });
      const original = await Bun.file(ledger).text();
      const calls = original
        .trim()
        .split("\n")
        .map((line): { name: string; pid: number } => JSON.parse(line));
      expect(calls.map((row) => row.name)).toEqual(["hold", "compile", "compile"]);
      expect(new Set(calls.map((row) => row.pid)).size).toBe(1);
      await invoke(place, "replay", "sample");
      expect(await Bun.file(ledger).text()).toBe(original);
    } finally {
      gate.stop(true);
      await daemon.close();
      await holder.stop();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

test(
  "a replacement survives restart; a late key cannot dispatch again",
  async () => {
    const place = await plainPlace("private");
    let daemon = await bootPlainDaemon(place, ENV);
    const id = "edits";
    const change = (key: string): Promise<unknown> =>
      daemon.host.programs.keyed({
        id,
        scope: "revision",
        key,
        event: "Changed",
        payload: { rev: key },
      });
    try {
      const source = `${place.home}/watch.ts`;
      await Bun.write(
        source,
        `
import {awakeable,cap,emit,on,port,program,scope,stop} from "@seatd/program";
const Changed=port<{rev:string}>("Changed",{rev:"string"});
const Finish=port("Finish",{});
const echo=cap.program("echo",{cmd:["cat"],cwd:${JSON.stringify(place.home)},
  actions:{render:{input:{rev:"string"},outcomes:{Rendered:{rev:"string"},Failed:{}}}}
});
export default program({
  name:"watch",mode:"service",limit:8,timeoutMs:45000,caps:[echo],
  scopes:[scope.keyed("revision",{keyField:"rev",policy:"replace-by-key",events:["Changed"]})],
  rules:[
    on({when:"program.started",emits:[Changed]},()=>emit(Changed,{rev:"initial"})),
    on({when:Changed,requests:[echo.actions.render]},data=>echo.actions.render({rev:data.rev})),
    on({when:"Rendered",wakes:[Finish],stops:["failure"]},()=>awakeable(Finish,{deadlineMs:30000,onExpire:stop("failure")})),
    on({when:Finish,stops:["success"]},()=>stop("success")),
    on({when:"Failed",stops:["failure"]},()=>stop("failure")),
  ]
});`,
      );
      await invoke(place, "run", source, "initial", "--id", id);
      await change("first");
      await change("second");
      const expected = { activeKey: "second", epoch: 2, supersededKeys: ["first"] };
      expect(await daemon.host.programs.show({ id })).toMatchObject({
        cut: { phase: "waiting", keyedScopes: { revision: expected } },
      });
      await daemon.kill();
      daemon = await bootPlainDaemon(place, ENV);
      await change("first");
      expect(await daemon.host.programs.show({ id })).toMatchObject({
        cut: {
          phase: "waiting",
          keyedScopes: { revision: expected },
          archivedReplies: [{ key: "first", event: "Changed" }],
          remaining: 5,
        },
      });
      await daemon.host.stopProgram({ id });
      await invoke(place, "replay", id);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

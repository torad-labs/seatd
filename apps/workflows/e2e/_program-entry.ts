/** Trusted test declarations. The executables receive literal argv, never an adapter. */
export function pipeline(home: string): string {
  return `
import { cap, on, program, stop } from "@seatd/program";
const upper = cap.program("upper", {
  cwd: ${JSON.stringify(home)}, cmd: ["tr", "a-z", "A-Z"], io: "stdio",
  actions: { convert: {input: {text:"string"}, outcomes: {converted:{stdout:"string"}, invalid:{}}} }
});
const match = cap.program("match", {
  cwd: ${JSON.stringify(home)}, cmd: ["grep", "-F", "ORCHARD"], io: "stdio",
  actions: { find: {input: {line:"string"}, outcomes: {found:{stdout:"string"}, absent:{}}} }
});
export default program({ name:"lookup", caps:[upper,match], rules:[
  on({when:"program.started",requests:[upper.actions.convert]}, data =>
    upper.actions.convert({text:data.subject})),
  on({when:"converted",requests:[match.actions.find]}, result =>
    match.actions.find({line:result.stdout})),
  on({when:"found",stops:["success"]}, result => stop("success", result.stdout)),
  on({when:"invalid",stops:["failure"]}, () => stop("failure")),
  on({when:"absent",stops:["failure"]}, () => stop("failure"))
]});
`;
}

export function preview(home: string, namespace: string): string {
  const peer = Bun.fileURLToPath(new URL("./_native-binding-peer.ts", import.meta.url));
  const ledger = home + "/builds";
  const cwd = JSON.stringify(home);
  const provider = [process.execPath, peer, "lines", ledger];
  return `
import { awakeable, cap, cluster, on, port, scope, stop } from "@seatd/program";
const server = cap.program("server", {
  cwd:${cwd}, cmd:["cat"], io:"pty",
  actions:{
    readScreen:{input:{},outcomes:{"screen.ok":{},"screen.failed":{}}},
    kill:{input:{},outcomes:{"terminal.ok":{},"terminal.failed":{}}}
  }
});
const checker = cap.program("checker", {
  cwd:${cwd}, cmd:${JSON.stringify([process.execPath, peer, "chat", ledger])},
  io:"agent", dependsOn:["server"],
  actions:{prompt:{input:{brief:"string"},outcomes:{"turn.completed":{},"turn.failed":{}}}}
});
const pool = cap.service("pool", {
  cwd:${cwd}, cmd:${JSON.stringify(provider)}, io:"jsonl", access:"shared",
  revision:"r1", capacity:2, queue:2,
  actions:{compile:{input:{},outcomes:{"Built":{},"Error":{}}}}
});
const buildPool = pool.client("buildPool", {use:["compile"],namespace:${JSON.stringify(namespace)}});
const Revision = port("revision",{head:"string"});
const Done = port("done",{head:"string"});
export default cluster("preview", {
  seats:{server,checker}, clients:{buildPool},
  scopes:[scope.keyed("changes",{keyField:"head",policy:"replace-by-key",events:["revision","done"]})],
  budget:{maxActions:40,maxWallMs:90000},wires:[],
  rules:[
    on({when:"program.started",requests:[server.actions.readScreen,server.actions.kill,checker.actions.prompt]},
      () => server.actions.readScreen({}, {onExit:[server.actions.kill({}), checker.actions.prompt({brief:"close"})]})),
    on({when:"screen.ok",requests:[checker.actions.prompt]}, () => checker.actions.prompt({brief:"inspect"})),
    on({when:"turn.completed",wakes:[Revision],stops:["failure"]},
      () => awakeable(Revision,{deadlineMs:60000,onExpire:stop("failure")})),
    on({when:Revision,requests:[buildPool.actions.compile]}, () => buildPool.actions.compile({})),
    on({when:"Built",wakes:[Done],stops:["failure"]},
      () => awakeable(Done,{deadlineMs:60000,onExpire:stop("failure")})),
    on({when:Done,stops:["success"]}, () => stop("success")),
    on({when:"terminal.ok",stops:["failure"]}, () => stop("failure")),
    on({when:"terminal.failed",stops:["failure"]}, () => stop("failure")),
    on({when:"screen.failed",stops:["failure"]}, () => stop("failure")),
    on({when:"turn.failed",stops:["failure"]}, () => stop("failure")),
    on({when:"Error",stops:["failure"]}, () => stop("failure"))
  ]
});
`;
}

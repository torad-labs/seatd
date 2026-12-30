import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder, owning } from "../../acp/_acp-owned-processes.ts";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { realFolderOf } from "../../adapters/host-files/real-place.adapter.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { DirectTasks } from "./agy-direct-tasks.service.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { TerminalDelivery } from "./agy-terminal-input.service.ts";
import { terminalTask } from "./agy-terminal-task.policy.ts";

afterAll(endOwned);
const root="aaaa-bbbb";
test("terminal task, hook launch and late host completion identify one address",()=>{
  const events:Observation[]=[];
  const tasks=new DirectTasks(v=>events.push(v));
  for(const index of [3,4]){
    const task=root+"/task-"+index;
    tasks.launches.set(index,{root,task,category:"command",call:"call"+index});
    const start={type:"GENERIC",status:"RUNNING",step_index:index,content:"Created At: date\nTool is running as a background task with task id: "+task+"\n"};
    const row=terminalTask(start,root)!;
    expect(row.state).toBe("RUNNING");
    expect(terminalTask(start,"bbbb")).toBeUndefined();
    tasks.running(row.index,root);tasks.running(row.index,root);
    const content="<SYSTEM_MESSAGE>\n[Message] timestamp=date sender="+task+" priority=high content=Task id \""+task+"\" finished with result:\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\nDuration: 7s\nCommand exited with code 0.\nCommand output:\nCommand exited with code 1.";
    const done={type:"SYSTEM_MESSAGE",status:"DONE",content};
    expect(terminalTask(done,"bbbb")).toBeUndefined();
    expect(terminalTask({...done,content:content.replace("Duration:", "Log:")},root)).toBeUndefined();
    const end=terminalTask(done,root)!;
    expect(end.state).toBe("DONE");
    if(index===3){tasks.beginStop(task);tasks.settleShell(task,true);}
    tasks.step({step_index:end.index,state:end.state,step_type:"tool",tool_name:"run_command"},root);
  }
  expect(events.map(v=>v.kind==="taskEnded"?v.outcome:v.kind)).toEqual(["taskStarted","stopped","taskStarted","completed"]);
});

test("only a complete native spawn result binds a child to its actual tool call",()=>{
  const seen:Observation[]=[];
  const tasks=new DirectTasks(x=>seen.push(x));
  const id="00000000-0000-4000-8000-000000000021";
  const result={type:"GENERIC",status:"DONE",source:"MODEL",step_index:6,
    content:'Created the following subagent:\n{"conversationId":"'+id+'"}'};
  tasks.launches.set(6,{category:"agent",root,call:"parent-tool",task:root+"/task-6"});
  tasks.childResult("other",result);
  tasks.childResult(root,{...result,truncated_fields:["content"]});
  tasks.childResult(root,{...result,source:"USER_EXPLICIT"});
  tasks.childResult(root,{...result,content:"Command output:\n"+result.content});
  tasks.childResult(root,{...result,step_index:5});
  expect(seen).toHaveLength(0);
  tasks.childResult(root,result);tasks.childResult(root,result);
  expect(seen).toMatchObject([{kind:"taskStarted",id,task:id,call:"parent-tool",category:"agent"}]);
  expect(tasks.children.get(id)?.root).toBe(root);
});

const frameWidth = 112;
const line = "─".repeat(frameWidth);
const nativeTick = 400;
const firstReceipt = 2;
const secondReceipt = 4;

function queueFrame(rows: readonly string[], draft = ""): string {
  let hint = "esc to cancel";
  if (rows.length > 0) {
    hint = "Press up to edit queued messages";
  }
  return [
    "active",
    ...rows.map((text) => `▸ ${text}`),
    line,
    `> ${draft}`,
    line,
    `${hint}   Gemini Helium · low`,
  ].join("\n");
}

function receiptRow(text: string, step: number): string {
  const row = wireObject([
    ["source", "USER_EXPLICIT"],
    ["type", "USER_INPUT"],
    ["status", "DONE"],
    ["step_index", step],
    ["content", `<USER_REQUEST>\n${text}\n</USER_REQUEST>`],
  ]);
  return `${JSON.stringify(row)}\n`;
}

function redrawTerminal(endpoint: object): void {
  if ("redraw" in endpoint && typeof endpoint.redraw === "function") {
    endpoint.redraw();
    return;
  }
  throw new Error("Missing terminal redraw");
}

function installClock(endpoint: object): void {
  if ("keyboard" in endpoint && endpoint.keyboard instanceof TerminalDelivery) {
    let tick = 0;
    Object.assign(endpoint.keyboard, {
      clock: () => {
        tick += nativeTick;
        return tick;
      },
    });
    return;
  }
  throw new Error("Missing terminal keyboard");
}

function turnAdapter(dir: string, events: Observation[]): InteractiveAgy {
  const adapter = new InteractiveAgy({
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    binary: "",
    model: "gemini-helium",
    effort: "low",
    prefix: "claude-antigravity--",
    log: (): undefined => undefined,
    witness: {
      dir,
      binDir: dir,
      generation: "1",
      origin: { bootId: undefined, pidDomain: undefined },
      close: (): undefined => undefined,
    },
  });
  adapter.bind((event) => events.push(event));
  installClock(adapter);
  return adapter;
}

interface OwnerRead {
  adapter: InteractiveAgy;
  events: Observation[];
  show(rows: readonly string[], draft?: string): void;
  send(id: string, text: string): void;
}

function queued(id: string, text: string): Command {
  return { kind: "defer", id, priority: "next", isInput: true, parts: [text] };
}

async function readReceipts(
  fixture: { bodies: readonly [string, string, string]; receipts: readonly string[] },
  check: (owner: OwnerRead) => void,
): Promise<string> {
  const base = realFolderOf("/tmp");
  if (base === undefined) {
    throw new Error("Missing temporary folder");
  }
  const dir = `${base}/seatd-read-${crypto.randomUUID()}`;
  const clean = ownFolder(dir);
  const path = `${dir}/brain/${crypto.randomUUID()}/.system_generated/logs/transcript_full.jsonl`;
  const events: Observation[] = [];
  const adapter = turnAdapter(dir, events);
  const sink = owning(Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {} }));
  const bytes = new Response(sink.stdout).text();
  let frame = queueFrame([]);
  let visible: readonly string[] = [];
  Object.assign(adapter, {
    profile: dir,
    turn: { id: "root", step: 1, fingerprint: "" },
    eligible: true,
    screen: { frame: () => frame, [Symbol.dispose]: () => undefined },
    term: { write: (keys: string) => sink.stdin.write(keys), close: () => undefined },
  });
  function show(rows: readonly string[], draft = ""): void {
    visible = rows;
    frame = queueFrame(rows, draft);
    redrawTerminal(adapter);
  }
  function send(id: string, text: string): void {
    const command = queued(id, text);
    if (adapter.writable(command) !== undefined || adapter.dispatch(command) !== "transferring") {
      throw new Error(`Missing native transfer for ${id}`);
    }
    show(visible, text);
    show([...visible, text]);
  }
  try {
    const [a, b, c] = fixture.bodies;
    send("A", a);
    send("B", b);
    send("C", c);
    const transcript = fixture.receipts
      .map((payload, index) => receiptRow(payload, firstReceipt * (index + 1)))
      .join("");
    await Bun.write(path, transcript, { createPath: true });
    show([]);
    show([]);
    check({ adapter, events, show, send });
  } finally {
    Object.assign(adapter, { term: undefined });
    adapter.close();
    await sink.stdin.end();
    await sink.exited;
    clean();
  }
  return bytes;
}

function transfers(bodies: readonly string[]): string {
  return bodies.map((text) => `\x1b[200~${text}\x1b[201~\r`).join("");
}

function receiptsOf(events: Observation[]): Observation[] {
  return events.filter((event) => event.kind === "pickup" || event.kind === "inputReceipt");
}

const different = ["alpha", "bravo", "charlie"] as const;
const repeated = ["same", "same", "same"] as const;
for (const bodies of [different, repeated]) {
  test(`one native read delivers two receipt groups before D, first body ${bodies[0]}`, async () => {
    const [a, b, c] = bodies;
    const bytes = await readReceipts({ bodies, receipts: [a, `${b}\n${c}`] }, ({ events, send, adapter }) => {
      expect(receiptsOf(events)).toEqual([
        { kind: "inputReceipt", id: "A", step: firstReceipt, members: ["A"] },
        { kind: "pickup", id: "A", step: firstReceipt, ordinal: 0, count: 1 },
        { kind: "inputReceipt", id: "B", step: secondReceipt, members: ["B", "C"] },
        { kind: "pickup", id: "B", step: secondReceipt, ordinal: 0, count: 2 },
        { kind: "pickup", id: "C", step: secondReceipt, ordinal: 1, count: 2 },
      ]);
      expect(adapter.dispatch({ kind: "queueUpdate", id: "stale", target: "B", priority: "now" })).toBe(
        "unavailable",
      );
      expect(adapter.writable(queued("D", "delta"))).toBeUndefined();
      send("D", "delta");
      expect(adapter.writable(queued("E", "echo"))).toBeUndefined();
    });
    expect(bytes).toBe(transfers([...bodies, "delta"]));
  });
}

test("missing owner receipts cannot hold a blank editor or supply an unrelated target", async () => {
  const bytes = await readReceipts(
    { bodies: different, receipts: ["bravo\ncharlie"] },
    ({ events, send, show, adapter }) => {
      expect(receiptsOf(events)).toEqual([]);
      const afterRead = events.length;
      const next = queued("D", "delta");
      show([], "other draft");
      expect(adapter.writable(next)).toBeInstanceOf(Promise);
      show([]);
      expect(adapter.writable(queued("D", "delta"))).toBeUndefined();
      send("D", "delta");
      expect(adapter.writable(queued("E", "echo"))).toBeUndefined();
      expect(receiptsOf(events)).toEqual([]);
      const cancel = adapter.dispatch({ kind: "withdraw", id: "cancel", target: "C" });
      const promote = adapter.dispatch({ kind: "queueUpdate", id: "promote", target: "B", priority: "now" });
      for (const disposition of [cancel, promote]) {
        expect(["scope_mismatch", "unavailable"]).toContain(disposition);
      }
      show(["delta"]);
      expect(events.filter((event) =>
        ["ack", "withdrawal", "terminalGesture", "nativePromotion", "inputReceipt", "pickup"].includes(event.kind),
      )).toEqual([]);
      const displayed = events.slice(afterRead).filter((event) => event.kind === "pendingRows");
      for (const row of displayed) {
        expect(row.members).toEqual(["D"]);
      }
    },
  );
  expect(bytes).toBe(transfers([...different, "delta"]));
});

for (const text of ["charlie\nbravo", different.join("\n")]) {
  test(`a later native row cannot reuse a consumed prefix or reorder members, ${text.length} bytes`, async () => {
    const bytes = await readReceipts({ bodies: different, receipts: ["alpha", text] }, ({ events }) => {
      expect(receiptsOf(events)).toEqual([
        { kind: "inputReceipt", id: "A", step: firstReceipt, members: ["A"] },
        { kind: "pickup", id: "A", step: firstReceipt, ordinal: 0, count: 1 },
      ]);
    });
    expect(bytes).toBe(transfers(different));
  });
}

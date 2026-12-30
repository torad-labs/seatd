import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { launch, setup } from "./_desktop-scenes.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";

test("one scoped, unchanged Desktop allowance goes to one live hook only",()=>{
  for (const match of [true,false]){
    const answers:unknown[]=[];
    const hooks=new DirectHooks(()=>{},()=>"gate");
    const input={ServerName:"fixture",ToolName:"list",Arguments:{}};
    const h=hookRunOf({payload:{conversationId:"root",hookEventName:"PreToolUse",toolCall:{id:"specific",name:"call_mcp_tool",args:input}},gone:new Promise<void>(()=>{}),answer:r=>{answers.push(r);}});
    if(!h)throw new Error("no hook");
    hooks.take(h);
    const decode=(target:string)=>desktopCommand(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:"gate",response:{behavior:"allow",toolUseID:target,updatedInput:match?input:{...input,ServerName:"elsewhere"}}}}));
    const wrong=decode("other");
    const right=decode("specific");
    if(wrong.kind!=="decision"||right.kind!=="decision")throw new Error("missing decision");
    expect(hooks.answer(wrong)).toBe("expired");
    expect(answers).toHaveLength(0);
    expect(hooks.answer(right)).toBe("answered");
    expect(hooks.answer(right)).toBe("expired");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({decision:match?"auto_approve":"deny"});
    hooks.close();
  }
});
test("next always reaches the native input and waiting notices cannot authorize a future hook",async()=>{
  const root=mkdtempSync(join(tmpdir(),"one-next-"));
  const s=setup(root);
  try{
    launch(s);
    s.adapter.input="active";
    s.adapter.address={root:s.owner,step:1};
    const count=s.effects.length;
    expect(s.send("next",user(s.id(),"Maple","next")).disposition).toBe("isolated");
    expect(s.effects[count]?.value).toMatchObject({channel:"stdin"});
    expect(s.send("later",user(s.id(),"Willow","later")).disposition).toBe("unsupported");
    for (const id of [s.id(),s.id()])s.send("waiting",{type:"control_request",id,name:"set_message_waiting",payload:{waiting:true}});
    expect(s.send("tail",user(s.id(),"B","next")).disposition).toBe("isolated");
    expect(s.send("head",user(s.id(),"A","now")).disposition).toBe("unavailable");
    expect(s.effects).toHaveLength(count+2);
    s.adapter.input=undefined;
  }finally{await s.client.close();rmSync(root,{recursive:true});}
});

const visibleLine = "printf sample";
const permissionFrame = `Requesting permission for:\n  ${visibleLine}\n\n> 1. Yes, run command\n`;
const nativeInput = wireObject([
  ["CommandLine", visibleLine],
  ["Cwd", "."],
]);
const nativeCall: JsonRecord = { name: "run_command", args: nativeInput };
const firstStep = 2;
const nextStep = 4;

interface PermissionAsk {
  id: string;
  call: string;
  input: JsonRecord;
}
interface Decision {
  behavior: "allow" | "deny";
  input?: JsonRecord;
}
interface PermissionScene {
  asks: PermissionAsk[];
  record(step: number, calls?: JsonRecord[]): void;
  show(frame?: string): void;
  switchOwner(): void;
  answer(ask: PermissionAsk, decision: Decision): Dispatch | Promise<Dispatch>;
}

function capturePermission(line: string, asks: PermissionAsk[]): void {
  const frame = parseJsonRecordLine(line);
  const request = recordField(frame, "request");
  if (request?.subtype !== "can_use_tool") {
    return;
  }
  const id = stringField(frame, "request_id");
  const call = stringField(request, "tool_use_id");
  const input = recordField(request, "input");
  if (id === undefined || call === undefined || input === undefined || request.tool_name !== "run_command") {
    throw new Error("Incomplete Desktop permission");
  }
  asks.push({ id, call, input });
}

function currentAsk(asks: PermissionAsk[]): PermissionAsk {
  const ask = asks.at(-1);
  if (!ask) {
    throw new Error("Missing Desktop permission");
  }
  return ask;
}

function permissionAdapter(dir: string, write: (keys: string) => void, frame: () => string): InteractiveAgy {
  const adapter = new InteractiveAgy({
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    binary: "",
    model: undefined,
    effort: undefined,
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
  Object.assign(adapter, {
    profile: dir,
    turn: { id: "root", step: 1, fingerprint: "" },
    screen: { frame, [Symbol.dispose]: () => undefined },
    term: { write, close: () => undefined },
  });
  return adapter;
}

function redrawPermission(endpoint: object): void {
  if ("redraw" in endpoint && typeof endpoint.redraw === "function") {
    endpoint.redraw();
    return;
  }
  throw new Error("Missing terminal redraw");
}

async function permissions(check: (scene: PermissionScene) => void): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "seatd-permission-")));
  const owner = join(dir, "brain", crypto.randomUUID());
  const logs = join(owner, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const asks: PermissionAsk[] = [];
  const translator = desktopOperations(
    { sessionId: crypto.randomUUID(), uuid: () => crypto.randomUUID() },
    (line) => capturePermission(line, asks),
  );
  const sink = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {} });
  const bytes = new Response(sink.stdout).text();
  let screen = "";
  const adapter = permissionAdapter(
    dir,
    (keys) => sink.stdin.write(keys),
    () => screen,
  );
  const bound = bindOperations({ translator, adapter }, dir);
  try {
    check({
      asks,
      record(step: number, calls: JsonRecord[] = [nativeCall]): void {
        const row = wireObject([
          ["type", "PLANNER_RESPONSE"],
          ["source", "MODEL"],
          ["status", "DONE"],
          ["step_index", step],
          ["tool_calls", calls],
        ]);
        appendFileSync(join(logs, "transcript_full.jsonl"), `${JSON.stringify(row)}\n`);
      },
      show(frame = permissionFrame): void {
        screen = frame;
        redrawPermission(adapter);
      },
      switchOwner(): void {
        renameSync(owner, join(dir, "brain", crypto.randomUUID()));
      },
      answer({ id, call }: PermissionAsk, { behavior, input }: Decision): Dispatch | Promise<Dispatch> {
        const result = wireObject([
          ["behavior", behavior],
          ["toolUseID", call],
          ["updatedInput", input],
        ]);
        return bound.read(encodeDesktop({ type: "control_response", id, result }));
      },
    });
  } finally {
    Object.assign(adapter, { term: undefined });
    await bound.close();
    await sink.stdin.end();
    await sink.exited;
    rmSync(dir, { recursive: true, force: true });
  }
  return bytes;
}

test("identical command lines in separate planner steps get independent Desktop decisions", async () => {
  const bytes = await permissions(({ record, show, asks, answer }) => {
    record(firstStep);
    show();
    show();
    expect(asks).toHaveLength(1);
    const first = currentAsk(asks);
    expect(first.input).toEqual(nativeInput);
    expect(answer({ ...first, call: "different" }, { behavior: "allow" })).toBe("expired");
    const changed = wireObject([
      ["CommandLine", visibleLine],
      ["Cwd", "elsewhere"],
    ]);
    expect(answer(first, { behavior: "allow", input: changed })).toBe("scope_mismatch");
    expect(answer(first, { behavior: "allow", input: first.input })).toBe("answered");
    show();
    expect(asks).toHaveLength(1);
    expect(answer(first, { behavior: "allow" })).toBe("expired");
    record(nextStep);
    show();
    show();
    expect(asks).toHaveLength(2);
    const second = currentAsk(asks);
    expect(second.id).not.toBe(first.id);
    expect(second.call).not.toBe(first.call);
    expect(second.input).toEqual(first.input);
    expect(answer(first, { behavior: "allow" })).toBe("expired");
    expect(answer(second, { behavior: "deny" })).toBe("answered");
    show();
    expect(asks).toHaveLength(2);
    expect(answer(second, { behavior: "allow" })).toBe("expired");
  });
  expect(bytes).toBe("\r\x1b");
});

test("a new planner step invalidates the old answer before the next terminal repaint", async () => {
  const bytes = await permissions(({ record, show, asks, answer }) => {
    record(firstStep);
    show();
    const first = currentAsk(asks);
    record(nextStep);
    expect(answer(first, { behavior: "allow" })).toBe("expired");
    show();
    expect(asks).toHaveLength(2);
    expect(answer(first, { behavior: "allow" })).toBe("expired");
    expect(answer(currentAsk(asks), { behavior: "deny" })).toBe("answered");
  });
  expect(bytes).toBe("\x1b");
});

test("a vanished terminal prompt cannot revive its Desktop address on redraw", async () => {
  const bytes = await permissions(({ record, show, asks, answer }) => {
    record(firstStep);
    show();
    const first = currentAsk(asks);
    show("working");
    expect(answer(first, { behavior: "allow" })).toBe("expired");
    show();
    expect(answer(first, { behavior: "allow" })).toBe("expired");
  });
  expect(bytes).toBe("");
});

test("a replacement owner cannot receive an old answer for the same step and text", async () => {
  const bytes = await permissions(({ record, show, asks, answer, switchOwner }) => {
    record(firstStep);
    show();
    const first = currentAsk(asks);
    switchOwner();
    expect(answer(first, { behavior: "allow" })).toBe("expired");
    show();
    expect(answer(first, { behavior: "deny" })).toBe("expired");
  });
  expect(bytes).toBe("");
});

test("two matching calls in one planner supply no unique terminal target", async () => {
  const bytes = await permissions(({ record, show, asks }) => {
    record(firstStep, [nativeCall, nativeCall]);
    show();
    show();
    expect(asks).toEqual([]);
  });
  expect(bytes).toBe("");
});

test("an ambiguous planner invalidates an unanswered unique call", async () => {
  const bytes = await permissions(({ record, show, asks, answer }) => {
    record(firstStep);
    show();
    const first = currentAsk(asks);
    record(nextStep, [nativeCall, nativeCall]);
    show();
    expect(asks).toHaveLength(1);
    expect(answer(first, { behavior: "allow" })).toBe("expired");
  });
  expect(bytes).toBe("");
});

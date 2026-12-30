import {expect,jest,test} from "bun:test";
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {Database} from "bun:sqlite";
import {InteractiveAgy} from "./agy-interactive.adapter.ts";
import {agyRosterOf} from "./agy-roster.policy.ts";
import {correlateHook,plannerEnd} from "./agy-terminal-end.policy.ts";
import {hookRunOf} from "./agy-pipe-lines.policy.ts";
import {parseClaudeArgs} from "../../acp/acp-args.policy.ts";
import {bindOperations} from "../../stream/operation-binding.service.ts";
import {desktopOperations} from "../../translators/desktop-operations.service.ts";
import {encodeDesktop} from "../../translators/desktop-wire.policy.ts";
import {session} from "../../translators/_desktop-samples.ts";
import {user} from "../../translators/_desktop-cases.ts";
import {editor} from "./agy-terminal-input.service.ts";
import type {JsonRecord} from "../../acp/acp-json.types.ts";
import type {DirectHooks} from "./agy-direct-hooks.service.ts";
import type {Observation} from "../../stream/operation.types.ts";

const low="gemini-helium-low";
const after="gemini-4-neon-low";
const bar="─".repeat(112);
const input=(model:string,draft="")=>["activity",bar,">"+draft,bar," ● [0:00:02] one"," ● [0:00:02] two",bar,
  "? for shortcuts          "+model+" · low · 2 task(s) · /tasks"].join("\n");
const change=encodeDesktop({type:"control_request",id:"pick",name:"set_model",payload:{model:"claude-antigravity--gem-4-neon"}});
const settings=encodeDesktop({type:"control_request",id:"read",name:"get_settings",payload:{}});
const planner={source:"MODEL",type:"PLANNER_RESPONSE",status:"DONE",content:"visible",step_index:4,model:low};

test("standard binding with two running workers routes a parent picker independently of result or idle",async()=>{
  // The final keyboard write is recorded only. These are supplied screen
  // fixtures, not model or worker observations. No AGY executable is opened.
  const dir=mkdtempSync(join(tmpdir(),"seatd-picker-"));
  const standard={folder:dir,library:"",namespace:[]};
  const adapter=new InteractiveAgy({standard,launch:parseClaudeArgs([],{fallbackVersion:"2.1.358"}),
    binary:"",model:"gemini-helium",effort:"low",prefix:"claude-antigravity--",log:()=>{},
    witness:{dir,binDir:dir,generation:"1",origin:{bootId:undefined,pidDomain:undefined},close(){}}});
  const output:JsonRecord[]=[],writes:string[]=[];
  const translator=desktopOperations({sessionId:session,uuid:()=>crypto.randomUUID()},line=>output.push(JSON.parse(line)));
  const bound=bindOperations({translator,adapter},dir);
  let frame=input("Gemini Helium"," unsent");
  const address={id:"root",step:0,invocation:0,fingerprint:""};
  const run=hookRunOf({payload:{hookEventName:"Stop",conversationId:"root",rootConversationId:"root",
    terminationReason:"NO_TOOL_CALL",fullyIdle:false},gone:new Promise<void>(()=>{}),answer:()=>{}});
  if(!run)throw Error("no supplied hook");
  const wall=adapter as unknown as {redraw():void;finish():void;turn:unknown;routes:DirectHooks};
  Object.assign(adapter,{turn:address,profile:dir,eligible:true,expectedModel:"Gemini Helium",
    roster:agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)"),
    screen:{frame:()=>frame,[Symbol.dispose](){}},term:{write:(key:string)=>writes.push(key),close(){}}});
  const show=(view:string)=>{frame=view;wall.redraw();};
  try{
    const tasks=wall.routes.tasks;
    for(const step of [2,3]){
      tasks.launches.set(step,{root:"root",task:"root/task-"+step,category:"command",call:"tool-"+step});
      tasks.running(step,"root");
    }
    const pending=bound.read(change);
    expect(writes).toEqual([]);
    show("Requesting permission for:\ncommand\n> 1. Yes, run command");
    expect(writes).toEqual([]);
    correlateHook(address,"root",run);
    expect(plannerEnd([planner],address,true,true)).toBeUndefined();
    show(input("Gemini Helium"));
    expect(await pending).toBe("requested");
    expect(writes).toEqual(["/model"]);
    show(input("Gemini Helium"," /model"));
    expect(writes).toEqual(["/model"]);
    const suggestion="> /model                                           Set a model, or run a single prompt on another model";
    show(["> /model",bar,"> /model x",bar,suggestion].join("\n"));
    expect(writes).toEqual(["/model"]);
    show([bar,"> /model",bar,suggestion].join("\n"));
    const menu="\nSwitch Model\n> Gemini Neon\n  Gemini Helium (current)\n\n  Effort  ◂        ◉──────────────○\n                  low          medium\nKeyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back";
    show(menu);show(menu);
    expect(writes).toEqual(["/model","\r","\r"]);
    expect(output.some(x=>x.type==="control_response")).toBe(false);
    writeFileSync(join(dir,"settings.json"),JSON.stringify({model:"Gemini Neon (Low)"}));
    show(input("Gemini Neon"));show(frame);
    expect(output.filter(x=>x.type==="control_response")).toMatchObject([{response:{request_id:"pick",subtype:"success",response:{selected_model:"gemini-4-neon",source:"native_picker",effort:"low"}}}]);
    expect(wall.turn).toBe(address);
    expect(tasks.shell.size).toBe(2);
    expect(output.some(x=>x.type==="result"||x.subtype==="task_notification")).toBe(false);
    expect(await bound.read(settings)).toBe("local");
    expect(output.at(-1)).toMatchObject({response:{response:{effective:{model:after}}}});
    expect(editor(frame)).toMatchObject({model:"Gemini Neon",draft:""});
    expect(await bound.read(encodeDesktop(user(crypto.randomUUID(),"Confirm")))).toBe("transferring");
    expect(writes.at(-1)).toBe("\x1b[200~Confirm\x1b[201~");
    show(input("Gemini Neon"," Confirm"));
    expect(writes.at(-1)).toBe("\r");
    const db=new Database(bound.path,{readonly:true});
    try{
      expect(db.query("select operation from exchange where phase='attempt'").values()).toEqual([["selectModel"],["settings"],["submit"]]);
    }finally{db.close();}
  }finally{wall.finish();await bound.close();rmSync(dir,{recursive:true,force:true});}
});
test("assistant metadata reports the planner of that reply, falling back to the launch value only when absent",()=>{
  const out:JsonRecord[]=[];
  const projection=desktopOperations({sessionId:session,uuid:()=>crypto.randomUUID()},line=>out.push(JSON.parse(line)));
  projection.tell({kind:"ready",id:"open",model:low});
  projection.tell({kind:"terminal",id:"later",status:"success",result:{response:"one",model:after}});
  projection.tell({kind:"terminal",id:"without",status:"success",result:{response:"two"}});
  expect(out.filter(v=>v.type==="assistant")).toMatchObject([{message:{model:after}},{message:{model:low}}]);
});

const initialPicker = { kind: "selectModel", id: "first", model: "gemini-4-neon" } as const;
const nextPicker = { kind: "selectModel", id: "second", model: "gemini-helium" } as const;
const activePrompt = { kind: "submit", id: "active", parts: ["Confirm"] } as const;
const unknownSelection = { kind: "unavailable", id: "first", reason: "uncertain" } as const;
const pickerDelay = 10_000;
const promptMenu = [
  bar,
  "> /model",
  bar,
  "> /model  Set a model, or run a single prompt on another model",
].join("\n");

function selectionMenu(selected: string, current: string): string {
  return [
    "",
    "Switch Model",
    `> ${selected}`,
    `  ${current} (current)`,
    "",
    "  Effort  ◂        ◉──────────────○",
    "                  low          medium",
    "Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back",
  ].join("\n");
}

function redrawTerminal(endpoint: object): void {
  if ("redraw" in endpoint && typeof endpoint.redraw === "function") {
    endpoint.redraw();
    return;
  }
  throw new Error("Missing terminal redraw");
}

interface LatePicker {
  adapter: InteractiveAgy;
  events: Observation[];
  show(view: string): void;
  save(label: string): void;
  writes: string[];
}

function openPicker(dir: string, write: (keys: string) => void): LatePicker {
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
  const events: Observation[] = [];
  const writes: string[] = [];
  adapter.bind((event) => events.push(event));
  let frame = input("Gemini Helium");
  const show = (view: string): void => {
    frame = view;
    redrawTerminal(adapter);
  };
  const save = (label: string): void =>
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: label }));
  mkdirSync(join(dir, "brain"));
  Object.assign(adapter, {
    opening: "open",
    profile: dir,
    eligible: true,
    roster: agyRosterOf("gemini-helium-low\tGemini Helium (Low)\ngemini-4-neon-low\tGemini Neon (Low)"),
    screen: { frame: () => frame, [Symbol.dispose]: () => undefined },
    term: {
      write: (keys: string): void => {
        writes.push(keys);
        write(keys);
      },
      close: (): undefined => undefined,
    },
  });
  show(frame);
  Object.assign(adapter, { turn: { id: "parent", step: 1, fingerprint: "" } });
  return { adapter, events, show, save, writes };
}

async function afterDeadline(check: (fixture: LatePicker) => void): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "seatd-picker-delay-"));
  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {} });
  const bytes = new Response(child.stdout).text();
  const fixture = openPicker(dir, (keys) => child.stdin.write(keys));
  const { adapter, show } = fixture;
  jest.useFakeTimers();
  try {
    adapter.dispatch(initialPicker);
    show(promptMenu);
    show(selectionMenu("Gemini Neon", "Gemini Helium"));
    jest.advanceTimersByTime(pickerDelay);
    check(fixture);
  } finally {
    Object.assign(adapter, { term: undefined });
    adapter.close();
    jest.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    await child.stdin.end();
    await child.exited;
  }
  return bytes;
}

test("a late native selection leaves the expired picker uncertain and the next picker targets its own model", async () => {
  const bytes = await afterDeadline(({ adapter, events, show, save, writes }) => {
    expect(events[0]).toMatchObject({ kind: "ready", model: low });
    expect(events.at(-1)).toEqual(unknownSelection);
    expect(adapter.writable(nextPicker)).toBeInstanceOf(Promise);
    save("Gemini Neon (Low)");
    show(input("Gemini Neon", " unsent"));
    expect(adapter.writable(nextPicker)).toBeInstanceOf(Promise);
    expect(writes).toEqual(["/model", "\r", "\r"]);
    show(input("Gemini Neon"));
    expect(adapter.dispatch({ kind: "settings", id: "visible" })).toBe("local");
    expect(events.at(-1)).toMatchObject({ facts: { effective: { model: after } } });
    expect(adapter.writable(nextPicker)).toBeUndefined();
    expect(adapter.dispatch(nextPicker)).toBe("requested");
    show(promptMenu);
    show(selectionMenu("Gemini Helium", "Gemini Neon"));
    save("Gemini Helium (Low)");
    show(input("Gemini Neon"));
    show(input("Gemini Helium").replace("· low", "· high"));
    expect(events.filter((event) => event.id === "second")).toEqual([]);
    show(input("Gemini Helium"));
    const replies = events.filter((event) => event.id === "second");
    expect(replies).toHaveLength(1);
    const [ack] = replies;
    if (ack?.kind !== "ack") {
      throw new Error("Expected native picker acknowledgement");
    }
    expect(ack.facts.selected_model).toBe(nextPicker.model);
    expect(ack.facts.effort).toBe("low");
    expect(ack.facts.source).toBe("native_picker");
    expect(events.filter((event) => event.id === "first")).toEqual([unknownSelection]);
  });
  expect(bytes).toBe("/model\r\r/model\r\r");
});

test("active input uses the late native editor without typing into the picker or an unsent draft", async () => {
  const bytes = await afterDeadline(({ adapter, events, show, save, writes }) => {
    expect(events.at(-1)).toEqual(unknownSelection);
    expect(adapter.writable(activePrompt)).toBeInstanceOf(Promise);
    save("Gemini Neon (Low)");
    const active = ["working", bar, ">", bar, "esc to cancel   Gemini Neon · low"].join("\n");
    show(active.replace(">", "> unsent"));
    expect(adapter.writable(activePrompt)).toBeInstanceOf(Promise);
    expect(writes).toEqual(["/model", "\r", "\r"]);
    show(active);
    expect(adapter.writable(activePrompt)).toBeUndefined();
    expect(adapter.dispatch(activePrompt)).toBe("transferring");
    show(active.replace(">", "> Confirm"));
    expect(events.filter((event) => event.id === "first")).toEqual([unknownSelection]);
    expect(writes).toEqual(["/model", "\r", "\r", `\x1b[200~${activePrompt.parts[0]}\x1b[201~`, "\r"]);
  });
  expect(bytes).toBe(`/model\r\r\x1b[200~${activePrompt.parts[0]}\x1b[201~\r`);
});

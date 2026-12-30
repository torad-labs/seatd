import {desktopModelOf} from "../../acp/acp-args.policy.ts";
import type {AgyRoster} from "../../acp/acp.types.ts";

interface Pick {model:string; label:string; effort:string;}
type PickerPhase="gesture"|"options"|"commit";

function pickFor(model:string,prefix:string,roster:AgyRoster,effort:string):Pick | undefined {
  const alias=model.replace(/\[\d+[km]\]$/iu,"");
  const rows=roster.models.filter(row=>row.id===alias || desktopModelOf(row.id,prefix)===alias);
  const [entry]=rows;
  if(!entry || rows.length!==1 || !entry.efforts.includes(effort))return undefined;
  return {model:entry.id,label:entry.label,effort};
}
function footer(frame:string):{name:string;effort:string}|undefined{
  const match=/\? for shortcuts\s+([^·\n]+?)\s*·\s*(low|medium|high|xhigh|max|minimal)\b/u.exec(frame.trimEnd().split("\n").at(-1)??"");
  return match?{name:match[1]!.trim(),effort:match[2]!}:undefined;
}
function idle(frame:string):boolean{
  if(!footer(frame))return false;
  const panel=frame.trimEnd().split("\n");
  const help=panel.pop()??"";
  if(!/^─+$/u.test(panel.pop()??""))return false;
  // With active commands the TUI draws a task list *under* the editor.
  // Its entries are live output, never the draft or the selected model.
  if(help.includes("task(s)") && panel.at(-1)?.trim()!==">"){
    const size=panel.length;
    while(/^\s*● \[\d+:\d+:\d+\] /u.test(panel.at(-1)??""))panel.pop();
    if(panel.length===size || !/^─+$/u.test(panel.pop()??""))return false;
  }
  return panel.at(-1)?.trimEnd()===">";
}
// This is a transport address, not a claim that the conversation ended.
// AGY also presents this empty command editor beneath a live task panel.
function pickerEditor(frame:string,model:string|undefined):boolean{
  return !!model && idle(frame) && footer(frame)?.name===model;
}
function localPickerMenu(frame:string):boolean{
  const lines=frame.trimEnd().split("\n");
  const help="Set a model, or run a single prompt on another model";
  // AGY also prefixes the highlighted completion below the editor with ">".
  const prompt=lines.findLastIndex(line=>line.startsWith(">") && line.replace(/\s+/gu," ")!==`> /model ${help}`);
  if(prompt<0||lines[prompt]!=="> /model")return false;
  // Require the live suggestion next to the editor, never a stale /model
  // example in scrollback or the name of a different command.
  return lines.some((line,i)=>Math.abs(i-prompt)<=12 && line.includes(help));
}
// Never press Return on text in an unrecognized screen. The menu and the highlighted
// entry must be present on this redraw. No model name is ever typed into a prompt.
function selection(frame:string, target:Pick):string|undefined{
  const menu=frame.slice(frame.lastIndexOf("\nSwitch Model\n"));
  if(!menu.includes("enter Select") || !menu.includes("←/→ Effort"))return;
  const rows=menu.split("\n").slice(2).filter(s=>/^[> ] [A-Z]/u.test(s) && !s.trimStart().startsWith("Effort"));
  const selected=rows.findIndex(s=>s.startsWith("> "));
  const index=rows.findIndex(s=>s.slice(2).replace(/\s+\(current\)\s*$/u,"").trim()===target.label);
  if(index<0 || selected<0)return;
  if(index!==selected)return index>selected?"\x1b[B":"\x1b[A";
  const lines=menu.split("\n");
  const k=lines.findIndex(s=>s.includes("Effort") && s.includes("◉"));
  const labels=lines[k+1]?.trim().split(/\s+/u)??[];
  const at=k<0?-1:lines[k]!.indexOf("◉");
  const pos=lines[k+1]?.indexOf(target.effort)??-1;
  if(!labels.includes(target.effort) || at<0 || pos<0)return;
  return at<pos?"\x1b[C":at>=pos+target.effort.length?"\x1b[D":"\r";
}
export {pickFor,selection,footer,idle,pickerEditor,localPickerMenu};
export type {Pick,PickerPhase};

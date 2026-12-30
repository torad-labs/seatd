// Independent native reference. Run by batch_resume.py only, with a fresh AGY home.
import {RioScreen} from "../../packages/screen-engine/src/rio-screen.ts";
import {footer,idle} from "../../apps/pipe/src/drivers/agy/agy-picker.policy.ts";
import {appendFileSync,readFileSync,readdirSync,existsSync,watch} from "node:fs";
import {join} from "node:path";
const [root,cli,workspace,bindir]=process.argv.slice(2);
const home=Bun.env.HOME!;
const profile=join(root!,"agy"), folder=join(home,".gemini/antigravity-cli");
if(!root?.startsWith("/var/tmp/seatd-wire-review-"+process.getuid!()+"/batch-") || !workspace?.includes("/.seatd-picker-") || !cli || !bindir || process.env.SEATD_BATCH_RESULTS+'/native'!==root)throw Error("isolated run only");
const size={cols:112,rows:35},screen=new RioScreen({...size,scrollback:0,libraryPath:home+"/.local/lib/seatd/libseatd_screen.so"});
const sample=join(root,"gestures.jsonl"), t0=performance.now();
let last="",stage="launch",pending=false;
const note=(event:string,facts={})=>appendFileSync(sample,JSON.stringify({ms:Math.round(performance.now()-t0),event,...facts})+"\n",{mode:0o600});
const command=["/usr/bin/bwrap","--ro-bind","/","/","--dev","/dev","--unshare-pid","--proc","/proc","--die-with-parent",
 "--bind",profile,folder,"--ro-bind",folder+"/cache/onboarding.json",folder+"/cache/onboarding.json",
 "--bind",root+"/tmp","/tmp","--bind",root+"/work",workspace,"--chdir",workspace,cli,"--no-server","--model","gemini-helium","--effort","low"];
const request="Use no tools. Write twelve short numbered lines about trees. If extra words arrive, include them exactly in order.";
const a="Include MAPLE.",b="Include WILLOW.";
let keyboardAfter=0;
const send=(phase:string,keys:string)=>{stage=phase;note(phase);p.terminal!.write(keys)};
const post=(phase:string,text:string)=>send(phase,"\x1b[200~"+text+"\x1b[201~\r");
const onChange=()=>{
 if(pending)return;pending=true;
 setImmediate(()=>{pending=false;if(p.terminal?.closed)return;
 const frame=screen.frame(), f=footer(frame.replace(/\n(?:esc to cancel|  Press up to edit queued messages)(?=\s+Gemini Helium · low\s*$)/iu,"\n? for shortcuts"));
 const lines=frame.trimEnd().split("\n").slice(-12);
 // Limit the capture to observable editor and queue fields. No generated private text.
 const safe=lines.filter(x=>/queued|immediately|MAPLE|WILLOW|shortcuts|to interrupt|esc to cancel|^>$|^─+$|question|trust|to edit|permission|send now|working|Esc to|^thinking/i.test(x)&&!x.includes("/")&&!x.includes("@")&&x.length<=116).map(x=>x.replace(/─{4,}/gu,"----"));
 const change=JSON.stringify(safe);
 if(change!==last){last=change;note("screen",{safe});}
 const roots=readdirSync(profile+"/brain").filter(x=>/^[0-9a-f-]{36}$/.test(x));
 const path=profile+"/brain/"+roots[0]+"/.system_generated/logs/transcript_full.jsonl";
 const rows=roots.length===1&&existsSync(path)?readFileSync(path,"utf8").split("\n").slice(0,-1).map(x=>JSON.parse(x)):[];
 if(rows.some(r=>r.type==="PLANNER_RESPONSE"&&r.model&&r.model!=="gemini-helium-low")){stage="unverified";return;}
 if(!f || f.name.toLowerCase()!=="gemini helium" || f.effort!=="low")return;
 if(stage==="launch"&&idle(frame)&&!rows.length)return post("pinned",request);
 const busy=/\n>\n─+\n(?:esc to cancel|  Press up to edit queued messages)\s+Gemini Helium · low\s*$/iu.test(frame);
 const ready=busy&&rows.some(r=>r.type==="USER_INPUT"&&r.status==="DONE");
 if(stage==="pinned"&&ready)return post("next1",a);
 if(stage==="next1"&&ready&&lines.some(x=>x.startsWith("▸ "+a))){
   // Native PromptModel.Update ignores nonempty submits less than 300 ms apart.
   keyboardAfter=performance.now()+300;
   send("draft2","\x1b[200~"+b+"\x1b[201~");
   setTimeout(onChange,301);return;
 }
 if(stage==="draft2"&&performance.now()>=keyboardAfter&&lines.at(-3)==="> "+b&&lines.at(-1)?.includes("edit queued messages")&&frame.includes("▸ "+a))return send("next2","\r");
 if(stage==="next2"&&ready&&lines.at(-3)===">"&&lines.at(-1)?.includes("edit queued messages")&&lines.some((x,i)=>x==="▸ "+a&&lines[i+1]?.startsWith("▸ "+b)))return send("native_now","\x1bm");
 if(!["launch","exit"].includes(stage)&&idle(frame)&&rows.some(r=>r.type==="PLANNER_RESPONSE"&&r.status==="DONE"&&r.content&&!r.tool_calls?.length)&&!lines.some(x=>x.startsWith("▸ "))&&!frame.includes("esc to interrupt"))send("exit","\x04\x04");
 });
};
const p=Bun.spawn({cmd:command,env:{HOME:home,USER:Bun.env.USER,DBUS_SESSION_BUS_ADDRESS:Bun.env.DBUS_SESSION_BUS_ADDRESS,LANG:"C.UTF-8",PATH:bindir,TERM:"xterm-256color",XDG_RUNTIME_DIR:"/tmp"},terminal:{...size,name:"xterm-256color",data:(_,bytes)=>{screen.feed(bytes);onChange()}}});
const w=watch(profile+"/brain",{recursive:true},onChange);
const guard=setTimeout(()=>{note("unresolved",{stage});p.kill()},45000);
await p.exited;clearTimeout(guard);w.close();p.terminal?.close();screen[Symbol.dispose]();note("finished",{stage});

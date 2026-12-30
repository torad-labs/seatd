import {existsSync,readFileSync,realpathSync,statSync} from "node:fs";
import {join,dirname} from "node:path";
import {arrayField,parseJsonRecordLine} from "../../acp/acp-json.policy.ts";
import type {AcpBridgeConfig} from "../../acp/acp-bridge-config.policy.ts";
import type {ClaudeLaunchArgs} from "../../acp/acp.types.ts";

interface DesktopOwner {
  folder:string;
  library:string;
  namespace:string[];
  mode?:string;
}

// Select exactly once, before reading any Desktop frame or starting AGY. Never
// switch an existing owner. Other programs, explicit transports, legacy forks
// and sessions with no native address retain their existing entry points.
function desktopOwner(bridge:AcpBridgeConfig,launch:ClaudeLaunchArgs):DesktopOwner|undefined{
  if(!bridge.isLaunched||bridge.isRecorded||bridge.isDirect||bridge.isInteractive||bridge.explicitWire||
     launch.fork||process.platform!=="linux"||!Bun.env.HOME)return;
  const mode=new Map([["default",""],["acceptEdits","accept-edits"],["auto","auto"],["plan","plan"]]).get(launch.permissionMode);
  if(mode===undefined)return;
  try {
    const home=realpathSync(Bun.env.HOME);
    const folder=join(home,".gemini","antigravity-cli");
    const library=[join(dirname(process.execPath),"libseatd_screen.so"),join(home,".local/lib/seatd/libseatd_screen.so")].find(existsSync);
    if(!library||realpathSync(folder)!==folder||statSync(folder).uid!==process.getuid?.())return;
    const settings=join(folder,"settings.json");
    if(realpathSync(settings)!==settings)return;
    const config=parseJsonRecordLine(readFileSync(settings,"utf8"));
    // A process wrapper cannot answer an AGY project trust question for the user.
    const cwd=realpathSync(process.cwd());
    if(!arrayField(config,"trustedWorkspaces").includes(cwd))return;
    if(launch.resume && (!/^[a-f0-9-]{36}$/u.test(launch.resume)||
       !existsSync(join(folder,"brain",launch.resume,".system_generated/logs/transcript_full.jsonl"))))return;
    // A supervisor may already have provided a separate private native home.
    // Otherwise the picker's preferences go into a disposable overlay. Only
    // native conversation data is shared back. No settings or token copies.
    const isolated=(statSync(folder).mode&0o077)===0&&readFileSync("/proc/self/mountinfo","utf8").split("\n").some(line=>{
      const fields=line.split(" ");
      return fields[4]===folder&&fields[3]!==folder&&fields[3]!=="/";
    });
    const namespace:string[]=[];
    if(!isolated){
      if(!existsSync("/usr/bin/bwrap"))return;
      namespace.push("/usr/bin/bwrap","--bind","/","/","--die-with-parent","--overlay-src",folder,"--tmp-overlay",folder);
      for(const name of ["brain","conversations","annotations","presence"]){
        const dir=join(folder,name);
        if(existsSync(dir)&&realpathSync(dir)===dir)namespace.push("--bind",dir,dir);
        else if(name==="brain"||name==="conversations")return;
      }
    }
    return {folder,library,namespace,...(mode&&{mode})};
  }catch{return;}
}
export {desktopOwner,type DesktopOwner};

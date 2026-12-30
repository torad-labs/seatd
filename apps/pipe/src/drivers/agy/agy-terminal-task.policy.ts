import type {JsonRecord} from "../../acp/acp-json.types.ts";
import {stringField} from "../../acp/acp-json.policy.ts";

/** Match only the native envelope. Never look for exit codes in command output. */
function terminalTask(row:JsonRecord,owner:string){
  const body=stringField(row,"content")??"";
  if(row.type==="GENERIC" && row.status==="RUNNING"){
    const found=/^Created At: [^\n]+\nTool is running as a background task with task id: ([a-f0-9-]+\/task-\d+)\n/u.exec(body);
    if(found && found[1]===owner+"/task-"+row.step_index && typeof row.step_index==="number")return {index:row.step_index,task:found[1],state:"RUNNING"} as const;
  }
  if(row.type!=="SYSTEM_MESSAGE"||row.status!=="DONE")return;
  const end=/<SYSTEM_MESSAGE>\n\[Message\] timestamp=\S+ sender=([a-f0-9-]+\/task-(\d+)) priority=\S+ content=Task id "\1" finished with result:\n(?:A pre-tool hook changed the arguments of this tool call before it ran\. Changed: CommandLine\.\n\n)?Duration: [^\n]+\nCommand exited with code (\d+)\./u.exec(body);
  if(!end?.[1]?.startsWith(owner+"/task-"))return;
  return {index:Number(end[2]),task:end[1],state:end[3]==="0"?"DONE":"ERROR"} as const;
}
export {terminalTask};

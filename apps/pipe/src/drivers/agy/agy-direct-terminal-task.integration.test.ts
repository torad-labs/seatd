import {test,expect} from "bun:test";
import {terminalTask} from "./agy-terminal-task.policy.ts";
import {DirectTasks} from "./agy-direct-tasks.service.ts";
import type {Observation} from "../../stream/operation.types.ts";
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

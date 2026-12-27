import { buildProgram } from "@seatd/program/compiler";
import { exerciseExtension } from "./_curriculum-attachment.ts";
import { PEER } from "./_curriculum-peer.ts";

// Build the same author input that a CLI user supplies. No executor imports in this module's output.
async function campaign(
  home: string,
  { socket, shouldReverse }: { socket: string; shouldReverse: boolean },
): ReturnType<typeof buildProgram> {
  let order = "rules";
  if (shouldReverse) {
    order = "rules.reverse()";
  }
  const source = `${home}/course.ts`;
  const launch = (role: string): string =>
    JSON.stringify({
      cmd: [process.execPath, PEER, socket, role],
      cwd: home,
      workspace: "isolated",
      io: "jsonl",
    });
  await Bun.write(
    source,
    `
import { attach, cap, on, port, program, reduce, spec, stop } from "@seatd/program";

const Completed = port<{next:number,ref:string,label:number}>("episode.finished",{next:"number",ref:"string",label:"number"});
const Ready = port<{checkpoint:string}>("student.ready",{checkpoint:"string"});
const Proposed = port<{unit:string}>("gym.proposed",{unit:"string"});
const Written = port<{artifactId:string}>("proposal.written",{artifactId:"string"});
const Exercise = port("exercise", Written.schema);
const Attached = port<{child:string,result:string}>("gym.attached",{child:"string",result:"string"});
const Practiced = port<{ref:string}>("practice.completed",{ref:"string"});
const Published = port<{candidate:string}>("checkpoint.published",{candidate:"string"});
const Continue = port<{checkpoint:string}>("exam.continue",{checkpoint:"string"});
const Passed = port<{checkpoint:string}>("exam.passed",{checkpoint:"string"});
const Missing = port("exam.incomplete",{reason:"string"});
const Refused = port("gym.refused",{reason:"string"});
const Invalid = port("episode.invalid",{reason:"string"});

const world = cap.program("world",{...${launch("world")},actions:{
  play:{input:{slot:"number"},outcomes:{"episode.finished":Completed.schema,"episode.invalid":Invalid.schema}},
  practice:{input:Attached.schema,outcomes:{"practice.completed":Practiced.schema}},
}});
const trainer = cap.program("trainer",{...${launch("trainer")},actions:{
  seed:{input:{ref:"string"},outcomes:{"student.ready":Ready.schema}},
  learn:{input:Practiced.schema,outcomes:{"checkpoint.published":Published.schema}},
}});
const student = cap.program("student",{...${launch("student")},actions:{
  writeGym:{input:Ready.schema,outcomes:{"gym.proposed":Proposed.schema}},
}});
const builder = cap.program("builder",{...${launch("builder")},actions:{
  write:{input:Proposed.schema,outcomes:{"proposal.written":Written.schema,"gym.refused":Refused.schema}},
}});
const examiner = cap.program("examiner",{...${launch("examiner")},actions:{
  examine:{input:Published.schema,outcomes:{"exam.passed":Passed.schema,"exam.continue":Continue.schema,"exam.incomplete":Missing.schema}},
}});

const seal = spec("assessment",{
  observes:[Published,Passed,Continue,Missing],state:{},initial:"idle",isSealed:true,successStates:["certified"],
  states:{
    idle:{kind:"cold",on:{"checkpoint.published":"open"}},
    open:{kind:"hot",on:{"exam.passed":"certified","exam.continue":"idle","exam.incomplete":"invalid"}},
    certified:{kind:"cold"},invalid:{kind:"cold"},
  },
});
const rules = [
  on({when:"program.started",requests:[world.actions.play]},()=>world.actions.play({slot:0})),
  on({when:Completed,requests:[world.actions.play,trainer.actions.seed]},row=>
    row.next < 3 ? world.actions.play({slot:row.next}) : trainer.actions.seed({ref:row.ref})),
  on({when:Invalid,stops:["failure"]},reason=>stop("failure",reason)),
  on({when:Ready,requests:[student.actions.writeGym]},current=>student.actions.writeGym(current)),
  on({when:Proposed,requests:[builder.actions.write]},proposal=>builder.actions.write(proposal)),
  on({when:Written,attaches:[Exercise]},data=>attach(Exercise,{artifactId:data.artifactId})),
  on({when:Refused,stops:["failure"]},reason=>stop("failure",reason)),
  on({when:Attached,requests:[world.actions.practice]},child=>world.actions.practice(child)),
  on({when:Practiced,requests:[trainer.actions.learn]},evidence=>trainer.actions.learn(evidence)),
  on({when:Published,requests:[examiner.actions.examine]},update=>examiner.actions.examine(update)),
  reduce(Continue,state=>({remaining:state.remaining-1})),
  on({when:Continue,reads:["remaining"],requests:[student.actions.writeGym],stops:["exhausted"]},(candidate,ctx)=>
    ctx.state.remaining > 0 ? student.actions.writeGym(candidate) : stop("exhausted",candidate)),
  on({when:Passed,stops:["graduated"]},candidate=>stop("graduated",candidate)),
  on({when:Missing,stops:["failure"]},reason=>stop("failure",reason)),
];
export default program({
  name:"course",timeoutMs:120000,caps:[world,trainer,student,builder,examiner],specs:[seal],
  extension:${JSON.stringify(exerciseExtension(home, socket))},
  effects:{exercise:{input:Exercise.schema,outcomes:{"gym.attached":Attached.schema,"gym.refused":Refused.schema}}},
  initial:{remaining:3},rules:${order},
});
`,
  );
  return buildProgram(source);
}

export { campaign };

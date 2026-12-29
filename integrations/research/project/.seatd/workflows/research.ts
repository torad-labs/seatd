import { on, port, program, reduce, programAction, stop } from "@seatd/program";


const turn = port<{ done: boolean; channel: string; next_step: string; evidence: string }>("turn.done", {
  done: "boolean",
  channel: "string",
  next_step: "string",
  evidence: "string",
});
const finalReceipt = port<{ ok: boolean }>("final-receipt.done", { ok: "boolean" });

// The caller supplies the action contracts and answers these requests.
const protocol = {protocol:"string"} as const;
const snapshot=programAction("snapshot",protocol);
const framing=programAction("framing",protocol);
const confirm=programAction("confirm",protocol);
const pause=programAction("pause",protocol);
const runTurn=programAction("turn",{brief:"string"});
const verify=programAction("final-receipt",{channel:"string"});
const initial={
    protocol: "",
    brief: "",
    channel: "",
    outcome: "",
    approved: false,
    valid: false,
    done: false,
    ok: false,
  };
export default program({
  name:"research",initial,
  reducers: [
    reduce("program.started", (_, event) => ({ protocol: event.subject })),
    reduce("snapshot.done", (_, event) => ({ outcome: event.outcome, brief: event.brief })),
    reduce("framing.done", (_, event) => ({ approved: event.approved })),
    reduce("confirm.done", (_, event) => ({ valid: event.valid })),
    reduce(turn, (_, event) => ({ done: event.done, channel: event.channel })),
    reduce(finalReceipt, (_, event) => ({ ok: event.ok })),
  ],
  rules:[
    on<unknown,typeof initial>({id:"inspect",when:"program.started",reads:["protocol"],requests:[snapshot]},(_,ctx)=>snapshot({protocol:ctx.state.protocol})),
    on<{outcome:string},typeof initial>({id:"route-snapshot",when:"snapshot.done",reads:["protocol","brief"],requests:[framing,runTurn,pause],stops:["failure"]},
      (event,ctx)=>{
        if(event.outcome==="refused")return stop("failure");
        if(event.outcome==="framing")return framing({protocol:ctx.state.protocol});
        if(event.outcome==="wake")return runTurn({brief:ctx.state.brief});
        return pause({protocol:ctx.state.protocol});
      }),
    on<unknown,typeof initial>({id:"after-framing",when:"framing.done",reads:["approved","protocol"],requests:[confirm],stops:["failure"]},
      (_,ctx)=>ctx.state.approved?confirm({protocol:ctx.state.protocol}):stop("failure")),
    on<unknown,typeof initial>({id:"after-confirm",when:"confirm.done",reads:["valid","protocol"],requests:[snapshot],stops:["failure"]},
      (_,ctx)=>ctx.state.valid?snapshot({protocol:ctx.state.protocol}):stop("failure")),
    on<{resume:boolean},typeof initial>({id:"after-pause",when:"pause.done",reads:["protocol"],requests:[snapshot],stops:["failure"]},
      (event,ctx)=>event.resume?snapshot({protocol:ctx.state.protocol}):stop("failure")),
    on<{done:boolean;channel:string;next_step:string;evidence:string},typeof initial>({id:"after-turn",when:turn,reads:["channel","protocol"],requests:[verify,snapshot]},
      (event,ctx)=>event.done?verify({channel:ctx.state.channel}):snapshot({protocol:ctx.state.protocol})),
    on({ when: finalReceipt, stops: ["success", "failure"] }, event =>
      event.ok ? stop("success") : stop("failure"),
    ),
  ],
});

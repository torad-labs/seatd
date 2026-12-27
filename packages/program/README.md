# `@seatd/program` — Layer-1 universal reactive program kernel

`@seatd/program` is Seatd's domain-agnostic declarative control language (Layer 1): you declare typed ports (`port`), capabilities (`cap.program`, `cap.endpoint`, `cap.service`, `cap.stream`, `callerAction`, `programAction`), clusters (`cluster`), keyed scopes (`scope.keyed`), state reducers (`reduce`), reaction rules (`on`) and runtime safety/liveness monitors (`monitor` / `spec`), and lower them once at build time into pure `ProgramPlan` JSON data.

Because Layer 1 hardcodes zero domain nouns (`workflows.sqlite` has no hardcoded tables for tokens, rewards, episodes or repositories), `@seatd/program` can represent **any** reactive multi-stage program — CLI toolchains, resident GPU training/inference services, agent fleets, human approval gates, OS-confined verifiers, and higher-level Layer-2 libraries (`@seatd/gym`, `@seatd/signals`, or your own domain DSLs). See [`docs/development.md`](../../docs/development.md) and [`docs/program-sdk.md`](../../docs/program-sdk.md) for end-to-end recipes and extension patterns.

Build a trusted TypeScript declaration once with `buildProgram(path)` from
`@seatd/program/compiler`. Execution and replay consume only `ProgramPlan` data.
The compiler parses handler arrows before bundling; top-level declarations and
imported declaration modules run at **build time**, so never build untrusted code
in an owner environment. For a submitted child, verify its data with
`verifyLink(parent, port, plan)` instead.

```ts
import { cap, on, port, program, reduce, stop } from "@seatd/program";

const Found = port<{ stdout: string }>("Found", { stdout: "string" });
const Missing = port("Missing", {});
const Search = cap.program("search", {
  cmd: ["grep", "blue"],
  actions: {
    inspect: {
      input: { subject: "string" },
      outcomes: { Found: Found.schema, Missing: Missing.schema },
    },
  },
});

export default program({
  name: "lookup",
  caps: [Search],
  initial: { remaining: 2 },
  rules: [
    on({ when: "program.started", requests: [Search.actions.inspect] },
      data => Search.actions.inspect({ subject: data.subject })),
    reduce(Found, state => ({ remaining: state.remaining - 1 })),
    on({ when: Found, stops: ["success"] }, row => stop("success", row.stdout)),
    on({ when: Missing, stops: ["failure"] }, () => stop("failure")),
  ],
});
```

`stops` lists the labels a handler can return. Custom labels fail unless the handler
explicitly includes them in `successStops`, for example
`stops: ["declined", "published"], successStops: ["published"]`. Order does not matter.
A success label cannot replace a required receipt or a sealed grade. In a batch,
a completed exercise with a zero reward counts as a loss, not a success.

The first two process outcomes designate success and failure unless the action
names them with `success` and `failure`. The default is stdio, with JSON input.
Use `io: "jsonl"` for a persistent peer, `"pty"` for a terminal, or `"agent"`
for a conversational peer. The working directory defaults to the source
directory. A custom adapter may supply its own catalog.

A handler reads only event data, locals and the keys declared in `reads` via
`ctx.state`. Declare every possible request, emission, choice, wake, attachment
and stop in the signature. Use object patches in reducers and guard expressions
in transitions. Monitor data is private. A caller can pin closed expression
arrows as build options, for example `{ helpers: { next: "n => n + 1" } }`.
The compiler inlines their expression data. There is no runtime helper lookup.

`cluster(name, { seats, clients, streams, wires, budget, rules })` is a program.
Choose `budget: { maxActions, maxWallMs }`. Nest it with `clusters: [unit]`;
declare dependencies on the owned bindings. Shared providers are declared with
`cap.service` and borrowed with `.client(name, { use: ["inspect"], namespace, snapshot })`.
They are not owned processes. A stream is an observation capability, not an
action grant.

Standalone compilation derives the objective from declarations. Pass a separate
objective to `buildProgram(path, objective)` or `verifyProgramPlan(plan, objective)`
when the caller sets the contract. Never derive the authority for submitted data
from that same data. Autonomous programs cannot park indefinitely for a human;
declare attended mode for manual choices. A held capacity-one resource is
declared as `resources: [{ id: "checkout", capacity: 1, held: true }]`. A child
declares the same resource without `held` if it needs to acquire it. A closed
join reports the resource path. Release it before attachment or give the child
an independent workspace.

## Collections, helpers and return ports

Use `array.every(x => ...)`, `array.some(x => ...)`, `array.includes(value)`,
`array.length` and `[...array, item]` in reducers, guards and monitor transitions.
Predicates can nest and refer to outer items. Arrays have at most 256 entries;
one evaluation has a shared 65,536-operation budget, including nested predicates.
A local const arrow or named function can take data, bind constants and return a
pure expression. Named imports from local TypeScript files work the same way.
Helpers cannot capture module state, recurse or invoke host APIs. Pass any
needed state as an argument at the declared read site. The CLI lowers code from
`--modules` as well as the entry file. Errors retain their source location;
the plan and replay contain data, not source files or callbacks.

For a delayed result, declare the action’s string return field and acknowledgement
outcome separately from the eventual wake. The first outcome is the acknowledgement
unless the binding explicitly names its success outcome. Give every rejection a
normal controller. For example, with an action accepting `{subject, reply}`:

```ts
on({
  when: "program.started", requests: [Queue.actions.submit],
  wakes: [Finished], stops: ["failure"],
}, (job, ctx) => {
  const reply = ctx.awakeable(Finished, {
    deadline: "2m", onExpire: stop("failure"),
  });
  return Queue.actions.submit({ subject: job.subject, reply });
})
```

The submission commits one return token with its request. Only its matching
acknowledgement opens the port. Rejection cancels it. A wake must match the
run, current scope epoch and declared payload before the deadline. A timeout
routes to the specified exit and cannot be followed by another resolution.
An inline `reply: ctx.awakeable(...)` is equivalent. Use `deadlineMs` or an
integer duration with `ms`, `s`, `m` or `h`. A named timeout route must be
declared as a no-input request or an emitted event.

A mid-run `attach(Port, proposal)` uses the extension grant of the same name.
Declare its input and two result shapes (success and refusal) under
`effects[Port.name]` and list the port in `attaches`. Do not put that port in
`requires`: those inputs are joined before the first controller runs.

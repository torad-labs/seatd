# Program authoring

Build a trusted TypeScript declaration once with `buildProgram(path)` from
`@seatd/program/compiler`. Execution and replay consume only ProgramPlan v2 data.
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
objective to `buildProgram(path, objective)` or `verifyReactions(plan, objective)`
when the caller sets the contract. Never derive the authority for submitted data
from that same data. Autonomous programs cannot park indefinitely for a human;
declare attended mode for manual choices. A held capacity-one resource is
declared as `resources: [{ id: "checkout", capacity: 1, held: true }]`. A child
declares the same resource without `held` if it needs to acquire it. A closed
join reports the resource path. Release it before attachment or give the child
an independent workspace.

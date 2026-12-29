# Security policy

seatd is a PTY session daemon: an authorized caller asks it to run a program
in a pseudo-terminal, and clients then type into, read, watch and attach to
that program over a Unix socket. That purpose shapes its threat model, which
this document states plainly so that operators and reporters can tell a
vulnerability from intended behavior.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories: open
the repository's **Security** tab and choose **Report a vulnerability**, or
go to <https://github.com/torad-labs/seatd/security/advisories/new>.

Do not open a public issue, pull request or discussion for a vulnerability,
and do not disclose it publicly until a fix is available and we have agreed
on a disclosure date with you.

Please include, as far as you can:

- The version or commit you tested, your operating system (Linux or macOS)
  and your Bun version (`bun --version`).
- A description of the issue and the security boundary it crosses (see the
  threat model below).
- Steps to reproduce, ideally a minimal proof of concept against a daemon
  you run yourself.
- The impact as you see it: who gains what over whom.

### What to expect

- We aim to acknowledge a report within 3 business days.
- We aim to give an initial assessment, whether we accept it as a
  vulnerability and its severity, within 7 business days.
- Fix timelines depend on severity and complexity. We will keep you informed
  in the private advisory, credit you in the published advisory unless you
  ask us not to, and coordinate the disclosure date with you.
- If a report turns out to describe intended behavior under the threat model
  below, we will say so with the reasoning, and a hardening suggestion is
  still welcome as a regular issue.

## Supported versions

seatd is pre-1.0 (current version 0.5.1). Security fixes land on
the latest `main` only. There are no maintained release branches and no
guaranteed backports until 1.0. If you run seatd, run a current build of
`main` or the newest release built from it.

## Threat model

This section states the guarantees seatd makes. How they are implemented,
including root discovery, program lookup and frame handling, is documented in
[`docs/architecture.md`](docs/architecture.md) and
[`docs/deployment.md`](docs/deployment.md).

### The socket is the boundary

seatd listens on a Unix socket, `seatd.sock`, in its root folder. The root
folder is created mode 0700 and the token files in it mode 0600, and it is
the root's permissions that decide who can reach the socket: a user who
cannot traverse the root cannot reach anything inside it. The socket file's
own mode is not the gate. Do not loosen the root's mode and do not move the
live socket out of the root; either one gives the socket to other users.

Filesystem permissions therefore decide who can reach seatd. A connection
must then present a valid token before it may call any verb, and promptly:
unauthenticated connections are capped and time-limited.

Whoever can reach the socket and present a host, role or seat token may
launch arbitrary programs as the user the daemon runs as. **That is by
design**, exactly as anyone who can reach a tmux server's socket can run
commands in it. seatd is a single-user daemon: run one daemon per user, do
not loosen the root's permissions, do not share token files, and do not
forward the socket to machines or users you would not give a shell as that
user. There is no mode in which an untrusted party may safely be given
socket access.

### Principals: host, role, seat and attach tokens

A token resolves to one of four principals, and authorization is decided
per verb and per target seat:

- The **host** (the token in `host.token`) may call every core verb on any
  seat. Each configured **role** may call every core verb on any seat but
  the host-only verbs (`spawnIsolated`, `isolationStatus`,
  `isolationReconcile`).
- A **seat token** names the seat whose process holds it. A seat token also
  may call every core verb but the host-only ones on any seat, so that one agent
  session can drive another, the way tmux allows. A program running in a
  seat is therefore fully trusted with the daemon, as it already runs
  arbitrary code as the same user. Under a program root a seat acts as the
  host on every run, and a run names the seats that started or changed it.
  A seat a program itself started keeps to the runs it starts; that is a
  convention, not confinement. Sent to another root, a live seat's command
  uses that root's `host.token`, which it could read anyway.
- An **attach token** is the one narrow credential. It is minted for one
  seat, is single-use, and may call only the interactive attach verbs
  (`attach`, `readScreen`, `write`, `resize`, `watch`, `watchResize`,
  `activityHistory`, `result`), and only on its own seat. It cannot spawn, submit,
  stop or inspect other seats, and it cannot mint further attach tokens.
  Mint an attach token when something needs to look at one seat and nothing
  more.

[Fleet management](docs/cli-reference.md#fleet) is local to the daemon. Host and configured role principals
can supervise work. A seat principal can update its own live assignment but cannot verify it or read the
fleet ledger through this extension. It can read that one active assignment back through `fleetCurrent`
(`seatd fleet current`), a read-only verb open to a seat's own token alone, never to the host, a role or an attach
token, and never falling back to the host credential. The reply is a fixed set of eleven fields, and a claim of an
earlier run of a reused seat name is not shown. Meter reports must match the registered pipe credential and current
process. Browser grants and attach tokens confer no fleet access. This is attribution within the same trusted
user, not isolation from code running as that user. Use short, non-sensitive references: task labels and
outcomes persist locally, including archived attempts. Do not put prompts or credentials in them.
Dispatch stores the brief and receipt in the normal durable outbox. Neither is copied to the fleet ledger.
The fleet history records observed prompt counts, seat identity and time, not questions, answers or tool
arguments. Up to 64 changes during managed turns persist with the ledger. Desktop IDs are live routing
information, not part of that history. Check evidence identifies a commit and output digest supplied
by a trusted manager, not a cryptographic proof against a malicious manager.
Repository inspection does not execute a check unless you explicitly select one. That executable has
your local privileges: review its code and the checkout before running it. No worker selects a check
through a report, and no permission prompt is approved by fleet supervision.

[Attempt leases](docs/agent-integration.md#attempt-leases) require the local host, not a seat,
role, attach token, browser control grant or SSH forwarding. They change no existing grants.
The owner-only sidecar holds necessary authority during quarantine; trusted reset removes binding
IDs and keeps only the environment and fence. No permanent evidence history or observation grant
survives restart. Withdrawal purges buffered evidence. The environment must independently fence
every external write and verify cleanup before reset; seatd does not control browser writes.

The optional [task signal extension](docs/cli-reference.md#task-signals) accepts only the
host principal. Seat, role and attach tokens are not the owner's consent, even on
their own seat. Neither the browser gateway nor CLI SSH forwarding carries these
requests. This is a credential boundary, not a sandbox against processes running
as the owner: anyone who can read `host.token` can act as the host.

Host and role tokens are newly issued at each daemon start, and the previous
run's tokens no longer resolve. A seat recovered across a restart keeps the
seat token its process already holds.

### Managed pipes and programs

[Managed launches](docs/managed-pipes.md) use the authenticated daemon connection, not
a seat name or knowledge of a journal path. The host or role that controls a launch
holds its action authority. A reader is not a sender. Keep the entire pipe state
directory private, including the owner token, action ledger and any backup. The
[default pipe stream journal](docs/pipe-stream.md) can contain full command output, input
and answers even without `--record`. Inspect and redact any recording before sharing it.

The [program host](docs/architecture.md#program-runtime) runs inside the daemon. Its control surface uses the same
private socket as seats. Permission to attach to a terminal does not grant authority over a program.
A host may admit, inspect, answer, awake, drive keyed scopes, or cancel a run.
Configured roles may answer policy choices (`menu`/`select`) and read authorized tap deltas
(`deltas`/`ack`) subject to their granted role. Attach grants are not accepted here.
Do not distribute the program database: it contains source artifacts, recorded facts and responses.

A workflow observation reads only the journal bound to the specified source and private
directory. It grants no control or participant identity. Selected facts can contain private
output, including replies and tool arguments. Treat them as sensitive when passing them
to a workflow step or a human gate. A fact selector is not a sandbox or a redaction policy.

Building a program evaluates trusted project code. Checking a portable plan validates
data, not the safety of its code. Replay runs pinned decisions, and live runs also
execute activities, under the coordinator's user. Pinning, launch profiles and
deadlines are not a code sandbox. Only run plans and executable adapters you trust.

The stock pipe launcher negotiates authenticated control with a supporting daemon. Its key is separate from the
seat token. Keep the database and its companions private: they contain the launch bindings needed after restart.
A transferred connection and a seat token are insufficient for control of a protected pipe. Legacy connections
do not provide that guarantee for legacy launches.

A protected holder requires a live controller and a fresh response to its challenge before superseding another
controller. The terminal holder and daemon upgrade separately. A legacy holder continues to serve existing
terminals but does not provide authenticated handover. An isolated launch needs a protected holder when the
daemon uses a holder. Never restart a holder to upgrade live sessions.

The turn inbox keeps the original socket peer separately from the supplied sender label. This identifies the
connector, not necessarily the author of every line on a shared socket. Neither the label nor observation is a
credential. Known pipe descendants cannot use a host token to turn into the owner for host-only operations.

### Seat identity is daemon-controlled

The daemon alone sets a seat's identity in its environment (`SEATD_SEAT` and
`SEATD_SEAT_TOKEN`). A caller's environment can never override seat
identity, so a seat cannot be made to believe it is another seat, or handed
a token of the caller's choosing, by passing crafted variables at launch.

PTY launches and the stock pipe launcher strip inherited environment
variables matching `SEATD_*`, `TORAD_FLEET_*`, `TORAD_SEATD_*`,
`TORAD_SEAT_MEMORY_*`, and `TORAD_ATTACH_TOKEN` (and `TORAD_ATTACH_*` in the
pipe launcher).

### Caller environment and the denylist

On top of the always-stripped set, the environment a caller supplies with a
PTY spawn passes through a configurable denylist, `SEATD_ENV_DENYLIST`. By
default it strips `LD_*`, `DYLD_*` and `BASH_FUNC_*`, so dynamic-loader
variables and exported shell functions from the caller cannot ride into a
seat and change how its program starts. Operators can replace the list, for
example to keep named secrets out of every PTY seat. The denylist does not
apply to a PTY seat's `PATH`: the daemon deliberately uses `SEATD_SEAT_PATH`
if set, otherwise the caller's `PATH`, the daemon's `PATH`, or a built-in
default, in that order.

Ordinary caller variables that aren't filtered are passed through, because
a seat's program generally needs its caller's environment. If your shell
exports a secret, a PTY seat you launch from that shell can read it unless
the launch names its environment explicitly (see `--env`) or the name is on
the denylist. Secrets passed as command-line arguments can also be visible
to other processes of the same user through `ps`; that is a property of
argv, not of seatd.

Pipe seats are different. A pipe seat's program is started by the
`seatd-pipe` launcher as its own child, and the daemon takes no environment
from the caller for the launch: the stock launcher sends none, and an
environment supplied by a custom caller is ignored. The denylist therefore
does not govern a pipe program's inherited environment; the stock launcher
applies the prefix and identity exclusions above.

The optional [Pipe Events](docs/pipe-events.md) endpoint is a raw copy of process I/O, not the
daemon's content-free event subscription. It is off unless the launcher is given `--events`.
Only enable it for a program whose data you may share with local processes of the same user.
That includes prompts, credentials and tool results the process reads or writes. Base64 is
not redaction. There is no authorization to store, forward or train on those bytes simply
because you can subscribe. Use a trusted private parent and never expose the socket over a network.

### Execution policy

By default (`SEATD_EXEC_POLICY=any`) an authorized caller may run any
program: one on `PATH`, an absolute path, or a path relative to the
requested working directory. No profile is required.

An operator who wants stricter behavior can set
`SEATD_EXEC_POLICY=profiles`, which restricts which programs may be selected
for launch to allowlisted programs, trusted shells and the local harness,
resolves `PATH` from trusted directories only (unless `SEATD_SEAT_PATH`
overrides it), extends the default environment denylist with interpreter
preload variables (`NODE_OPTIONS`, `BUN_OPTIONS`, `PYTHONPATH`,
`PYTHONSTARTUP`, `RUBYOPT`, `PERL5OPT`), and ignores `$HOME` harness maps.
This is defense in depth for shared setups, not a requirement for safe
single-user operation: the socket and token boundaries above are unchanged
either way.

### Arguments are argv, never shell source

Programs are launched from an argv array. seatd never builds or evaluates a
command string, so shell metacharacters, newlines and quoting in an argument
reach the program as literal text. If a caller chooses to launch a shell,
what that shell then does with its input is the caller's decision, as with
any shell.

### Paste-end-marker refusal

seatd submits text into a seat as a bracketed paste, and refuses any text
that embeds the bracketed-paste END marker (`ESC [201~`). Without the
refusal, a crafted message could end the paste early and have the remainder
treated as freshly typed input, for example shell commands after an injected
newline, by a program that honors bracketed paste. Whether a receiving
program honors bracketed paste is that program's business; the refusal is
seatd's guarantee. A bypass of it is a vulnerability (see below).

### Frame and resource limits

Wire frames have a maximum size (256 KiB body) and each connection's inbound
queue is bounded. Oversize frames are refused, a connection that floods the
daemon is ended, and an observer that falls behind loses output rather than
stalling the daemon or other observers.

### Profiles are data

What seatd knows about a program lives in JSON profile data. Profile data
never names code; it carries values and regex patterns. The one setting
that names native code, `SEATD_SCREEN_ENGINE_LIBRARY`, is part of the
daemon's own environment, which is operator authority.
Whoever can write profile data inside the 0700 root is the operator, and a
profile's influence over how a named program is launched is operator
authority, not a privilege boundary.

### The optional browser gateway

`seatd-web` is a separate, optional program that bridges a browser to the
same socket. It binds loopback (`127.0.0.1`) by default, and browser access
is granted through short-lived, single-use invitation links that the
operator mints. Treat anyone who can use the gateway with control access
as having the seat access described above: serve it only over a private,
authenticated HTTPS route if you expose it beyond loopback, never as a
public unauthenticated endpoint.

### What seatd does not protect against

- Other processes running as the same user. Anything running as your user
  can already read your files and run your programs; seatd adds no boundary
  inside one user's account, and a seat's program is such a process.
- A malicious or compromised program that an authorized caller chooses to
  run in a seat. It runs with that user's full privileges, as it would in
  tmux or a plain terminal.
- The operator's own configuration choices: loosening the root's mode,
  widening `SEATD_SEAT_PATH` to a world-writable folder, emptying
  `SEATD_ENV_DENYLIST` (which re-admits loader variables without changing
  seat identity or the `SEATD_` and `TORAD_FLEET_` prefix exclusions), or
  binding the web gateway beyond loopback without authentication.
- Resource use by authorized callers within the caps the operator set.

## Scope

### In scope

Reports we treat as vulnerabilities include:

- Calling a verb, or reaching a seat, with no token, an expired token, or a
  token of a lower principal: in particular, any way for an attach token to
  act on another seat, call a verb outside its set, or mint further tokens.
- Escaping the daemon user's privileges: acting as another user, or reading
  or writing files the daemon user cannot.
- Overriding a PTY seat's daemon-controlled identity or passing through a
  variable the prefix exclusions or configured `SEATD_ENV_DENYLIST` would
  strip, including through crafted variable names. The deliberately
  selected `PATH` is not subject to the denylist.
- Getting text containing the bracketed-paste END marker typed into a seat,
  or otherwise breaking out of a bracketed paste so submitted text executes
  as input.
- Crashing the daemon, the terminal holder or another seat, or exhausting
  daemon memory, through protocol input that stays within what a connected
  client may send: frame-parser and limit bypasses, unbounded queues,
  malformed frames.
- Memory safety or panics in the Rust screen library (`libseatd_screen`)
  reachable from terminal output or client input.
- Token or other secret material appearing in logs, error messages, or
  verb replies, except for tokens intentionally returned by verbs that
  issue them (such as `spawn` and attach-token minting); or secret material
  readable outside the 0700 root.
- Profile data causing code execution inside the daemon, rather than merely
  configuring the launch of an operator-named program.

### Out of scope

- "A host, role or seat token can run arbitrary programs." That is the
  product working as designed; protect the tokens and the root folder.
- Attacks that require already running code as the same user, physical
  access, or a compromised operator account.
- A seat's program reading the user's files, network or environment as that
  user. Use the denylist, explicit `--env` launches, and ordinary OS user
  separation when a seat's program must see less.
- Denial of service by an authorized caller within configured seat and
  resource caps.
- Vulnerabilities in programs seatd runs (shells, agent harnesses) or in
  tmux; report those to their own projects. A seatd bug that makes such a
  program receive input it was never sent is in scope.
- Findings that only apply to unsupported versions (anything but the latest
  `main` while seatd is pre-1.0), or to configurations this document lists
  as unsafe operator choices.
- Automated scanner output with no demonstrated effect on seatd.

## Disposable seats and trust

Only a local host principal may launch, query the resource ledger or request reconciliation. A seat, role
or attach token is not that principal. Do not give an untrusted process the host token or access to its
directory. Isolated seats get no seat credential. Other seats can still drive them as terminals; ordinary
seat inspection shows logical arguments and a small resource summary. Keep secrets out of argv, labels,
screen output and logs. A diagnostic output log is a separate host file, not reclaimed with the seat.

**Ephemeral is for trusted commands, not an OS sandbox.** The process has the daemon user's filesystem,
network and socket access. Even with a private HOME it can read other files, including credentials the user
can read. The clean environment is not a permissions boundary. Session containment follows an inherited
placement marker and a child can escape it; prefer systemd scopes. Do not put mounts under disposable roots.

OpenShell delegates enforcement to the configured gateway, image, driver and policy. Use a dedicated,
operator-controlled gateway/workspace and reserve the entire `seatd-` namespace. OpenShell v0.1.12 deletes
by **name**, not immutable ID: a concurrent writer replacing an object between inspection and deletion
cannot be fenced by seatd. Do not share that namespace with another writer. Protect the executable, config,
policy, their parent directories and the gateway credentials from modification. Never retarget a pinned
gateway name or reuse its account while resources remain. A successful wrapper launch is not evidence of
admission. Treat uncertain cleanup as outstanding work and investigate before reconciling.

## Hardening checklist for operators

- Keep the root folder at mode 0700 and the token files in it at 0600. Do
  not loosen the root, move the live socket out of it, or copy a token
  somewhere readable by other users.
- On systemd, consider `UMask=0077` for the daemon service so newly created
  files are private by default.
- Configure the daemon with `SEATD_` settings rather than the legacy
  `TORAD_SEATD_*` or `TORAD_SEAT_MEMORY_*` names (seatd strips those legacy
  prefixes alongside `SEATD_*`, `TORAD_FLEET_*` and `TORAD_ATTACH_TOKEN` from
  both PTY and pipe seat environments by default).
- Run one daemon per OS user. Give each person or service that needs seatd
  its own user account and daemon.
- Prefer minted attach tokens over host or seat tokens when handing a
  single seat to a tool or a person.
- Set `SEATD_EXEC_POLICY=profiles` to restrict launches to allowlisted
  programs, trusted shells and the local harness, and extend
  `SEATD_ENV_DENYLIST` with the names of secrets your environment exports,
  to keep them out of caller-supplied PTY environments.
- Keep `seatd-web` on loopback, or behind an authenticated private HTTPS
  route, and revoke browser access when it is not needed.
- Update from `main` regularly while seatd is pre-1.0; security fixes are
  not backported.

### Scoped managed endpoints and realm access

A managed launch with `scoped: true` requires negotiated admission and is bound to the
launcher's process lifetime. The launcher waits for durable registration before starting
work. By default this mode delegates no socket authority to the program. Known scoped
connectors cannot become host by presenting another token. Workflow and web control require daemon
verification of the live connector. Upgrade the daemon before these services. Keep adapter
executables trusted: same-account process attribution is not an OS sandbox. The ordinary
terminal and unscoped launch contracts are unchanged.

Realm access checks evaluate the caller's `TargetRelation` (`"self"`, `"owned-child"`,
`"granted"`, or `"host"`) against the required binding mode. When a scoped peer lacks
authority, the daemon or program host returns a structured `RealmRefusal` naming
`heldRealm`, `requiredMode`, `target`, and an actionable `howToGrant` hint describing how
an authorized caller can grant or perform the operation.

**Current scope and limitations of scoped realms:**
- Only a verified owner can supply `realmPolicy.grants` on a `scoped: true` managed launch.
  Admission requires live peer identification. Each grant names an exact seat and binding
  mode, never a wildcard or `host`. Only `partitioned` grants take a partition and must name
  it explicitly. A managed endpoint has no implicit control of its own launcher.
- Grants belong to the admitted connector for that launch, not to whoever holds its token.
  The daemon intersects token and connector authority. A stronger token or a repeated launch
  cannot widen a grant, and a managed credential cannot carry it to another connector.
- Parent-walk lineage identifies descendants whose process ancestry still chains back to the
  recorded scoped launcher. A detached or reparented child whose parent is PID 1 is not
  currently distinguished from root by parent-walk lineage alone. When running untrusted code
  that must not reach `host.token`, `workflows.sqlite`, or `seatd.sock`, use OS confinement
  (`isolate`), not same-user process attribution.

Transfer of an attachment is limited to starting one verified child. A successor role cannot
inspect the parent or select new executable bytes. The parent host fixes the child launch and
action envelope at admission. An attachment does not widen the scoped process’s launch grants.

Program observation grants name one run, subscriber revision, reader role and exact fields.
Treat annotation addresses, operation names and keys as visible metadata. Keep secrets out
of them. Only the host, or a seat acting as it, installs or revokes grants and supplies auxiliary evidence. A policy
role receives a projected menu and an acknowledgement, not the underlying effect payload.

### OS confinement (`isolate`) and `SEATD_BROKER_FD`

When a program capability pins `confinement: { provider: "isolate", profile, hasBrokerFd?, deniedPaths? }`,
the program host runs the child inside a platform-native OS sandbox rather than relying on
same-user process attribution:

- **Linux:** bubblewrap (`bwrap`) with an empty `tmpfs` root and only the disposable workspace
  mounted writable.
- **macOS:** Seatbelt (`sandbox-exec`) denying stat, read, write and connect access to blocked
  paths.
- **Fail-closed preflight:** both backends verify enforcement before starting work. If `bwrap`
  or `sandbox-exec` is missing or cannot enforce file denial, the launch fails closed.
- **Denied paths:** caller-supplied `deniedPaths` plus standard user credential directories
  (`.claude`, `.splice`, `.ssh`, `.config`, `.gnupg`, `.aws`, `Library/Keychains`) are blocked
  and may not overlap the workspace or scratch directory.
- **Single-turn broker channel:** when `hasBrokerFd: true`, the host injects a pre-connected
  `AF_UNIX` socketpair as `SEATD_BROKER_FD` bound to a durable single-turn
  `(run, realm, launchKey, epoch)` grant. Revoking, aborting, or retiring the turn severs the
  host end of the socketpair immediately and quarantines any uncommitted claim.

### Confined transforms

A confined transform is a separate Core WebAssembly workload, not a label applied to a native
process. The trusted receiver and adapter are part of the host. Only the fixed memory import is
provided to guest code. No WASI, process, network, filesystem, environment, shared memory or host
function is linked. The guest receives only the public subject. Do not place credentials in that
subject. The trusted VM runner uses an empty environment and a bounded lifetime. The security
boundary depends on the WebAssembly implementation; use a patched Bun distribution.

Module validation, capability checks and signature linking precede delivery. A missing or
incompatible provider does not select native execution. Only the broker can commit an artifact.
Its receipt proves storage, never correctness. Treat the contents as untrusted. This does not
sandbox native terminals, authoring code, approved adapters, or other workflow activities.

Optional author modules are trusted build inputs, not a mechanism for sandboxing source.
Do not grant a projection private fields on the assumption that a mapping will hide them:
the same reader can read the underlying granted fields. Only the host, or a seat acting as it, attests auxiliary
observations. An allocation is evidence, not authorization to export data or train a model.

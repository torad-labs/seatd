import { button, element, fields } from "./console-view.js";

const descriptions = new Map([
  ["program", "This program coordinates the linked runs below."],
  ["child", "This connection lets the program follow another run."],
  ["event", "This signal can trigger rules or update the program’s state."],
  ["outcome", "This is a possible final result of the run."],
  ["service", "This service stays available to handle requests."],
  ["terminal", "The program sends commands or reads output through this terminal."],
  ["pipe-tool", "This tool receives structured requests and sends results back."],
  ["pipe-agent", "This agent receives requests and replies through a structured connection."],
  ["transform-wasm", "This step transforms data using a WebAssembly program."],
  ["daemon-stream", "This stream delivers events from the daemon."],
  ["capability", "This component handles requests from the program."],
  ["scope", "The program groups events by key here."],
  ["keyed", "The program groups events by key here."],
  ["action", "This is work the program can request."],
  ["choice", "This decision determines which path the program takes."],
]);

function decisionText({ role, policyMode }) {
  const who = role ?? "the assigned role";
  if (policyMode === "human") {
    return `Waiting for a person in the role of ${who} to choose.`;
  }
  if (policyMode === "model") {
    return `Waiting for a model to choose for ${who}.`;
  }
  return `Waiting for a choice from ${who}.`;
}

function purpose(node) {
  if (node.status === "not reached yet") {
    return "The run has not reached this step yet.";
  }
  if (node.status === "not taken") {
    return "The run followed a different branch.";
  }
  if (node.kind === "callback") {
    return "An external reply on this port lets the program continue.";
  }
  if (node.component === "service" && node.mode === "shared") {
    return "This shared service handles requests from multiple clients.";
  }
  if (node.decision) {
    return `Decision: ${node.decision}. ${decisionText(node)}`;
  }
  if (node.kind === "outcome" && node.status !== "unknown") {
    return "The run recorded this result.";
  }
  if (node.kind === "event" && node.status === "current") {
    return "This is the event at the selected point in the run.";
  }
  if (node.caller) {
    return "The caller handles this request and returns a result.";
  }
  if (node.kind === "reducer") {
    return `When ${node.when} arrives, this step updates the program’s state.`;
  }
  if (node.paths) {
    return `This rule responds to ${node.when}.`;
  }
  if (node.kind === "person") {
    return "A person chooses what happens next.";
  }
  return (
    descriptions.get(node.component) ??
    descriptions.get(node.kind) ??
    "This step is part of the program’s plan."
  );
}

function localTime(at) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
}

function transition(event) {
  const action = event.resultAction ?? event.action;
  if (action && event.phase === "committed") {
    return `Prepared a request for ${action}`;
  }
  if (event.phase === "choosing") {
    return `Requested a choice for ${event.rule ?? event.event}`;
  }
  if (event.phase === "waiting") {
    return "Began waiting for input";
  }
  if (event.disposition === "settling") {
    return "Started cleanup before closing";
  }
  if (event.phase === "closed") {
    return `Ended the run with ${event.disposition ?? "no recorded result"}`;
  }
  if (event.rule) {
    return `Applied the rule ${event.rule}`;
  }
  return `Processed ${event.event ?? "an event"}`;
}

function eventText(event) {
  const action = event.action ?? "the request";
  const result = event.outcome ?? "a result";
  switch (event.kind) {
    case "dispatch":
      return `Sent ${action}`;
    case "receipt":
      return `Received ${result} for ${action}`;
    case "lateReceipt":
      return `Received a late result for ${action}: ${result}`;
    case "awake":
      return `Received input on ${event.event}`;
    case "select":
      return `Recorded a choice. ${transition(event)}`;
    case "observe":
      return `Recorded ${event.fact ?? "an observation"}`;
    case "invalidate":
      return `Invalidated an observation: ${event.reason}`;
    case "keyed":
      return `Received ${event.event} in ${event.scope}`;
    case "claimFinalizer":
      return "Reserved a cleanup task";
    case "drainFinalizer":
      return "Processed a cleanup task";
    case "settleCleanup":
      return "Recorded the cleanup result";
    case "expire":
      return "The deadline passed";
    case "unknown":
      return "The request’s result could not be confirmed";
    default:
      return transition(event);
  }
}

function pathText(path) {
  const { action, kind, cap } = path;
  switch (kind) {
    case "subscription":
      return `Continue to ${action}`;
    case "stop":
      return `End the run with ${action}`;
    case "attach":
      return `Link a child run through ${action}`;
    case "awakeable":
      return `Wait for input on ${action}`;
    case "emit":
      return `Send the event ${action}`;
    case "request":
      if (cap) {
        return `Ask ${cap} to handle ${action}`;
      }
      return `Request ${action}`;
    default:
      return action;
  }
}

const routes = new Map([
  ["when", "Evaluate rule"],
  ["reduce", "Update state with"],
  ["choose", "Ask for a choice at"],
  ["requires", "Provide a dependency for"],
  ["stream", "Deliver"],
  ["wake", "Resume with"],
  ["attached", "Follow child run on"],
  ["keyed", "Group"],
]);

function possible(node) {
  const returns = new Set();
  const mapped = new Set();
  for (const [action, results] of Object.entries(node.outcomes ?? {})) {
    if (results.length > 0) {
      returns.add(`${action} can return ${results.join(", ")}.`);
      for (const result of results) {
        mapped.add(result);
      }
    }
  }
  return { returns, mapped };
}
function nextSteps(panel, node) {
  const { returns, mapped } = possible(node);
  const steps = new Set((node.paths ?? []).map(pathText));
  for (const { label, name } of node.outgoing) {
    if (label === "returns") {
      if (!mapped.has(name)) {
        returns.add(name);
      }
    } else if (routes.has(label)) {
      steps.add(`${routes.get(label)} ${name}`);
    } else if (!node.paths) {
      steps.add(`Continue to ${name}`);
    }
  }
  list(panel, "Possible returns", returns);
  list(panel, "What can happen next", steps);
}
function list(panel, title, entries) {
  if (entries.size > 0) {
    panel.append(element("strong", title));
    for (const item of entries) {
      panel.append(element("p", item));
    }
  }
}

function showEvent(panel, event) {
  panel.append(element("p", `${eventText(event)}.`));
  if (event.at !== undefined) {
    panel.append(element("small", `#${event.seq} · ${localTime(event.at)}`));
  }
}

function showNode(panel, node, openRun) {
  panel.append(element("h3", node.node), element("p", purpose(node)));
  if (node.status === "waiting" && node.port) {
    let text = `Waiting for input on ${node.port}`;
    if (node.deadline) {
      text += ` until ${localTime(node.deadline)}`;
    }
    panel.append(element("p", `${text}.`));
  }
  if (node.child) {
    panel.append(element("p", `Child on ${node.port}: ${node.state}.`));
    if (node.hasJournal && openRun) {
      panel.append(button("Open child run", () => openRun(node.child)));
    }
  }
  if (node.lastEvent) {
    panel.append(element("strong", "Last activity shown"));
    showEvent(panel, node.lastEvent);
  } else if (!(node.child || ["not taken", "not reached yet"].includes(node.status))) {
    panel.append(element("small", "No matching entry in the history shown."));
  }
  nextSteps(panel, node);
  recordedPaths(panel, node);
}
function recordedPaths(panel, node) {
  const sources = node.incoming.filter((edge) => edge.active).map((edge) => edge.name);
  const targets = node.outgoing.filter((edge) => edge.active).map((edge) => edge.name);
  if (sources.length > 0 || targets.length > 0) {
    panel.append(element("strong", "Paths seen in this view"));
    if (sources.length > 0) {
      panel.append(element("p", `From ${[...new Set(sources)].join(", ")}`));
    }
    if (targets.length > 0) {
      panel.append(element("p", `To ${[...new Set(targets)].join(", ")}`));
    }
  }
}

function inspection(record, openRun) {
  const panel = document.createDocumentFragment();
  if (record.node) {
    showNode(panel, record, openRun);
  } else if (record.seq) {
    panel.append(element("h3", "What happened"));
    showEvent(panel, record);
    if (record.rule) {
      panel.append(element("p", `Related rule: ${record.rule}.`));
    }
    if (record.reducer) {
      panel.append(element("p", `State update: ${record.reducer}.`));
    }
  } else {
    panel.append(element("p", "No history entry to show on this page."));
  }
  const raw = element("details", "");
  raw.append(element("summary", "Raw details"), fields(record, openRun));
  panel.append(raw);
  return panel;
}

export { decisionText, eventText, inspection, localTime };

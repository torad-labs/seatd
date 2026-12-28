import { button, byId, duration, element, status } from "./console-view.js";

const labels = {
  needsYou: "Needs you",
  running: "Running",
  failed: "Failed",
  finished: "Finished",
  queued: "Queued",
  uncertain: "Uncertain",
  invalidated: "Invalidated",
  expired: "Expired",
  exhausted: "Exhausted",
  cancelled: "Cancelled",
};

function overview({ overview: counts, runs, offset }) {
  const panel = byId("overview");
  panel.replaceChildren();
  for (const [key, label] of Object.entries(labels).filter(
    ([metric]) => counts[metric] || ["needsYou", "running", "failed", "finished"].includes(metric),
  )) {
    const metric = element("span", "");
    metric.dataset.metric = key;
    metric.append(element("b", counts[key]), " ", label);
    panel.append(metric);
  }
  let range = "0";
  if (runs.length > 0) {
    range = `${offset + 1}–${offset + runs.length}`;
  }
  panel.append(element("small", `Showing ${range} of ${counts.total} runs`));
}

function runButton(run, active, openRun) {
  const node = button("", () => openRun(run.id));
  node.dataset.run = run.id;
  node.setAttribute("aria-current", String(run.id === active));
  let label = run.name ?? "Unnamed program";
  if (run.slot) {
    label = `Slot: ${run.slot}`;
  }
  const state = status(run.disposition ?? run.phase);
  if (run.callback) {
    state.textContent = "Needs your reply";
  } else if (run.phase === "choosing" && run.policyMode !== "human") {
    state.textContent = "Choosing automatically";
  }
  node.append(element("b", label), state, element("small", duration(run)));
  if (run.policyMode === "human") {
    node.append(element("small", [run.role, run.decision].filter(Boolean).join(" · ") || "Needs you"));
  }
  if (run.parent) {
    node.append(element("small", `Parent: ${run.parentName ?? "Unnamed program"}`));
  }
  if (run.childNames) {
    const names = run.childNames.map((name) => name ?? "Unnamed program");
    node.append(element("small", `Children: ${names.join(", ")}`));
  }
  node.title = run.id;
  if (!(run.slot || run.parent) && run.id !== run.name) {
    node.append(element("code", run.id));
  }
  return node;
}

function groups(runs) {
  const grouped = new Map();

  for (const run of runs) {
    let key = JSON.stringify([run.batch, run.name]);
    if (run.parent || run.children?.length > 0) {
      key = JSON.stringify(["tree", run.parent ?? run.id]);
    }
    if (!grouped.has(key)) {
      grouped.set(key, []);
    }
    grouped.get(key).push(run);
  }
  for (const members of grouped.values()) {
    members.sort((a, b) => Number(Boolean(a.parent)) - Number(Boolean(b.parent)));
  }
  return grouped;
}

function heading(members) {
  const [run] = members;
  const summary = element("summary", "");
  summary.append(element("b", run.parentName ?? run.name ?? "Unnamed program"));
  if (run.parent || run.children?.length) {
    const count = run.children?.length ?? members.length;
    summary.append(element("small", `${count} linked`));
    return summary;
  }
  if (run.batch) {
    summary.append(element("small", `Batch: ${run.batch}`));
  }
  let count = String(run.groupTotal);
  if (members.length < run.groupTotal) {
    count = `${members.length} of ${count}`;
  }
  let unit = "runs";
  if (run.batch) {
    unit = "slots";
  }
  if (run.groupTotal === 1) {
    unit = unit.slice(0, -1);
  }
  summary.append(element("small", `${count} ${unit}`));
  return summary;
}

function section(members, key, context) {
  const { active, openRun, prior } = context;
  const [first] = members;
  if (!(first.batch || first.parent || first.children?.length) && first.groupTotal === 1) {
    return runButton(first, active, openRun);
  }
  const group = element("details", "");
  group.dataset.group = key;
  group.open =
    prior.get(key) ??
    (!first.batch || members.some((r) => r.id === active || r.policyMode === "human" || r.callback));
  group.append(heading(members));
  for (const run of members) {
    group.append(runButton(run, active, openRun));
  }
  return group;
}
function roster(data, active, openRun) {
  overview(data);
  const panel = byId("runs");
  const prior = new Map();
  const focused = document.activeElement;
  for (const group of panel.querySelectorAll("details")) {
    prior.set(group.dataset.group, group.open);
  }
  const content = document.createDocumentFragment();

  for (const [key, members] of groups(data.runs)) {
    content.append(section(members, key, { active, openRun, prior }));
  }
  if (data.runs.length === 0) {
    content.append("No runs here. Check the filters or start a program.");
  }
  panel.replaceChildren(content);
  if (focused.dataset.run) {
    Array.from(panel.querySelectorAll("button"))
      .find((n) => n.dataset.run === focused.dataset.run)
      ?.focus({ preventScroll: true });
  }
  if (focused.tagName === "SUMMARY") {
    Array.from(panel.querySelectorAll("details"))
      .find((n) => n.dataset.group === focused.parentElement.dataset.group)
      ?.querySelector("summary")
      ?.focus({ preventScroll: true });
  }
}

export { roster };

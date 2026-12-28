const byId = (id) => document.querySelector(`#${id}`);
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function button(label, action) {
  const node = element("button", label);
  node.onclick = action;
  return node;
}
function status(value) {
  const node = element("em", value);
  if (value === "choosing") {
    node.textContent = "Needs input";
  }
  node.dataset.state = value;
  return node;
}
function fields(record, openRun) {
  const list = element("dl", "");
  for (const [key, value] of Object.entries(record)) {
    const label = element("dt", key);
    const cell = element("dd", String(value));
    if (typeof value === "object") {
      cell.textContent = JSON.stringify(value, null, 2);
    }
    if (key === "child" && record.hasJournal && openRun) {
      cell.replaceChildren(button(value, () => openRun(value)));
    }
    list.append(label, cell);
  }
  return list;
}

const second = 1000;
const minute = 60;
const hour = 3600;
function duration(run) {
  if (!run.started || (run.phase === "closed" && !run.ended)) {
    return "Duration unknown";
  }
  const seconds = Math.floor(((run.ended ?? Date.now()) - run.started) / second);
  if (seconds >= hour) {
    return `${Math.floor(seconds / hour)}h ${Math.floor((seconds % hour) / minute)}m`;
  }
  if (seconds >= minute) {
    return `${Math.floor(seconds / minute)}m ${seconds % minute}s`;
  }
  return `${seconds}s`;
}
function describeRun(node, run) {
  node.append(
    element("b", run.name ?? run.id),
    element("code", run.id),
    status(run.disposition ?? run.phase),
    element("small", duration(run)),
  );
  if (run.batch) {
    node.append(element("small", `Batch: ${run.batch}`));
  }
  if (run.parent) {
    node.append(element("small", `Parent: ${run.parent}`));
  }
  if (run.children?.length > 0) {
    node.append(element("small", `Children: ${run.children.join(", ")}`));
  }
}

export { button, byId, describeRun, element, fields, status };

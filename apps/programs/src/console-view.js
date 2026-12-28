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
    if (key === "child" && record.hasJournal) {
      cell.replaceChildren(button(value, () => openRun(value)));
    }
    list.append(label, cell);
  }
  return list;
}
function actionLabel({ cap, action }) {
  if (cap && !action.startsWith(`${cap}.`)) {
    return `${cap}.${action}`;
  }
  return action;
}
function matchesNode(node, event) {
  if (node.kind === "reducer") {
    return event.reducer === node.id;
  }
  return Boolean(node.paths) && event.rule === node.id;
}
function planRows(nodes, inspect, events, current) {
  const list = byId("plan");
  list.replaceChildren();
  for (const node of nodes) {
    const matches = events.filter((event) => matchesNode(node, event));
    const recorded = matches.map((event) => event.seq);
    const row = button("", () => inspect({ ...node, "Events on page": recorded }));
    if (matchesNode(node, current)) {
      row.setAttribute("aria-current", "true");
      row.append(element("small", "Current rule"));
    } else if (recorded.length > 0) {
      row.append(element("small", `Recorded #${recorded[0]}`));
    }
    row.append(
      element("span", node.when ?? node.id),
      element("em", "→"),
      element("span", node.paths?.map(actionLabel).join(" / ") || node.actions?.join(" / ") || node.kind),
    );
    row.title = node.id;
    list.append(row);
  }
  if (nodes.length === 0) {
    list.textContent = "No declared rules available.";
  }
}

export { button, byId, element, fields, planRows, status };

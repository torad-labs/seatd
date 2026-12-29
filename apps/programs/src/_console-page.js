/** As much of a page as the console's action panel touches. */
class PageNode {
  children = [];
  value = "";
  constructor(tag) {
    this.tag = tag;
  }
  get childElementCount() {
    return this.children.length;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setAttribute(name, value) {
    this[name] = value;
  }
  querySelector(tag) {
    for (const child of this.children) {
      if (child.tag === tag) {
        return child;
      }
      const found = child.querySelector(tag);
      if (found) {
        return found;
      }
    }
    return null;
  }
  /** The person says yes at once. */
  showModal() {
    this.returnValue = "yes";
    queueMicrotask(() => this.onclose());
  }
}

const nodes = new Map();
globalThis.document = {
  createElement: (tag) => new PageNode(tag),
  querySelector(selector) {
    const node = nodes.get(selector) ?? new PageNode(selector);
    nodes.set(selector, node);
    return node;
  },
};
// The script reads the page as it loads.
const { controls } = await import("./console-actions.js");

function press(area, label) {
  return area.children.find(({ tag, textContent }) => tag === "button" && textContent === label).onclick();
}

const run = { id: "batch", phase: "waiting", revision: 1, hasJournal: true };
const seats = [{ name: "worker", episode: "seat_1" }];
const asked = [];
const sent = Promise.withResolvers();
function request(_path, body) {
  asked.push(body);
  return Promise.resolve({ callbacks: [], seats });
}
const area = document.querySelector("#choice");
controls(run, request, sent.resolve);
await press(document.querySelector("#actions"), "Callbacks & seats");
area.querySelector("textarea").value = "keep going";
controls({ ...run, revision: 2 }, request, sent.resolve);
const typed = area.querySelector("textarea")?.value;
press(area, "Send to worker");
await sent.promise;
await Bun.stdout.write(JSON.stringify({ typed, sent: asked.at(-1), left: area.children.length }));

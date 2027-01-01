import { cap, cluster, on, stop } from "@seatd/program";

// The provider survives individual requests. A client borrows one namespace.
const index = cap.service("index", {
  access: "shared",
  lease: "request",
  revision: "1",
  cmd: ["bun", "catalog.ts"],
  io: "jsonl",
  workspace: "shared",
  capacity: 2,
  queue: 8,
  actions: {
    lookup: { input: { sku: "string" }, outcomes: { Found: { aisle: "string" }, Missing: {} } },
  },
});
const desk = index.client("desk", { use: ["lookup"], namespace: "warehouse", snapshot: "1" });

export default cluster("stock", {
  mode: "service",
  seats: {},
  clients: { desk },
  wires: [],
  budget: { maxActions: 1, maxWallMs: 60_000 },
  rules: [
    on({ when: "program.started", requests: [desk.actions.lookup] }, start =>
      desk.actions.lookup({ sku: start.subject }),
    ),
    on({ when: "Found", stops: ["success"] }, item => stop("success", item.aisle)),
    on({ when: "Missing", stops: ["failure"] }, () => stop("failure")),
  ],
});

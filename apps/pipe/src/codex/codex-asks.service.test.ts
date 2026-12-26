import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import {
  ASK_ID,
  answer,
  ask,
  askedOf,
  close,
  drawnResultOf,
  onlyAsk,
  withdrawnIn,
  working,
} from "./_codex-asks-world.ts";
import { notifyFrom } from "./_codex-events-world.ts";

/*
 * What Codex itself asks the person beside leave for its own steps: its questions and more access. Each reaches
 * Desktop, and the answer reaches Codex in the shape codex-cli 0.170.0 takes, once. Codex's app-server is the fake at
 * the edge.
 */

const QUESTIONS = [
  {
    id: "db",
    header: "Database",
    question: "Which database?",
    isOther: true,
    options: [
      { label: "Postgres (Recommended)", description: "What the tests use" },
      { label: "SQLite", description: "One file" },
    ],
  },
  {
    id: "name",
    header: "Name",
    question: "Which name?",
    options: [
      { label: "app", description: "" },
      { label: "web", description: "" },
    ],
  },
];

test("Codex's questions are put to the person in every mode, and the answers reach it by question, once", async () => {
  for (const mode of ["default", "bypassPermissions", "plan", "dontAsk"]) {
    const scene = await working(mode);
    ask(scene, "item/tool/requestUserInput", { isBlocking: true, questions: QUESTIONS });
    const { id, request } = await onlyAsk(scene);
    expect(request, mode).toMatchObject(
      wireObject([
        ["subtype", "can_use_tool"],
        ["tool_name", "AskUserQuestion"],
        ["tool_use_id", "ask-1"],
        [
          "input",
          {
            questions: [
              {
                question: "Which database?",
                header: "Database",
                options: [
                  { label: "Postgres (Recommended)", description: "What the tests use" },
                  { label: "SQLite", description: "One file" },
                ],
              },
              { question: "Which name?", header: "Name" },
            ],
          },
        ],
      ]),
    );
    const answers = { "Which database?": "my own server", "Which name?": "web" };
    answer(scene, id, { behavior: "allow", updatedInput: { answers } });
    answer(scene, id, { behavior: "deny" });
    // Codex says every request it had an answer to is resolved: there is nothing left to withdraw.
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    notifyFrom(scene.server, "serverRequest/resolved", { requestId: ASK_ID });
    await close(scene);
    expect(scene.server.replies, mode).toEqual([
      {
        id: ASK_ID,
        result: { answers: { db: { answers: ["my own server"] }, name: { answers: ["web"] } } },
      },
    ]);
    expect(withdrawnIn(scene), mode).toEqual([]);
    expect(drawnResultOf(scene, "ask-1"), mode).toContain('"Which name?"="web"');
  }
});

test("a question left out is answered so, and declining them all answers none", async () => {
  for (const [response, answers] of [
    [
      { behavior: "allow", updatedInput: { answers: { "Which name?": "app" } } },
      { db: { answers: [] }, name: { answers: ["app"] } },
    ],
    [{ behavior: "deny", message: "No" }, {}],
  ] as const) {
    const scene = await working();
    ask(scene, "item/tool/requestUserInput", { isBlocking: true, questions: QUESTIONS });
    answer(scene, (await onlyAsk(scene)).id, response);
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    await close(scene);
    expect(scene.server.replies).toEqual([{ id: ASK_ID, result: { answers } }]);
  }
});

test("a note beside a choice reaches Codex as its own client sends one, apart from the choice", async () => {
  const scene = await working();
  ask(scene, "item/tool/requestUserInput", { isBlocking: true, questions: QUESTIONS });
  const answers = { "Which database?": "SQLite", "Which name?": "web" };
  const annotations = { "Which name?": { notes: "for now" } };
  answer(scene, (await onlyAsk(scene)).id, { behavior: "allow", updatedInput: { answers, annotations } });
  await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
  await close(scene);
  expect(scene.server.replies).toEqual([
    {
      id: ASK_ID,
      result: {
        answers: { db: { answers: ["SQLite"] }, name: { answers: ["web", "user_note: for now"] } },
      },
    },
  ]);
  expect(drawnResultOf(scene, "ask-1")).toContain('"Which name?"="web; for now"');
});

test("a question in words or for a secret is asked in a form, and a secret is drawn nowhere", async () => {
  const scene = await working();
  ask(scene, "item/tool/requestUserInput", {
    isBlocking: true,
    questions: [
      { id: "host", header: "Host", question: "Which host?", options: null },
      { id: "token", header: "Token", question: "Which token?", isSecret: true, options: null },
      { ...QUESTIONS[1] },
    ],
  });
  const { id, request } = await onlyAsk(scene);
  expect(request).toMatchObject(
    wireObject([
      ["subtype", "elicitation"],
      ["mcp_server_name", "codex"],
      ["mode", "form"],
      [
        "requested_schema",
        {
          type: "object",
          properties: {
            host: { type: "string", title: "Which host?" },
            token: { type: "string", title: "Which token?" },
            name: { type: "string", title: "Which name?", enum: ["app", "web"] },
          },
        },
      ],
    ]),
  );
  answer(scene, id, { action: "accept", content: { host: "db.test", token: "s3cret", name: "web" } });
  await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
  await close(scene);
  expect(scene.server.replies).toEqual([
    {
      id: ASK_ID,
      result: {
        answers: {
          host: { answers: ["db.test"] },
          token: { answers: ["s3cret"] },
          name: { answers: ["web"] },
        },
      },
    },
  ]);
  expect(JSON.stringify(scene.world.emitted)).not.toContain("s3cret");
});

test("Codex going on without an answer, or the turn ending, takes the question back, and a late answer says nothing", async () => {
  for (const [event, told] of [
    ["resolved", []],
    ["turn over", [{ id: ASK_ID, result: { answers: {} } }]],
  ] as const) {
    const scene = await working();
    ask(scene, "item/tool/requestUserInput", { isBlocking: false, questions: QUESTIONS });
    const { id } = await onlyAsk(scene);
    if (event === "resolved") {
      notifyFrom(scene.server, "serverRequest/resolved", { requestId: ASK_ID });
      notifyFrom(scene.server, "serverRequest/resolved", { requestId: ASK_ID });
    } else {
      notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
    }
    await waitUntil(() => withdrawnIn(scene).length > 0, event);
    const answers = { "Which database?": "SQLite", "Which name?": "web" };
    answer(scene, id, { behavior: "allow", updatedInput: { answers } });
    await close(scene);
    expect(withdrawnIn(scene), event).toEqual([id]);
    expect(scene.server.replies, event).toEqual([...told]);
  }
});

const ACCESS = {
  network: { enabled: true },
  fileSystem: {
    entries: [
      { access: "write", path: { type: "path", path: "/srv/site" } },
      { access: "read", path: { type: "special", value: { kind: "project_roots", subpath: "docs" } } },
    ],
  },
};

test("Codex asking for access shows what it asks for, and is given exactly that or nothing", async () => {
  const granted = { permissions: ACCESS, scope: "turn" };
  const refused = { permissions: {}, scope: "turn" };
  const input = { reason: "Publish the site", permissions: ACCESS };
  for (const [name, response, result] of [
    ["allowed", { behavior: "allow", updatedInput: input }, granted],
    ["denied", { behavior: "deny", message: "No" }, refused],
    ["edited", { behavior: "allow", updatedInput: { ...input, permissions: {} } }, refused],
  ] as const) {
    const scene = await working();
    ask(scene, "item/permissions/requestApproval", {
      cwd: "/workspace/project",
      reason: "Publish the site",
      permissions: ACCESS,
    });
    const { id, request } = await onlyAsk(scene);
    expect(request, name).toMatchObject({
      input,
      title: "Give Codex access: network, write /srv/site, read project_roots/docs",
    });
    answer(scene, id, response);
    answer(scene, id, { behavior: "allow" });
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    await close(scene);
    expect(scene.server.replies, name).toEqual([{ id: ASK_ID, result }]);
  }
  for (const [mode, result] of [
    ["bypassPermissions", granted],
    ["plan", refused],
  ] as const) {
    const scene = await working(mode);
    ask(scene, "item/permissions/requestApproval", { cwd: "/workspace/project", permissions: ACCESS });
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    await close(scene);
    expect(askedOf(scene), mode).toEqual([]);
    expect(scene.server.replies, mode).toEqual([{ id: ASK_ID, result }]);
  }
});

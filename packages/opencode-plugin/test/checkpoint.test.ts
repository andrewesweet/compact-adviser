import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client";
import { checkpoint, modelLimit, projectMessages } from "../lib/checkpoint.ts";
import { parseSettings } from "../lib/config.ts";
import { parseDotenvKey, resolveTypesafeApiKey } from "../lib/env.ts";
import { contextPressure, floorFor } from "../lib/judge.ts";
import { snapshot } from "../lib/snapshot.ts";

const model = { id: "coder", providerID: "fixture" };
const reply: SessionMessageAssistant = {
  id: "assistant",
  type: "assistant",
  time: { created: 7, completed: 8 },
  agent: "build",
  model,
  finish: "stop",
  tokens: { input: 40000, output: 100, reasoning: 20, cache: { read: 10000, write: 200 } },
  content: [
    { type: "reasoning", text: "private thought" },
    { type: "text", text: "Work is complete." },
    {
      type: "tool",
      id: "tool",
      time: { created: 7 },
      name: "bash",
      state: {
        status: "completed",
        input: { command: "cat > results.txt" },
        content: [
          { type: "text", text: "fixture-jev-key" },
          { type: "file", uri: "data:image/png;base64,private", mime: "image/png" },
        ],
      },
    },
  ],
};
const turn: SessionMessageInfo[] = [
  { id: "earlier", type: "user", time: { created: 1 }, text: "An older prompt" },
  {
    id: "summary",
    type: "compaction",
    status: "completed",
    reason: "manual",
    time: { created: 5 },
    summary: "Previous decisions",
  },
  { id: "prompt", type: "user", time: { created: 6 }, text: "Finish the task" },
  reply,
  { id: "msg_idle", type: "idle", time: { created: 9 }, outcome: "succeeded" },
];

test("matches the settled execution and pressure from the actual assistant model", () => {
  const current = checkpoint(turn, "evt_idle");
  assert.ok(current);
  assert.equal(current.tokens, 50320);
  const models = [
    { ...model, providerID: "other", limit: { context: 80000, output: 1000 } },
    { ...model, limit: { context: 100000, output: 1000 } },
  ] as ModelInfo[];
  assert.equal(contextPressure(current.tokens, modelLimit(current.latest, models), 0), 0.5032);
  assert.equal(floorFor(contextPressure(current.tokens, modelLimit(current.latest, []), 0)), 0.9);
  assert.equal(checkpoint(turn, "evt_other"), undefined);
  assert.equal(checkpoint(turn.slice(0, -1), "evt_idle"), undefined);
  assert.equal(
    checkpoint(
      [
        ...turn.slice(0, -1),
        { id: "msg_idle", type: "idle", time: { created: 9 }, outcome: "interrupted" },
      ],
      "evt_idle",
    ),
    undefined,
  );
  assert.equal(
    checkpoint(
      turn.filter((message) => message.id !== "prompt"),
      "evt_idle",
    ),
    undefined,
  );
});

test("does not judge a second idle event from compaction without a fresh user turn", () => {
  assert.equal(
    checkpoint(
      [...turn, { id: "msg_after", type: "idle", time: { created: 10 }, outcome: "succeeded" }],
      "evt_after",
    ),
    undefined,
  );
});

test("projects visible post-compaction context and excludes reasoning, images, and keys", () => {
  const current = checkpoint(turn, "evt_idle");
  assert.ok(current);
  const view = projectMessages(current.tail);
  const { state } = snapshot(
    view.messages,
    ["fixture-jev-key"],
    view.hasImages,
    current.summary?.summary,
    true,
  );
  assert.equal(state.previousSummary, "Previous decisions");
  assert.deepEqual(state.userConstraints, [{ role: "user", text: "Finish the task" }]);
  assert.deepEqual(state.savedArtifacts, ["results.txt"]);
  assert.equal(state.recent.at(-1)?.tools?.[0]?.excerpt, "[REDACTED]");
  assert.equal(state.coverage.hasImages, true);
  assert.equal(state.coverage.transcriptLimitReached, true);
  assert.doesNotMatch(JSON.stringify(state), /private thought|base64|fixture-jev-key/);
});

test("uses environment, saved settings and the cwd dotenv in order", () => {
  const saved = parseSettings({ version: 1, typesafeApiKey: "saved-fixture" }).typesafeApiKey;
  const dotenv = parseDotenvKey("export TYPESAFE_API_KEY='dotenv-fixture'", "TYPESAFE_API_KEY");
  assert.equal(resolveTypesafeApiKey("env-fixture", saved, dotenv).value, "env-fixture");
  assert.equal(resolveTypesafeApiKey(" ", saved, dotenv).value, "saved-fixture");
  assert.equal(resolveTypesafeApiKey(undefined, "", dotenv).value, "dotenv-fixture");
  assert.throws(() => parseSettings({ version: 1, mode: "auto" }));
});

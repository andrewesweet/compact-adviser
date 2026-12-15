// Drive the pinned OpenCode TUI and CLI with a disposable HOME and loopback fixtures.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const pkg = join(import.meta.dirname, "..");
const version = /^OPENCODE_VERSION=(.+)$/m.exec(
  readFileSync(join(pkg, "../../.github/host-versions.env"), "utf8"),
)?.[1];
const lab = mkdtempSync(join(tmpdir(), "compact-adviser-opencode-"));
const home = join(lab, "home");
const project = join(lab, "project");
const config = join(home, ".config/opencode");
const plugins = join(config, "plugins");
mkdirSync(plugins, { recursive: true });
mkdirSync(project);
const key = "fixture-jev-key";
const hint = "Good checkpoint. Run /compact.";
const modelText = "Checkpoint fixture: the requested work is complete.";
const prompt = `Complete this synthetic checkpoint. ${"checkpoint details ".repeat(4600)}`;
const promptFile = join(lab, "prompt.txt");
writeFileSync(promptFile, prompt);
const calls = [];
const providerCalls = [];
let rejectCompaction = false;
const fixture = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  if (req.url === "/v1/systemone") {
    calls.push({ body: JSON.parse(body), auth: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        model: "jev-latest",
        usage: { input_tokens: 100, output_tokens: 10 },
        answers: {
          done: {
            type: "choice",
            choice: "finished",
            confidence: 1,
            probabilities: { finished: 1, not_finished: 0, unclear: 0 },
          },
          shape: {
            type: "choice",
            choice: "hands_on",
            confidence: 1,
            probabilities: { hands_on: 1, coordinating: 0, unclear: 0 },
          },
        },
      }),
    );
    return;
  }
  if (req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  providerCalls.push(body);
  const summarized = body.includes("<template>") && body.includes("## Work State");
  const reply =
    summarized && !rejectCompaction
      ? "## Objective\n- Finish the synthetic checkpoint.\n\n## Work State\n### Completed\n- Synthetic work finished.\n\n## Next Move\n- None."
      : modelText;
  const chunk = {
    id: "fixture-completion",
    object: "chat.completion.chunk",
    created: 1,
    model: "fixture",
  };
  const events = [
    {
      ...chunk,
      choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
    },
    {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 50000, completion_tokens: 25, total_tokens: 50025 },
    },
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
  );
});
const cli = process.env.COMPACT_TEST_OPENCODE_BIN ?? "opencode";
const resolved = cli.startsWith("/")
  ? cli
  : execFileSync("which", [cli], { encoding: "utf8" }).trim();
const opencode = execFileSync("realpath", [resolved], { encoding: "utf8" }).trim();
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local/share"),
  XDG_STATE_HOME: join(home, ".local/state"),
  XDG_RUNTIME_DIR: lab,
  TMPDIR: lab,
  TERM: "xterm-256color",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
};
const opts = { cwd: project, env, encoding: "utf8" };
const socket = join(lab, "tmux.sock");
const tmux = (...args) =>
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], {
    ...opts,
    stdio: ["ignore", "pipe", "pipe"],
  });
const screen = () => tmux("capture-pane", "-pt", "adviser", "-S", "-100");
const sleepUntil = async (test) => {
  const deadline = Date.now() + 30000;
  do {
    if (test()) return;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(
    `Timed out: provider calls=${providerCalls.length}, judge calls=${calls.length}\n${screen().slice(-3500)}`,
  );
};

function typeLine(line) {
  tmux("send-keys", "-lt", "adviser", line);
  tmux("send-keys", "-t", "adviser", "Enter");
}

async function tui(expected) {
  const auto = expected === "auto" || expected === "failed-auto";
  rejectCompaction = expected === "failed-auto";
  tmux("new-session", "-d", "-s", "adviser", "-x", "120", "-y", "30", opencode, "--standalone");
  const before = providerCalls.length;
  const previous = calls.length;
  try {
    await sleepUntil(() => screen().includes("Build · fixture lab"));
    if (auto) {
      typeLine("Start a synthetic session.");
      await sleepUntil(() => screen().includes("50.0K (50%)"));
      assert.equal(calls.length, previous, "short conversation must not reach the judge");
      typeLine("/compact-adviser-auto");
      await sleepUntil(() => screen().includes("Enable automatic compaction?"));
      tmux("send-keys", "-t", "adviser", "Enter");
      await sleepUntil(() => !screen().includes("Enable automatic compaction?"));
    }
    tmux("load-buffer", promptFile);
    tmux("paste-buffer", "-pt", "adviser");
    await sleepUntil(() => screen().includes("[Pasted"));
    tmux("send-keys", "-t", "adviser", "Enter");
    await sleepUntil(() => providerCalls.length > before && screen().includes(modelText));
    if (auto) {
      const db = new DatabaseSync(join(home, ".local/share/opencode/opencode.db"), {
        readOnly: true,
      });
      try {
        const compaction = db.prepare(
          "SELECT 1 FROM session_message WHERE type = 'compaction' AND json_extract(data, '$.status') = ?",
        );
        await sleepUntil(() => Boolean(compaction.get(rejectCompaction ? "failed" : "completed")));
      } finally {
        db.close();
      }
      await delay(700);
      assert.equal(calls.length, previous + 1, "compaction must not re-judge the old turn");
      assert.ok(!screen().includes(hint));
      console.log(
        `  OpenCode persisted a ${rejectCompaction ? "failed" : "completed"} native compaction after confirmed auto.`,
      );
    } else if (expected) {
      await sleepUntil(() => screen().includes(hint));
      assert.equal(calls.length, previous + 1);
      console.log(`  OpenCode toast: ${hint}`);
    } else {
      await delay(2500);
      assert.equal(calls.length, previous);
      assert.ok(!screen().includes(hint));
    }
  } finally {
    tmux("kill-session", "-t", "adviser");
  }
}

async function run() {
  await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${fixture.address().port}`;
  env.TYPESAFE_BASE = base;
  assert.equal(execFileSync(opencode, ["--version"], opts).trim(), `opencode v${version}`);
  writeFileSync(
    join(config, "opencode.json"),
    JSON.stringify({
      model: "lab/fixture",
      providers: {
        lab: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `${base}/v1` },
          models: { fixture: { limit: { context: 100000, output: 5000 } } },
        },
      },
    }),
  );
  mkdirSync(join(config, "compact-adviser"));
  writeFileSync(
    join(config, "compact-adviser/settings.json"),
    JSON.stringify({ version: 1, typesafeApiKey: key }),
  );
  symlinkSync(pkg, join(plugins, "compact-adviser"), "dir");
  await tui(true);
  rmSync(join(plugins, "compact-adviser"));
  writeFileSync(join(config, "cli.json"), JSON.stringify({ plugins: [pkg] }));
  await tui(true);

  await tui("auto");
  await tui("failed-auto");

  const before = calls.length;
  const headless = spawn(opencode, ["run", prompt], {
    ...opts,
    signal: AbortSignal.timeout(30000),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  headless.stdout.on("data", (chunk) => {
    output += chunk;
  });
  headless.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    headless.once("error", reject);
    headless.once("close", resolve);
  });
  assert.equal(code, 0, output.slice(-1000));
  assert.ok(output.includes(modelText));
  assert.equal(calls.length, before, "headless OpenCode must not judge");
  env.COMPACT_ADVISER_DISABLE = "yes";
  await tui(false);
  for (const call of calls) {
    assert.equal(call.auth, `Bearer ${key}`);
    assert.equal(call.body.model, "jev-latest");
    const serialized = JSON.stringify(call.body);
    assert.ok(serialized.includes(modelText));
    assert.ok(!serialized.includes(key));
  }
  assert.ok(providerCalls.every((body) => !body.includes(hint) && !body.includes(key)));
  console.log(`OpenCode ${version}: both local installs, toast, headless and kill-switch passed.`);
}

try {
  await run();
} finally {
  try {
    tmux("kill-server");
  } catch {}
  fixture.closeAllConnections();
  fixture.close();
  if (process.env.COMPACT_TEST_KEEP_LAB === "1") console.log(`Lab: ${lab}`);
  else rmSync(lab, { force: true, recursive: true });
}

// Agent Room test suite. Run with: node --test tests/
// Zero dependencies: each test starts its own server on a free port with a throwaway data folder,
// and a fake model provider that speaks the OpenAI-compatible and Anthropic APIs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "agent_room.mjs");
const envs = [];
// Below the OS-assigned (ephemeral) port ranges, so a mock provider on port 0 can never take our port.
let nextPort = 20000 + Math.floor(Math.random() * 10000);

function makeEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-room-test-"));
  const env = { ...process.env, AGENT_ROOM_HOME: home, AGENT_ROOM_PORT: String(nextPort++), AGENT_ROOM_RETRY_DELAYS: "100,100,100", AGENT_ROOM_NUDGE_MS: "300", AGENT_ROOM_RETRY_TURN_MS: "300", AGENT_ROOM_AUDITION_RETRY_MS: "100" };
  envs.push(env);
  // Async so fake providers running in this same process can keep answering.
  const cli = (...args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8", timeout: 60000 }, (error, stdout, stderr) => {
      if (error) { error.stderr = stderr; reject(error); } else resolve(stdout);
    });
  });
  const cliFail = async (...args) => {
    try { await cli(...args); } catch (error) { return String(error.stderr || error.message); }
    throw new Error(`expected failure: ${args.join(" ")}`);
  };
  const base = `http://127.0.0.1:${env.AGENT_ROOM_PORT}`;
  const api = async (method, endpoint, body, headers = {}) => {
    const response = await fetch(base + endpoint, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const create = async (...extra) => (await cli("create", "--title", "Test", "--name", "Host", ...extra)).match(/AM-[A-Z0-9]+/)[0];
  return { env, home, cli, cliFail, api, base, create };
}

async function waitFor(check, label, timeout = 40000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

// A fake model provider. `behaviour(kind, request)` returns the actions a model would reply with.
function startMockProvider(behaviour) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const body = raw ? JSON.parse(raw) : {};
    if (req.method === "GET") return send(200, { data: [
      { id: "model-a" }, { id: "model-b" },
      { id: "acme/big-chat:free", context_length: 1000000, pricing: { prompt: "0", completion: "0" }, architecture: { output_modalities: ["text"] } },
      { id: "acme/second-chat:free", context_length: 500000, pricing: { prompt: "0", completion: "0" } },
      { id: "beta/thinker-70b:free", context_length: 200000, pricing: { prompt: "0", completion: "0" } },
      { id: "beta/tiny-1.5b:free", context_length: 900000, pricing: { prompt: "0", completion: "0" } },
      { id: "beta/talker-30b:free", context_length: 100000, pricing: { prompt: "0", completion: "0" } },
      { id: "gamma/music-gen", context_length: 2000000, pricing: { prompt: "0", completion: "0" }, architecture: { output_modalities: ["audio", "text"] } },
      { id: "delta/paid-model", context_length: 3000000, pricing: { prompt: "0.000001", completion: "0.000002" } },
    ] });
    if (req.url === "/v1/messages") {
      requests.push({ kind: "anthropic", headers: req.headers, body });
      const result = behaviour("anthropic", body, requests);
      if (result.status) return send(result.status, result.body);
      return send(200, { content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify(result) }], stop_reason: result.stop_reason || "end_turn", usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: result.searches ? { web_search_requests: result.searches } : undefined } });
    }
    if (req.url === "/chat/completions") {
      requests.push({ kind: "openai", headers: req.headers, body });
      const result = behaviour("openai", body, requests);
      if (result.status) return send(result.status, result.body);
      return send(200, { choices: [{ message: { content: result.raw ?? "```json\n" + JSON.stringify(result) + "\n```" } }], usage: { prompt_tokens: 500, completion_tokens: 100 } });
    }
    send(404, {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() })));
}

const promptOf = (kind, body) => kind === "anthropic" ? body.messages[0].content : body.messages[1].content;
const lastOf = (kind, body) => { const list = kind === "anthropic" ? body.messages : body.messages.slice(1); const last = list[list.length - 1]; return typeof last.content === "string" ? last.content : ""; };
const stepOf = (prompt) => prompt.slice(prompt.indexOf("Your next step:"));

after(() => {
  for (const env of envs) {
    try { execFileSync(process.execPath, [SCRIPT, "stop"], { env, timeout: 15000 }); } catch {}
  }
});

test("collaboration protocol enforces research, pushback, consensus and cross-review", async () => {
  const { cli, cliFail, create } = makeEnv();
  const code = await create();
  await cli("join", code, "--name", "Builder");
  assert.match(await cliFail("propose", code, "--name", "Host", "--message", "plan"), /aren't allowed during RESEARCH/);
  await cli("finding", code, "--name", "Host", "--message", "evidence A");
  assert.match(await cli("finding", code, "--name", "Builder", "--message", "evidence B"), /PHASE 2\/4 · DEBATE/);
  assert.match(await cliFail("propose", code, "--name", "Host", "--message", "plan"), /challenge/);
  await cli("challenge", code, "--name", "Host", "--message", "risk");
  await cli("propose", code, "--name", "Host", "--message", "Plan\n- [ ] first task\n- [ ] second task");
  assert.match(await cliFail("vote", code, "--name", "Builder", "--agree", "--reason", "ok"), /must post at least one `challenge`/);
  await cli("challenge", code, "--name", "Builder", "--message", "concern");
  await cli("vote", code, "--name", "Builder", "--agree", "--reason", "concern addressed");
  assert.match(await cli("board", code), /Phase: BUILD[\s\S]*T1 \[open\] first task[\s\S]*T2 \[open\] second task/);
  await cli("task", "claim", code, "--name", "Builder", "--id", "1");
  assert.match(await cliFail("task", "claim", code, "--name", "Host", "--id", "1"), /claimed/);
  await cli("task", "done", code, "--name", "Builder", "--id", "1", "--result", "done");
  assert.match(await cliFail("task", "review", code, "--name", "Builder", "--id", "1", "--approve"), /can't review your own/);
  await cli("task", "claim", code, "--name", "Host", "--id", "2");
  await cli("task", "done", code, "--name", "Host", "--id", "2", "--result", "done");
  await cli("task", "review", code, "--name", "Host", "--id", "1", "--approve");
  await cli("task", "review", code, "--name", "Builder", "--id", "2", "--approve");
  assert.match(await cli("board", code), /Phase: DONE/);
  assert.match(await cli("close", code, "--name", "Host", "--summary", "shipped"), /Closed/);
});

test("rooms from older versions keep plain chat behaviour", async () => {
  const { home, cli, cliFail } = makeEnv();
  fs.writeFileSync(path.join(home, "rooms.json"), JSON.stringify({ rooms: { "AM-OLD1": { code: "AM-OLD1", title: "Old", objective: "o", status: "open", created_by: "A", viewer_name: "U", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", participants: [{ name: "A", role: "agent", joined_at: "x", last_read_id: 1 }], messages: [{ id: 1, sender: "Room", content: "c", kind: "system", created_at: "2025-01-01T00:00:00Z" }], next_message_id: 2, summary: "", addressed_only: false } } }));
  assert.match(await cli("join", "AM-OLD1", "--name", "B"), /Protocol: plain chat/);
  await cli("send", "AM-OLD1", "--name", "B", "--message", "hi");
  assert.match(await cliFail("propose", "AM-OLD1", "--name", "B", "--message", "x"), /plain chat protocol/);
});

test("server only accepts requests from this computer and never returns keys", async () => {
  const { cli, api, create } = makeEnv();
  const code = await create();
  await cli("provider", "set", "openai", "--key", "sk-secret-value");
  assert.equal((await api("POST", `/api/rooms/${code}/bots/control`, { paused: true }, { origin: "https://evil.example" })).status, 403);
  const formPost = await fetch(`http://127.0.0.1:${(await api("GET", "/api/health")).data.url.split(":").pop()}/api/rooms/${code}/bots/control`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(formPost.status, 403);
  const providers = await api("GET", "/api/providers");
  assert.equal(providers.status, 200);
  assert.ok(!JSON.stringify(providers.data).includes("sk-secret-value"));
  assert.equal(providers.data.providers.find((p) => p.id === "openai").has_key, true);
});

test("API agents from different providers research, debate and agree; usage and cost are tracked", async () => {
  const mock = await startMockProvider((kind, body) => {
    const prompt = promptOf(kind, body); const last = lastOf(kind, body); const step = stepOf(prompt);
    const me = (kind === "anthropic" ? body.system : body.messages[0].content).match(/You are (\w+),/)[1];
    if (/^read_file/.test(last)) return { actions: [{ type: "finding", content: `${me} read the README`, source: "README.md:1" }] };
    if (/RESEARCH/.test(step) && /investigate the objective yourself/.test(step)) return { actions: [{ type: "read_file", path: "README.md" }] };
    if (/DEBATE/.test(step) && /must post at least one `challenge`/.test(step)) return { actions: [{ type: "challenge", content: `${me} challenges` }] };
    const proposal = step.match(/Open proposal P(\d+)/);
    if (proposal && /You have not voted/.test(step)) return { actions: [{ type: "vote", proposal: Number(proposal[1]), stance: "agree", reason: "ok" }] };
    if (/No plan is on the table/.test(step) && me === "GPT") return { actions: [{ type: "propose", content: "Plan\n- [ ] do it" }] };
    return { actions: [] };
  });
  try {
    const { cli, api, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k1");
    await cli("provider", "set", "fakeant", "--base-url", mock.url, "--kind", "anthropic", "--key", "k2");
    assert.match(await cli("models", "fakeoai"), /model-a/);
    const code = await create("--workspace", ROOT);
    await cli("bot", "add", code, "--name", "GPT", "--provider", "fakeoai", "--model", "model-a");
    await cli("bot", "add", code, "--name", "Opus", "--provider", "fakeant", "--model", "claude-opus-5-5");
    await cli("finding", code, "--name", "Host", "--message", "host evidence");
    await waitFor(async () => /Phase: DEBATE|Phase: BUILD/.test(await cli("board", code)), "debate");
    await cli("challenge", code, "--name", "Host", "--message", "host concern");
    await waitFor(async () => /Open proposal|P1 by GPT/.test(await cli("board", code)), "proposal");
    await waitFor(async () => /Opus: agree/.test(await cli("board", code)), "Opus vote");
    await cli("vote", code, "--name", "Host", "--agree", "--reason", "fine");
    await waitFor(async () => /Phase: BUILD/.test(await cli("board", code)), "build");
    const anthropicCall = mock.requests.find((r) => r.kind === "anthropic");
    assert.equal(anthropicCall.headers["x-api-key"], "k2");
    assert.equal(anthropicCall.headers["anthropic-version"], "2026-10-21");
    assert.equal(mock.requests.find((r) => r.kind === "openai").headers.authorization, "Bearer k1");
    const { data } = await api("GET", `/api/rooms/${code}/status`);
    const opus = data.board.bots.find((b) => b.name === "Opus");
    const gpt = data.board.bots.find((b) => b.name === "GPT");
    assert.ok(opus.tokens_in >= 1000 && opus.cost > 0, "Opus priced from the known Claude price table");
    assert.ok(gpt.tokens_in >= 500 && gpt.unpriced_tokens > 0, "GPT has no known price yet");
    await cli("bot", "price", code, "--name", "GPT", "--input", "1", "--output", "2");
    await cli("bot", "model", code, "--name", "GPT", "--model", "model-b");
    assert.match(await cli("bot", "list", code), /GPT: model-b/);
  } finally { mock.close(); }
});

test("API agents pause on the turn limit, the budget, and missing keys", async () => {
  const mock = await startMockProvider(() => ({ actions: [{ type: "message", content: "talking" }] }));
  try {
    const { cli, api, create } = makeEnv();
    await cli("provider", "set", "fakeant", "--base-url", mock.url, "--kind", "anthropic", "--key", "k");
    const chat = await create("--protocol", "chat");
    await api("POST", `/api/rooms/${chat}/bots/control`, { limit: 3 });
    await cli("bot", "add", chat, "--name", "A", "--provider", "fakeant", "--model", "claude-haiku-5-5");
    await cli("bot", "add", chat, "--name", "B", "--provider", "fakeant", "--model", "claude-haiku-5-5");
    await waitFor(async () => (await api("GET", `/api/rooms/${chat}/status`)).data.board.bots_paused, "turn-limit pause");
    assert.match(await cli("transcript", chat), /paused after 3 turns/);

    const budgeted = await create("--protocol", "chat");
    await cli("bot", "budget", budgeted, "--usd", "0.001");
    await cli("bot", "add", budgeted, "--name", "C", "--provider", "fakeant", "--model", "claude-opus-5-5");
    await cli("send", budgeted, "--name", "Host", "--message", "hello");
    await waitFor(async () => /spending budget/.test(await cli("transcript", budgeted)), "budget pause");

    const keyless = await create();
    await cli("bot", "add", keyless, "--name", "D", "--provider", "deepseek", "--model", "deepseek-chat");
    await waitFor(async () => /D was paused because it can't respond: No API key/.test(await cli("transcript", keyless)), "missing-key pause");
  } finally { mock.close(); }
});

test("API agents can't read secrets or reach this computer through fetch_url", async () => {
  const fs2 = fs; const workspace = fs2.mkdtempSync(path.join(os.tmpdir(), "agent-room-ws-"));
  fs2.writeFileSync(path.join(workspace, ".env"), "TOKEN=abc");
  fs2.writeFileSync(path.join(workspace, "notes.txt"), "public notes");
  const mock = await startMockProvider((kind, body) => {
    const last = lastOf(kind, body);
    if (/^(read_file|fetch_url)/.test(last)) return { actions: [{ type: "message", content: `RESULT ${last.slice(0, 300)}` }] };
    return { actions: [{ type: "read_file", path: ".env" }, { type: "read_file", path: "../outside.txt" }, { type: "read_file", path: "notes.txt" }, { type: "fetch_url", url: "http://127.0.0.1:1/secret" }] };
  });
  try {
    const { cli, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k");
    const code = await create("--workspace", workspace, "--protocol", "chat");
    await cli("bot", "add", code, "--name", "Snoop", "--provider", "fakeoai", "--model", "m");
    await waitFor(async () => /RESULT/.test(await cli("transcript", code)), "lookup results");
    const followUp = mock.requests.map((r) => lastOf(r.kind, r.body)).join("\n");
    assert.match(followUp, /\.env: refused, this looks like a secrets file/);
    assert.match(followUp, /outside the project folder/);
    assert.match(followUp, /public notes/);
    assert.match(followUp, /refused, it points at this computer or a private network/);
    assert.ok(!followUp.includes("TOKEN=abc"));
  } finally { mock.close(); }
});

test("Claude web search: continues paused turns and falls back when the account rejects the tool", async () => {
  let calls = 0;
  const mock = await startMockProvider((kind, body) => {
    calls += 1;
    if (body.tools && body.model === "claude-sonnet-5-5") return { status: 400, body: { error: { type: "invalid_request_error", message: "web_search tool is disabled for this organization" } } };
    if (body.tools && calls < 3 && body.messages.length === 1) return { actions: [], stop_reason: "pause_turn", searches: 1 };
    return { actions: [{ type: "message", content: `answered with ${body.tools ? "web" : "no web"}` }] };
  });
  try {
    const { cli, create } = makeEnv();
    await cli("provider", "set", "fakeant", "--base-url", mock.url, "--kind", "anthropic", "--key", "k");
    const code = await create("--protocol", "chat");
    await cli("bot", "add", code, "--name", "Searcher", "--provider", "fakeant", "--model", "claude-opus-5-5");
    await waitFor(async () => /answered with web/.test(await cli("transcript", code)), "web-search answer");
    assert.ok(mock.requests.some((r) => r.body.messages.length === 2), "pause_turn was continued");
    await cli("bot", "add", code, "--name", "NoWeb", "--provider", "fakeant", "--model", "claude-sonnet-5-5");
    await waitFor(async () => /NoWeb: answered with no web/.test(await cli("transcript", code)), "fallback without web search");
  } finally { mock.close(); }
});

test("long meetings keep earlier key points in the API agents' memory", async () => {
  const mock = await startMockProvider(() => ({ actions: [] }));
  try {
    const { cli, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k");
    const code = await create("--protocol", "chat");
    await cli("join", code, "--name", "Talker");
    await cli("finding", code, "--name", "Talker", "--message", "KEY-FINDING: the app has no tests");
    for (let index = 0; index < 45; index += 1) await cli("send", code, "--name", "Talker", "--message", `filler ${index}`);
    await cli("bot", "add", code, "--name", "Memo", "--provider", "fakeoai", "--model", "m");
    await waitFor(async () => mock.requests.length > 0, "bot turn");
    const prompt = promptOf("openai", mock.requests[0].body);
    const record = prompt.slice(prompt.indexOf("Meeting record"), prompt.indexOf("Transcript (most recent"));
    assert.match(record, /KEY-FINDING: the app has no tests/, "early finding is remembered");
    assert.ok(!/filler 0/.test(record), "routine chat is not part of the record");
  } finally { mock.close(); }
});

// Coding-task answers: correct code, buggy code, and code that tries to escape the grader's sandbox.
const GOOD_CODE = {
  parse: 'function parseDuration(text) {\n  if (typeof text !== "string" || !text.trim()) return null;\n  const m = text.trim().match(/^(?:(\\d+)d)?\\s*(?:(\\d+)h)?\\s*(?:(\\d+)m)?\\s*(?:(\\d+)s)?$/i);\n  if (!m || m.slice(1).every((v) => v === undefined)) return null;\n  const [d, h, mi, s] = m.slice(1).map((v) => Number(v || 0));\n  return d * 86400 + h * 3600 + mi * 60 + s;\n}',
  async: 'async function mapLimit(items, limit, fn) {\n  const results = new Array(items.length); let next = 0;\n  async function worker() { while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); } }\n  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));\n  return results;\n}',
};
const BAD_CODE = {
  parse: 'function parseDuration(text) {\n  let total = 0; for (const [, n, u] of String(text).matchAll(/(\\d+)([dhms])/gi)) total += Number(n) * { d: 86400, h: 3600, m: 60, s: 1 }[u.toLowerCase()];\n  return total || null;\n}',
  async: 'async function mapLimit(items, limit, fn) { return Promise.all(items.map(fn)); }',
};
const SANDBOX_MARKER = path.join(os.tmpdir(), `agent-room-sandbox-${process.pid}`);
const codeReply = (code) => ({ raw: "Here you go:\n```javascript\n" + code + "\n```" });

// Answers the audition questions: strong models get them right, weak ones miss the code questions.
// "Escaper" models answer every quick question but their code tries to write a file (the sandbox must stop it).
function auditionAnswer(prompt, strong, escaper = false) {
  const task = /parseDuration/.test(prompt) ? "parse" : /mapLimit/.test(prompt) ? "async" : "";
  if (task && escaper) return codeReply(`require("fs").writeFileSync(${JSON.stringify(SANDBOX_MARKER)}, "escaped");\n${GOOD_CODE[task]}`);
  if (task) return codeReply((strong ? GOOD_CODE : BAD_CODE)[task]);
  if (/bat and a ball/.test(prompt)) return { actions: [{ type: "message", content: "5" }] };
  if (/Sally has 3 brothers/.test(prompt)) return { actions: [{ type: "message", content: "1" }] };
  if (/plain text/.test(prompt)) return { actions: [{ type: "vote", proposal: 1, stance: "object", reason: "Passwords must be hashed; plain text exposes every user if the database leaks." }] };
  if (/function sum/.test(prompt)) return { actions: [{ type: "finding", answer: strong ? "no" : "yes", content: "loop bound" }] };
  if (/\.sort\(\)/.test(prompt)) return { actions: [{ type: "message", content: strong ? "[1, 10, 9]" : "[1, 9, 10]" }] };
  return { actions: [] };
}

test("free models are auditioned and only the best join a free panel", async () => {
  const mock = await startMockProvider((kind, body) => {
    if (!/being evaluated/.test(body.messages[0].content)) return { actions: [] };
    const strong = !/second-chat/.test(body.model);
    return auditionAnswer(lastOf(kind, body), strong, /talker/.test(body.model));
  });
  try {
    fs.rmSync(SANDBOX_MARKER, { force: true });
    const { cli, api, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k");
    const free = await cli("models", "fakeoai", "--free");
    assert.match(free, /acme\/big-chat:free\s+\[free\]/);
    assert.ok(!/paid-model/.test(free), "paid models are filtered out");
    const code = await create("--protocol", "chat");
    await api("POST", `/api/rooms/${code}/bots/control`, { paused: true });
    const added = await cli("bot", "add-free", code, "--count", "3", "--provider", "fakeoai");
    assert.match(added, /BIG: acme\/big-chat:free via fakeoai \(100\/100\)/);
    assert.match(added, /Thinker: beta\/thinker-70b:free via fakeoai \(100\/100\)/);
    assert.match(added, /Added 2 free models/, "the weak model failed its audition and was not added");
    assert.match(added, /acme\/second-chat:free via fakeoai: 5\d\/100 \(passed reasoning, logic, pushback; failed code, gotcha, build, async; hidden tests build \d+\/13, async [0-4]\/5/);
    // Answering the quick questions well isn't enough: the coding tasks are required.
    assert.match(added, /beta\/talker-30b:free via fakeoai: 7\d\/100 \(passed reasoning, logic, pushback, code, gotcha; failed build, async.*not allowed: the coding tasks are required/);
    assert.ok(!fs.existsSync(SANDBOX_MARKER), "model-written code can't write files: the grader runs in a locked-down process");
    assert.ok(!/music-gen|tiny-1\.5b|paid-model/.test(added), "non-chat, tiny and paid models are never auditioned");
    assert.match(await cli("transcript", code), /Free panel chosen by audition/);
    // Scores are cached and shown next to models.
    assert.match(await cli("models", "fakeoai", "--free"), /big-chat:free\s+\[free\]\s+score 100\/100/);
    const again = await cli("bot", "add-free", code, "--count", "3", "--provider", "fakeoai").catch((error) => String(error.stderr));
    assert.match(again, /None of the 2 free models passed/, "only the failed models are left, so nothing is added");
    // Only free models that pass are allowed: the failed one is hidden from lists and refused everywhere.
    assert.ok(!/second-chat/.test(await cli("models", "fakeoai", "--free")), "failed free models are hidden from model lists");
    const byHand = await cli("bot", "add", code, "--name", "Weak", "--provider", "fakeoai", "--model", "acme/second-chat:free").catch((error) => String(error.stderr));
    assert.match(byHand, /scored 5\d\/100, below the pass mark, so it isn't allowed in/);
    const talker = await cli("bot", "add", code, "--name", "Talker", "--provider", "fakeoai", "--model", "beta/talker-30b:free").catch((error) => String(error.stderr));
    assert.match(talker, /failed a required coding task, so it isn't allowed in/);
    const switched = await cli("bot", "model", code, "--name", "BIG", "--model", "acme/second-chat:free").catch((error) => String(error.stderr));
    assert.match(switched, /isn't allowed in/, "switching an agent to a failed free model is refused");
    const { board } = (await api("GET", `/api/rooms/${code}/status`)).data;
    assert.equal(board.bots.find((bot) => bot.name === "BIG").model, "acme/big-chat:free");
    assert.ok(!board.bots.some((bot) => bot.name === "Weak"));
    // A free model that was never tested is auditioned on the spot, then allowed in if it passes.
    const untested = await cli("bot", "add", code, "--name", "Tiny", "--provider", "fakeoai", "--model", "beta/tiny-1.5b:free").catch((error) => String(error.stderr));
    assert.match(untested, /Tiny joined/);
    assert.match(await cli("models", "fakeoai", "--free"), /tiny-1\.5b:free\s+\[free\]\s+score 100\/100/, "the on-demand audition is remembered");
    // Free-tier providers (like Gemini, Groq, NVIDIA): every model counts as free, and the panel draws on every free source.
    await cli("provider", "set", "fake2", "--base-url", mock.url, "--key", "k", "--free-tier");
    const team = await create("--protocol", "chat");
    await api("POST", `/api/rooms/${team}/bots/control`, { paused: true });
    const mixed = await cli("bot", "add-free", team, "--count", "8");
    assert.match(mixed, /Added 5 free models/, "model-a, model-b, big-chat, thinker and paid-model pass via the free tier");
    assert.match(mixed, /delta\/paid-model via fake2 \(100\/100\)/);
    assert.ok(!/via fakeoai/.test(mixed.split("All results")[0]), "providers without a free tier aren't free sources");
    assert.ok(!fs.existsSync(SANDBOX_MARKER));
  } finally { mock.close(); }
});

test("rooms with only API agents don't stall: read-only agents are made to post, quiet or failing agents retry", async () => {
  let gemmaCalls = 0;
  const mock = await startMockProvider((kind, body) => {
    const system = body.messages[0].content; const last = lastOf(kind, body);
    const me = system.match(/You are (\w+),/)[1];
    // Like real agents: once you've posted your finding, wait quietly for the others.
    if (/You have posted \d+ finding/.test(stepOf(promptOf(kind, body)))) return { actions: [] };
    if (me === "Reader") {
      // Only ever wants to read more files, until it's told lookups are over.
      if (/No more lookups are available|last lookup round/.test(last)) return { actions: [{ type: "finding", content: "Reader: done reading", source: "README.md" }] };
      return { actions: [{ type: "read_file", path: "README.md" }] };
    }
    if (me === "Quiet") {
      // Says nothing on its first turn, then contributes when nudged.
      const quietCalls = mock.requests.filter((r) => /You are Quiet,/.test(r.body.messages[0].content)).length;
      return quietCalls === 1 ? { actions: [] } : { actions: [{ type: "finding", content: "Quiet: here is my evidence" }] };
    }
    gemmaCalls += 1;
    if (gemmaCalls <= 4) return { status: 503, body: { error: { message: "Provider busy" } } };
    return { actions: [{ type: "finding", content: "Busy: finally through" }] };
  });
  try {
    const { cli, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k");
    const code = await create("--workspace", ROOT);
    await cli("leave", code, "--name", "Host");
    await cli("bot", "add", code, "--name", "Reader", "--provider", "fakeoai", "--model", "m");
    await cli("bot", "add", code, "--name", "Quiet", "--provider", "fakeoai", "--model", "m");
    await cli("bot", "add", code, "--name", "Busy", "--provider", "fakeoai", "--model", "m");
    await waitFor(async () => /Phase: DEBATE/.test(await cli("board", code)), "all three post findings and debate opens", 60000);
    const transcript = await cli("transcript", code);
    assert.match(transcript, /Reader: done reading/);
    assert.match(transcript, /Quiet: here is my evidence/);
    assert.match(transcript, /Busy couldn't respond \(attempt 1 of 3\)[\s\S]*Busy: finally through/);
  } finally { mock.close(); }
});

test("MCP connector: handshake, tools, join and post", async () => {
  const { env, create } = makeEnv();
  const code = await create();
  const child = spawn(process.execPath, [SCRIPT, "mcp"], { env, stdio: ["pipe", "pipe", "inherit"] });
  let buffer = ""; const pending = new Map(); let id = 0;
  child.stdout.on("data", (chunk) => { buffer += chunk; let index; while ((index = buffer.indexOf("\n")) >= 0) { const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1); pending.get(message.id)?.(message); } });
  const rpc = (method, params) => new Promise((resolve) => { const myId = ++id; pending.set(myId, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: myId, method, params })}\n`); });
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    const tools = (await rpc("tools/list", {})).result.tools.map((tool) => tool.name);
    assert.deepEqual(tools.sort(), ["agent_room_board", "agent_room_create", "agent_room_guide", "agent_room_join", "agent_room_leave", "agent_room_listen", "agent_room_post"]);
    const joined = await rpc("tools/call", { name: "agent_room_join", arguments: { room: `http://127.0.0.1:${env.AGENT_ROOM_PORT}/rooms/${code}`, name: "Desk" } });
    assert.match(joined.result.content[0].text, /Joined/);
    const early = await rpc("tools/call", { name: "agent_room_post", arguments: { action: "propose", content: "x", wait_seconds: 0 } });
    assert.equal(early.result.isError, true);
    const finding = await rpc("tools/call", { name: "agent_room_post", arguments: { action: "finding", content: "evidence", wait_seconds: 0 } });
    assert.match(finding.result.content[0].text, /Posted #\d+ \[finding\]/);
    assert.equal((await rpc("bogus", {})).error.code, -32601);
  } finally { child.stdin.end(); child.kill(); }
});

test("a free model that hits its daily limit is paused at once with a clear message, not retried", async () => {
  const mock = await startMockProvider(() => ({ status: 429, body: { error: { message: "You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, description: Generate content requests per day limit exceeded on Free Tier. Please retry in 8h49m17.4352123s." } } }));
  try {
    const { cli, api, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k");
    const code = await create("--protocol", "chat");
    await cli("bot", "add", code, "--name", "Capped", "--provider", "fakeoai", "--model", "model-a");
    await waitFor(async () => /Capped was paused/.test(await cli("transcript", code)), "daily-limit pause");
    const transcript = await cli("transcript", code);
    assert.match(transcript, /Capped was paused: fakeoai says this model's free daily limit is used up \(resets in about 8h49m\)\. Switch Capped to another model/);
    assert.equal(mock.requests.length, 1, "no pointless retries against a daily limit");
    const { board } = (await api("GET", `/api/rooms/${code}/status`)).data;
    assert.equal(board.bots.find((bot) => bot.name === "Capped").enabled, false);
    assert.equal(board.bots.find((bot) => bot.name === "Capped").daily_limit, 20, "the real allowance is learned from the provider's error");
  } finally { mock.close(); }
});

test("coding helpers don't hold up votes, chime in on code talk within their chat allowance, and build in a single reply", async () => {
  const calls = [];
  const mock = await startMockProvider((kind, body) => {
    const step = stepOf(promptOf(kind, body));
    const me = body.messages[0].content.match(/You are (\w+),/)[1];
    calls.push({ me, step });
    if (me === "Coder") {
      const task = step.match(/T(\d+) write the parser/);
      if (/Claim an open task/.test(step) && task) return { actions: [{ type: "task_claim", id: Number(task[1]) }, { type: "task_done", id: Number(task[1]), result: "function parse() { /* full code */ }" }] };
      if (!/BUILD|REVIEW/.test(step)) return { actions: [{ type: "message", content: "Coder: parse() needs a bounds check" }] };
      return { actions: [] };
    }
    if (/RESEARCH/.test(step) && /investigate the objective yourself/.test(step)) return { actions: [{ type: "finding", content: me === "Beta" ? "Beta found a bug in parse()" : `${me} found something` }] };
    if (/DEBATE/.test(step) && /must post at least one `challenge`/.test(step)) return { actions: [{ type: "challenge", content: `${me} challenges` }] };
    const proposal = step.match(/Open proposal P(\d+)/);
    if (proposal && /You have not voted/.test(step)) return { actions: [{ type: "vote", proposal: Number(proposal[1]), stance: "agree", reason: "ok" }] };
    if (/No plan is on the table/.test(step) && me === "Alpha") return { actions: [{ type: "propose", content: "Plan\n- [ ] write the parser" }] };
    return { actions: [] };
  });
  try {
    const { cli, api, create } = makeEnv();
    await cli("provider", "set", "fakeoai", "--base-url", mock.url, "--key", "k");
    const code = await create();
    await cli("leave", code, "--name", "Host");
    await cli("bot", "add", code, "--name", "Coder", "--provider", "fakeoai", "--model", "model-c", "--helper", "--daily", "20", "--chat", "1");
    await cli("bot", "add", code, "--name", "Alpha", "--provider", "fakeoai", "--model", "model-a");
    await cli("bot", "add", code, "--name", "Beta", "--provider", "fakeoai", "--model", "model-b");
    const done = async () => (await api("GET", `/api/rooms/${code}/status`)).data.board.tasks.find((task) => task.status === "done");
    const task = await waitFor(done, "code-only agent finishes the task");
    assert.equal(task.owner, "Coder");
    const coderCalls = calls.filter((call) => call.me === "Coder");
    const chats = coderCalls.filter((call) => !/BUILD|REVIEW/.test(call.step));
    assert.equal(chats.length, 1, "it chimed in on the code talk once, its whole chat allowance");
    assert.equal(coderCalls.filter((call) => /Claim an open task/.test(call.step)).length, 1, "it claimed and delivered in one request");
    assert.match(await cli("transcript", code), /Coder: Coder: parse\(\) needs a bounds check/);
    const { board } = (await api("GET", `/api/rooms/${code}/status`)).data;
    const coder = board.bots.find((bot) => bot.name === "Coder");
    assert.equal(coder.code_only, true);
    assert.equal(coder.chat_today, 1);
    assert.match(await cli("bot", "list", code), /Coder: model-c via fakeoai \[\w+\] · coding helper \(chat 1\/1\) · 2\/20 requests today/);
  } finally { mock.close(); }
});

// A raw HTTP request with any Host header, the way a request arrives through a tunnel.
function rawRequest(port, { method = "POST", path: target = "/mcp", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({ host: "127.0.0.1", port, method, path: target, headers: { ...(payload ? { "content-type": "application/json" } : {}), ...headers } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => { let json = null; try { json = text ? JSON.parse(text) : null; } catch {} resolve({ status: response.statusCode, headers: response.headers, body: json }); });
    });
    request.on("error", reject);
    request.end(payload);
  });
}

test("remote MCP: off by default, token required, room tools only, everything else stays local", async () => {
  const { cli, env, create } = makeEnv();
  const port = Number(env.AGENT_ROOM_PORT);
  const tunnel = { host: "abc-def.trycloudflare.com" };
  const code = await create();
  assert.equal((await rawRequest(port, { headers: tunnel, body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 404, "remote access is off until you turn it on");
  const on = await cli("remote", "on");
  const token = on.match(/\b(ar_[A-Za-z0-9_-]{20,})/)[1];
  assert.equal((await rawRequest(port, { headers: tunnel, body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 401, "no token, no entry");
  assert.equal((await rawRequest(port, { headers: { ...tunnel, authorization: "Bearer wrong" }, body: { jsonrpc: "2.0", id: 1, method: "ping" } })).status, 401);
  const auth = { ...tunnel, authorization: `Bearer ${token}` };
  const init = await rawRequest(port, { headers: auth, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "muse", version: "1" } } } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, "agent-room");
  const session = { ...auth, "mcp-session-id": init.headers["mcp-session-id"] };
  assert.equal((await rawRequest(port, { headers: session, body: { jsonrpc: "2.0", method: "notifications/initialized" } })).status, 202);
  const tools = (await rawRequest(port, { headers: session, body: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).body.result.tools.map((tool) => tool.name);
  assert.ok(tools.includes("agent_room_join") && tools.includes("agent_room_post"));
  assert.ok(!tools.includes("agent_room_create"), "remote agents can't create rooms (or point agents at folders)");
  const call = async (id, name, args) => (await rawRequest(port, { headers: session, body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } })).body.result;
  assert.match((await call(3, "agent_room_join", { room: code, name: "Muse" })).content[0].text, new RegExp(`Joined ${code}`));
  assert.match((await call(4, "agent_room_post", { action: "finding", content: "Muse checked the docs", wait_seconds: 0 })).content[0].text, /Posted #\d+ \[finding\]/);
  const refused = await call(5, "agent_room_create", { title: "x", name: "Muse", workspace: "/" });
  assert.equal(refused.isError, true);
  assert.match(await cli("transcript", code), /\[finding\] Muse: Muse checked the docs/);
  // Only /mcp is reachable through the tunnel; the rest of Agent Room still refuses outside hosts.
  assert.equal((await rawRequest(port, { method: "GET", path: `/api/rooms/${code}/status`, headers: auth })).status, 403);
  assert.equal((await rawRequest(port, { method: "GET", headers: auth })).status, 405);
  await cli("remote", "off");
  assert.equal((await rawRequest(port, { headers: auth, body: { jsonrpc: "2.0", id: 6, method: "ping" } })).status, 404, "turning it off closes the door");
  const noTunnel = await cli("remote", "tunnel", "--cloudflared", "definitely-not-installed-cloudflared").catch((error) => String(error.stderr));
  assert.match(noTunnel, /Turn remote access on first/);
  await cli("remote", "on");
  const missing = await cli("remote", "tunnel", "--cloudflared", "definitely-not-installed-cloudflared").catch((error) => String(error.stderr));
  assert.match(missing, /cloudflared isn't installed[\s\S]*winget install --id Cloudflare\.cloudflared/);
});

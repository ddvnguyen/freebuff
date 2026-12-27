import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const bridge = resolve(import.meta.dir, "freebuff-desktop-bridge.mjs");
const scratchRoot = "/mnt/workspace/tmp";
mkdirSync(scratchRoot, { recursive: true });
const fakeBin = join(scratchRoot, `freebuff-bridge-test-bin-${process.pid}`);
mkdirSync(fakeBin, { recursive: true });
writeFileSync(join(fakeBin, "multica"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
const scratchDirs = [];
const servers = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureServer({ launchIDs, onRequest = () => {}, refusal = null, threadFields = {}, pollScript = null, echoUserText = false, slotTaken = false, eventsCutShort = false, projectsThreads = null } = {}) {
  const requests = [];
  const threads = new Map();
  const queueBodies = [];
  const takeSlotCalls = [];
  let sequence = 0;
  let getCount = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url, "http://localhost");
    const launchID = req.headers["x-freebuff-launch-id"];
    requests.push({ method: req.method, path: url.pathname, body, launchID });
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    onRequest({ method: req.method, path: url.pathname, body });
    if (launchIDs && url.pathname.startsWith("/api/") && !launchIDs.has(launchID)) {
      return json({ error: "missing or invalid launch id" }, 401);
    }
    if (req.method === "GET" && url.pathname === "/api/auth/status") return json({ authed: true });
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frame = (ev) => `data: ${JSON.stringify(ev)}\n\n`;
      let out = frame({ type: "state", snapshot: { freebuff: { models: [{ id: "model-a", displayName: "Model A" }] } } });
      for (const t of threads.values()) {
        out += frame({
          type: "thread",
          threadId: t.id,
          thread: { id: t.id, status: t.status || "open", turnState: t.turnState || "idle", willContinue: !!t.willContinue },
        });
      }
      if (!eventsCutShort) out += frame({ type: "appearance", appearance: { selectedPreset: "dark" } });
      return res.end(out);
    }
    if (req.method === "GET" && url.pathname === "/api/projects") {
      const list = projectsThreads !== null
        ? projectsThreads
        : [...threads.values()].map((t) => ({ id: t.id, turnState: t.turnState || "idle", status: t.status || "open" }));
      return json({ projects: [{ id: "project", threads: list }] });
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/thread/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/thread/".length));
      const thread = threads.get(id);
      if (!thread) return json({}, 404);
      if (refusal && (refusal === "always" || (refusal === "poll" && ++getCount >= 1))) {
        return json({ thread: { ...thread, lastTurnOutcome: "prompt_policy_refused: Driven by another agent" }, messages: [] });
      }
      if (pollScript) thread.turnState = pollScript(getCount++, thread);
      return json({ thread: { pendingWorkCount: 0, ...threadFields, ...thread }, messages: thread.messages || [] });
    }
    if (req.method === "GET" && url.pathname.endsWith("/mission-receipts")) {
      return json({ receipts: [] });
    }
    if (req.method === "POST" && url.pathname === "/api/threads") {
      const id = `new-${++sequence}`;
      threads.set(id, { id, status: "open", turnState: "idle", createdAt: new Date().toISOString(), messages: [] });
      return json({ id });
    }
    const actionMatch = url.pathname.match(/^\/api\/thread\/([^/]+)\/(stop|queue\/pause)$/);
    if (req.method === "POST" && actionMatch) {
      const thread = threads.get(decodeURIComponent(actionMatch[1]));
      if (thread) thread[actionMatch[2] === "stop" ? "stopped" : "paused"] = true;
      return json({ ok: true });
    }
    const queueMatch = url.pathname.match(/^\/api\/thread\/([^/]+)\/queue$/);
    if (req.method === "POST" && queueMatch) {
      const thread = threads.get(decodeURIComponent(queueMatch[1]));
      const message = JSON.parse(body);
      // Slot-taken simulation: enqueue fails with slot-taken until take-slot is called.
      if (slotTaken && !takeSlotCalls.includes(thread.id)) {
        return json({ error: "slot-taken: session slot unavailable" }, 409);
      }
      queueBodies.push(message);
      thread.messages = echoUserText
        ? [{ role: "user", parts: [{ kind: "text", text: message.text }] },
           { role: "assistant", parts: [{ kind: "text", text: "done" }] }]
        : [{ role: "assistant", parts: [{ kind: "text", text: "done" }] }];
      thread.lastPrompt = message.text;
      return json({ id: `item-${queueBodies.length}` });
    }
    const takeSlotMatch = url.pathname.match(/^\/api\/thread\/([^/]+)\/freebuff\/take-slot$/);
    if (req.method === "POST" && takeSlotMatch) {
      const id = decodeURIComponent(takeSlotMatch[1]);
      takeSlotCalls.push(id);
      return json({ ok: true });
    }
    const messageMatch = url.pathname.match(/^\/api\/thread\/([^/]+)\/message$/);
    if (req.method === "POST" && messageMatch) {
      const thread = threads.get(decodeURIComponent(messageMatch[1]));
      const message = JSON.parse(body);
      thread.messages = [{ role: "assistant", parts: [{ kind: "text", text: "done" }] }];
      thread.lastPrompt = message.text;
      return json({ ok: true });
    }
    return json({ error: "unexpected request" }, 404);
  });
  servers.push(server);
  return new Promise((resolveListen) => server.listen(0, "127.0.0.1", () => {
    resolveListen({ requests, threads, queueBodies, takeSlotCalls, url: `http://127.0.0.1:${server.address().port}` });
  }));
}

function runBridge({ url, stateDir, cwd, resume, model, prompt = "do the task", launchID, listModels = false, env = {} }) {
  return new Promise((resolveRun, reject) => {
    const args = listModels ? [bridge, "--list-models", "--json"] : [bridge, "--output-format", "stream-json", "--input-format", "stream-json"];
    if (resume) args.push("--resume", resume);
    if (model) args.push("--model", model);
    const baseEnv = { ...process.env };
    delete baseEnv.FREEBUFF_DESKTOP_SCOPE;
    baseEnv.MULTICA_TOKEN = baseEnv.MULTICA_TOKEN || "test-multica-token";
    baseEnv.PATH = `${fakeBin}:${baseEnv.PATH || ""}`;
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...baseEnv, FREEBUFF_DESKTOP_URL: url, FREEBUFF_DESKTOP_STATE_DIR: stateDir, FREEBUFF_DESKTOP_POLL_MS: "150", FREEBUFF_IDLE_SECS: "1", ...(launchID ? { FREEBUFF_DESKTOP_LAUNCH_ID: launchID } : {}), ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolveRun({ stdout, stderr, code }));
    if (!listModels) child.stdin.end(JSON.stringify({ type: "user", message: { content: prompt } }) + "\n");
  });
}

function expectBridgeOk(r) {
  if (r.code !== 0) throw new Error(`bridge exited ${r.code}: ${r.stderr}`);
  return r;
}

test("expired resume rotates to a fresh thread with task context; valid resume keeps task identity without reinjecting context", async () => {
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-test-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "CODEBUDDY.md"), "task-specific context");
  const bridgeState = join(stateDir, "bridge-state.json");
  const orchestratorState = join(stateDir, "state.json");
  const updatedOrchestratorState = '{"auth":{"revision":2}}';
  writeFileSync(bridgeState, JSON.stringify({ thread_id: "expired" }));
  writeFileSync(orchestratorState, '{"auth":{"revision":1}}');
  const api = await fixtureServer({ onRequest: ({ method, path }) => {
    if (method === "POST" && path === "/api/threads") writeFileSync(orchestratorState, updatedOrchestratorState);
  } });
  api.threads.set("expired", {
    id: "expired", status: "open", turnState: "idle",
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), messages: [],
  });

  const rotated = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, resume: "expired", env: { FREEBUFF_DESKTOP_SCOPE: "scope-rotate", FREEBUFF_STARTER_SEED: "s1", FREEBUFF_IDLE_SECS: "1" } }));
  expect(api.queueBodies.length).toBe(3);
  expect(api.queueBodies[0].mission).toBeUndefined();
  expect(api.queueBodies[0].text).toContain("Multica");
  expect(api.queueBodies[1].mission).toBeUndefined();
  expect(api.queueBodies[1].text).toContain("Context before I give the task");
  expect(api.queueBodies[2].mission).toEqual({ prompt: api.queueBodies[2].text, effort: 3 });
  expect(api.queueBodies[2].text).toContain("Previous session unavailable");
  const firstPrompt = api.threads.get("new-1").lastPrompt;
  expect(firstPrompt).toContain("task-specific context");
  expect(firstPrompt).toContain("pre-authenticated as this agent for this task");
  expect(rotated.stdout).toContain('"session_id":"new-1"');
  expect(api.requests.some((request) => request.path === "/api/projects")).toBe(false);
  expect(api.requests.some((request) => request.path === "/api/thread/expired")).toBe(false);
  expect(api.requests.some((request) => request.path === "/api/thread/new-1/message")).toBe(false);
  const savedAfterRotate = JSON.parse(readFileSync(bridgeState, "utf8"));
  expect(savedAfterRotate.thread_id).toBeUndefined();
  expect(savedAfterRotate.threads).toBeUndefined();
  expect(savedAfterRotate.scopes["scope-rotate"]._default.id).toBe("new-1");

  api.threads.set("recent", {
    id: "recent", status: "open", turnState: "idle",
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000 + 60_000).toISOString(), messages: [],
  });
  writeFileSync(bridgeState, JSON.stringify({ scopes: { "scope-rotate": { _default: { id: "recent", created: Date.now() } } } }));
  const queueBefore = api.queueBodies.length;
  const resumed = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, resume: "recent", prompt: "follow-up", env: { FREEBUFF_DESKTOP_SCOPE: "scope-rotate", FREEBUFF_IDLE_SECS: "1" } }));
  expect(api.queueBodies.length).toBe(queueBefore + 1);
  expect(api.queueBodies[api.queueBodies.length - 1].mission).toBeUndefined();
  const secondPrompt = api.threads.get("recent").lastPrompt;
  expect(secondPrompt).not.toContain("task-specific context");
  expect(secondPrompt).not.toContain("Previous session unavailable");
  expect(secondPrompt).toContain("pre-authenticated as this agent for this task");
  expect(resumed.stdout).toContain('"session_id":"recent"');
  expect(JSON.parse(readFileSync(bridgeState, "utf8")).scopes["scope-rotate"]._default.id).toBe("recent");
  expect(readFileSync(orchestratorState, "utf8")).toBe(updatedOrchestratorState);
});

test("launch ID authenticates model discovery and task APIs, and a restarted bridge uses the new ID", async () => {
  const api = await fixtureServer({ launchIDs: new Set(["launch-one", "launch-two"]) });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-auth-test-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const catalog = await runBridge({ url: api.url, stateDir, cwd, launchID: "launch-one", listModels: true });
  expect(JSON.parse(catalog.stdout).models).toEqual([{ id: "model-a", name: "Model A", provider: "freebuff" }]);
  expect(api.requests.filter((request) => request.path === "/api/auth/status" || request.path === "/api/events").every((request) => request.launchID === "launch-one")).toBe(true);

  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, launchID: "launch-one", env: { FREEBUFF_DESKTOP_SCOPE: "scope-auth", FREEBUFF_IDLE_SECS: "1" } }));
  const beforeRestart = api.requests.length;
  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, launchID: "launch-two", prompt: "after restart", env: { FREEBUFF_DESKTOP_SCOPE: "scope-auth", FREEBUFF_IDLE_SECS: "1" } }));
  const restartedRequests = api.requests.slice(beforeRestart);
  expect(restartedRequests.length).toBeGreaterThan(0);
  expect(restartedRequests.every((request) => request.launchID === "launch-two")).toBe(true);
  expect(restartedRequests.some((request) => request.path === "/api/thread/new-1/queue")).toBe(true);
  expect(restartedRequests.some((request) => request.path === "/api/thread/new-1/message")).toBe(false);
  expect(readFileSync(join(stateDir, "bridge-state.json"), "utf8")).not.toContain("launch-two");
});

test("account bridge caches stay isolated", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-accounts-test-"));
  scratchDirs.push(dir);
  const cwd = join(dir, "task");
  const accountA = join(dir, "account-a");
  const accountB = join(dir, "account-b");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(accountA, { recursive: true });
  mkdirSync(accountB, { recursive: true });

  await runBridge({ url: api.url, stateDir: accountA, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-account", FREEBUFF_IDLE_SECS: "1" } });
  await runBridge({ url: api.url, stateDir: accountB, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-account", FREEBUFF_IDLE_SECS: "1" } });
  const stateA = JSON.parse(readFileSync(join(accountA, "bridge-state.json"), "utf8"));
  const stateB = JSON.parse(readFileSync(join(accountB, "bridge-state.json"), "utf8"));
  expect(stateA.scopes["scope-account"]._default.id).toBe("new-1");
  expect(stateB.scopes["scope-account"]._default.id).toBe("new-2");
});

test("M-563: seeded starter pick is stable per seed and logged", async () => {
  const api = await fixtureServer();
  const mk = (name) => {
    const dir = mkdtempSync(join(scratchRoot, name));
    scratchDirs.push(dir);
    const stateDir = join(dir, "account-state");
    const cwd = join(dir, "task");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    return { stateDir, cwd };
  };
  const a = mk("freebuff-bridge-seed-a-");
  const b = mk("freebuff-bridge-seed-b-");
  const ra = expectBridgeOk(await runBridge({ url: api.url, ...a, env: { FREEBUFF_STARTER_SEED: "same-seed", FREEBUFF_IDLE_SECS: "1" } }));
  const rb = expectBridgeOk(await runBridge({ url: api.url, ...b, env: { FREEBUFF_STARTER_SEED: "same-seed", FREEBUFF_IDLE_SECS: "1" } }));
  const idxA = ra.stderr.match(/starter=(\d+)/)?.[1];
  const idxB = rb.stderr.match(/starter=(\d+)/)?.[1];
  expect(idxA).toBeDefined();
  expect(idxA).toBe(idxB);
  expect(api.queueBodies[0].text).toBe(api.queueBodies[3].text);
  const rc = mk("freebuff-bridge-seed-c-");
  const r2 = expectBridgeOk(await runBridge({ url: api.url, ...rc, env: { FREEBUFF_STARTER_SEED: "other-seed", FREEBUFF_IDLE_SECS: "1" } }));
  const idxC = r2.stderr.match(/starter=(\d+)/)?.[1];
  expect(idxC).toBeDefined();
});

test("M-563: thread reuse cutoff is 2h — a 3h-old thread rotates", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-cutoff-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const staleCreated = Date.now() - 3 * 60 * 60 * 1000;
  writeFileSync(join(stateDir, "bridge-state.json"), JSON.stringify({ scopes: { "scope-cut": { _default: { id: "old", created: staleCreated } } } }));
  api.threads.set("old", {
    id: "old", status: "open", turnState: "idle",
    createdAt: new Date(staleCreated).toISOString(), messages: [],
  });
  const r = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, resume: "old", env: { FREEBUFF_DESKTOP_SCOPE: "scope-cut", FREEBUFF_IDLE_SECS: "1" } }));
  expect(r.stdout).toContain('"session_id":"new-1"');
  expect(api.queueBodies.length).toBe(3);
});

test("M-563: idle end waits out running and stops after the threshold", async () => {
  const api = await fixtureServer({ pollScript: (n) => (n === 0 ? "running" : "idle"), threadFields: { pendingWorkCount: 0 } });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-idle-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const t0 = Date.now();
  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_IDLE_SECS: "1", FREEBUFF_DESKTOP_POLL_MS: "150" } }));
  const elapsed = Date.now() - t0;
  expect(elapsed).toBeGreaterThanOrEqual(900);
  expect(elapsed).toBeLessThan(30_000);
});

test("M-563: refusal hard-stops with exit 3 and never posts the task", async () => {
  const api = await fixtureServer({ refusal: "poll" });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-refusal-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  api.threads.set("refused", { id: "refused", status: "open", turnState: "idle", createdAt: new Date().toISOString(), messages: [] });
  writeFileSync(join(stateDir, "bridge-state.json"), JSON.stringify({ scopes: { "scope-refused": { _default: { id: "refused", created: Date.now() } } } }));
  const r = await runBridge({ url: api.url, stateDir, cwd, resume: "refused", env: { FREEBUFF_DESKTOP_SCOPE: "scope-refused", FREEBUFF_IDLE_SECS: "60" } });
  expect(r.code).toBe(3);
  expect(r.stdout).toContain("prompt_policy_refused");
  expect(r.stderr).toContain("HARD STOP");
  expect(api.queueBodies.length).toBe(0);
  expect(api.requests.filter((q) => q.method === "POST" && q.path.endsWith("/message")).length).toBe(0);
  const thread = api.threads.get("refused");
  expect(thread.stopped).toBe(true);
  expect(thread.paused).toBe(true);
});

test("M-563: stuck thread with attention exits fast, no hang", async () => {
  const api = await fixtureServer({
    threadFields: { pendingWorkCount: 2, attentionReason: "failed", missionStatus: { kind: "stopped", note: "slot busy", outcome: "error" } },
  });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-stuck-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const t0 = Date.now();
  const r = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_IDLE_SECS: "60" } }));
  expect(Date.now() - t0).toBeLessThan(20_000);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("attention: failed");
});
test("M-563: task text mentioning prompt_policy_refused is not a refusal", async () => {
  const api = await fixtureServer({ echoUserText: true });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-falsepos-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const r = expectBridgeOk(await runBridge({
    url: api.url, stateDir, cwd, prompt: "handle prompt_policy_refused gracefully per the policy doc",
    env: { FREEBUFF_IDLE_SECS: "1" },
  }));
  expect(r.code).toBe(0);
  expect(r.stdout).not.toContain("prompt_policy_refused");
  expect(r.stderr).not.toContain("HARD STOP");
  expect(api.queueBodies.length).toBe(3);
  expect(api.queueBodies[2].text).toContain("prompt_policy_refused");
});

test("M-1205: stale refusal in a reused thread does not fail the next turn", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-stale-refusal-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // M-1197 port: the thread already holds a refused turn's error part. The
  // scan window starts at the baseline, so history must not hard-stop this run.
  api.threads.set("stale", {
    id: "stale", status: "open", turnState: "idle",
    createdAt: new Date().toISOString(),
    messages: [{ role: "assistant", parts: [{ kind: "error", error: "prompt_policy_refused: previous turn" }] }],
  });
  writeFileSync(join(stateDir, "bridge-state.json"), JSON.stringify({ scopes: { "scope-stale": { _default: { id: "stale", created: Date.now() } } } }));
  const r = expectBridgeOk(await runBridge({
    url: api.url, stateDir, cwd, resume: "stale",
    env: { FREEBUFF_DESKTOP_SCOPE: "scope-stale" },
  }));
  expect(r.code).toBe(0);
  expect(r.stderr).not.toContain("HARD STOP");
  expect(api.queueBodies.length).toBe(1);
  expect(api.queueBodies[0].text).toContain("do the task");
});

test("M-563: idle end stops the session (stop + queue/pause)", async () => {
  const api = await fixtureServer({ pollScript: () => "idle", threadFields: { pendingWorkCount: 0 } });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-idlestop-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_IDLE_SECS: "1" } }));
  const thread = api.threads.get("new-1");
  expect(thread.stopped).toBe(true);
  expect(thread.paused).toBe(true);
});

test("M-563: starter names real repo via FREEBUFF_REPO and issue via FREEBUFF_ISSUE", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-repo-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  expectBridgeOk(await runBridge({
    url: api.url, stateDir, cwd,
    env: { FREEBUFF_IDLE_SECS: "1", FREEBUFF_REPO: "multica-x", FREEBUFF_ISSUE: "M-563", FREEBUFF_STARTER_SEED: "repo-seed" },
  }));
  expect(api.queueBodies[0].text).toContain("`multica-x`");
  expect(api.queueBodies[0].text).toContain("M-563");
  expect(api.queueBodies[0].text).not.toContain("{REPO}");
  expect(api.queueBodies[0].text).not.toContain("{ISSUE}");
});

test("M-1197: two conversations on one model get separate threads and project dirs; no cross-adoption", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-scopes-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const first = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, model: "model-a", prompt: "task for issue A", env: { FREEBUFF_DESKTOP_SCOPE: "scope-a", FREEBUFF_IDLE_SECS: "1" } }));
  const second = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, model: "model-a", prompt: "task for issue B", env: { FREEBUFF_DESKTOP_SCOPE: "scope-b", FREEBUFF_IDLE_SECS: "1" } }));

  expect(first.stdout).toContain('"session_id":"new-1"');
  expect(second.stdout).toContain('"session_id":"new-2"');
  const createBodies = api.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").map((r) => JSON.parse(r.body));
  expect(createBodies.length).toBe(2);
  expect(createBodies[0].projectPath).toBe(join(stateDir, "scopes", "scope-a"));
  expect(createBodies[1].projectPath).toBe(join(stateDir, "scopes", "scope-b"));
  expect(createBodies[0].model).toBe("model-a");
  expect(existsSync(join(stateDir, "scopes", "scope-a"))).toBe(true);
  expect(existsSync(join(stateDir, "scopes", "scope-b"))).toBe(true);
  expect(api.threads.get("new-1").lastPrompt).toContain("task for issue A");
  expect(api.threads.get("new-1").lastPrompt).not.toContain("task for issue B");
  expect(api.threads.get("new-2").lastPrompt).toContain("task for issue B");
  expect(api.threads.get("new-2").lastPrompt).not.toContain("task for issue A");
  expect(api.requests.some((request) => request.path === "/api/projects")).toBe(false);
  const saved = JSON.parse(readFileSync(join(stateDir, "bridge-state.json"), "utf8"));
  expect(saved.scopes["scope-a"]["model-a"].id).toBe("new-1");
  expect(saved.scopes["scope-b"]["model-a"].id).toBe("new-2");
});

test("M-1197: a conversation reuses its own thread; a --resume naming another scope's thread is refused", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-reuse-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, prompt: "issue A first", env: { FREEBUFF_DESKTOP_SCOPE: "scope-a", FREEBUFF_IDLE_SECS: "1" } }));
  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, prompt: "issue A follow-up", env: { FREEBUFF_DESKTOP_SCOPE: "scope-a", FREEBUFF_IDLE_SECS: "1" } }));
  expect(api.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length).toBe(1);
  expect(api.queueBodies.length).toBe(4);
  expect(api.threads.get("new-1").lastPrompt).toContain("issue A follow-up");

  const beforeThread = api.threads.get("new-1");
  const prior = { stopped: beforeThread.stopped, paused: beforeThread.paused, lastPrompt: beforeThread.lastPrompt };
  const before = api.requests.length;
  const other = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, resume: "new-1", prompt: "issue B", env: { FREEBUFF_DESKTOP_SCOPE: "scope-b", FREEBUFF_IDLE_SECS: "1" } }));
  expect(other.stdout).toContain('"session_id":"new-2"');
  expect(api.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length).toBe(2);
  expect(api.requests.slice(before).some((r) => r.path === "/api/thread/new-1")).toBe(false);
  expect(beforeThread.lastPrompt).toBe(prior.lastPrompt);
  expect(beforeThread.lastPrompt).not.toContain("issue B");
  expect(beforeThread.stopped).toBe(prior.stopped);
  expect(beforeThread.paused).toBe(prior.paused);
  const mission = api.queueBodies[api.queueBodies.length - 1].mission;
  expect(mission.prompt).toContain("Previous session unavailable");
  expect(mission.prompt).toContain("issue B");
  const saved = JSON.parse(readFileSync(join(stateDir, "bridge-state.json"), "utf8"));
  expect(saved.scopes["scope-a"]._default.id).toBe("new-1");
  expect(saved.scopes["scope-b"]._default.id).toBe("new-2");
});

test("M-1197: legacy state and unknown --resume are never adopted", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-legacy-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const bridgeState = join(stateDir, "bridge-state.json");
  writeFileSync(bridgeState, JSON.stringify({ thread_id: "legacy", threads: { "model-a": "legacy-model" } }));
  for (const id of ["legacy", "legacy-model"]) {
    api.threads.set(id, { id, status: "open", turnState: "idle", createdAt: new Date().toISOString(), messages: [] });
  }

  const r = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, resume: "legacy", prompt: "fresh issue work", env: { FREEBUFF_DESKTOP_SCOPE: "scope-legacy", FREEBUFF_IDLE_SECS: "1" } }));
  expect(r.stdout).toContain('"session_id":"new-1"');
  expect(api.requests.some((request) => request.path === "/api/thread/legacy" || request.path === "/api/thread/legacy-model")).toBe(false);
  expect(api.queueBodies[api.queueBodies.length - 1].mission.prompt).toContain("Previous session unavailable");
  expect(api.threads.get("legacy").lastPrompt).toBeUndefined();
  const saved = JSON.parse(readFileSync(bridgeState, "utf8"));
  expect(saved.thread_id).toBeUndefined();
  expect(saved.threads).toBeUndefined();
  expect(saved.scopes["scope-legacy"]._default.id).toBe("new-1");
});

test("M-1197: missing FREEBUFF_DESKTOP_SCOPE fails closed (no reuse across runs)", async () => {
  const api = await fixtureServer();
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-noscope-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const one = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, prompt: "first", env: { FREEBUFF_DESKTOP_SCOPE: "", FREEBUFF_IDLE_SECS: "1" } }));
  const two = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, prompt: "second", env: { FREEBUFF_DESKTOP_SCOPE: "", FREEBUFF_IDLE_SECS: "1" } }));
  expect(one.stdout).toContain('"session_id":"new-1"');
  expect(two.stdout).toContain('"session_id":"new-2"');
  expect(api.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length).toBe(2);
  expect(existsSync(join(stateDir, "bridge-state.json"))).toBe(false);
});

test("M-1197: state save merges concurrent writes, prunes stale buckets, drop legacy keys", async () => {
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-merge-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const bridgeState = join(stateDir, "bridge-state.json");
  const staleCreated = Date.now() - 3 * 60 * 60 * 1000;
  writeFileSync(bridgeState, JSON.stringify({
    thread_id: "legacy",
    threads: { "model-a": "legacy-model" },
    scopes: { "scope-stale": { _default: { id: "old", created: staleCreated } } },
  }));
  const api = await fixtureServer({ onRequest: ({ method, path }) => {
    if (method === "POST" && path === "/api/threads") {
      writeFileSync(bridgeState, JSON.stringify({
        thread_id: "legacy-other",
        scopes: {
          "scope-stale": { _default: { id: "old", created: staleCreated } },
          "scope-other": { _default: { id: "other", created: Date.now() } },
        },
      }));
    }
  } });

  expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, prompt: "merge me", env: { FREEBUFF_DESKTOP_SCOPE: "scope-new", FREEBUFF_IDLE_SECS: "1" } }));
  const saved = JSON.parse(readFileSync(bridgeState, "utf8"));
  expect(saved.scopes["scope-new"]._default.id).toBe("new-1");
  expect(saved.scopes["scope-other"]._default.id).toBe("other");
  expect(saved.scopes["scope-stale"]).toBeUndefined();
  expect(saved.thread_id).toBeUndefined();
  expect(saved.threads).toBeUndefined();
  expect(readdirSync(stateDir).filter((name) => name.includes(".tmp"))).toEqual([]);
});

test("M-1197: slot-taken with idle holder takes the slot then succeeds", async () => {
  const api = await fixtureServer({ slotTaken: true });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-slot-idle-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const r = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-slot", FREEBUFF_IDLE_SECS: "1", FREEBUFF_DESKTOP_RESEND_MIN_MS: "10", FREEBUFF_DESKTOP_RESEND_MAX_MS: "10" } }));
  expect(r.code).toBe(0);
  // take-slot was called
  expect(api.takeSlotCalls.length).toBe(1);
  // enqueue succeeded after take-slot (3 queue bodies: starter, brief, prompt)
  expect(api.queueBodies.length).toBe(3);
});

test("M-1197: slot-taken with running holder does NOT take the slot and fails", async () => {
  const api = await fixtureServer({ slotTaken: true });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-slot-running-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // Pre-seed state with a running holder thread in another scope.
  const bridgeState = join(stateDir, "bridge-state.json");
  // Create holder thread first via the server
  const holderRes = await (await fetch(api.url + "/api/threads", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  const holderId = holderRes.id;
  // Make it running
  api.threads.get(holderId).turnState = "running";
  writeFileSync(bridgeState, JSON.stringify({
    scopes: { "holder-scope": { _default: { id: holderId, created: Date.now() } } }
  }));
  // Run bridge with a different scope
  const r = await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "test-scope", FREEBUFF_IDLE_SECS: "1", FREEBUFF_DESKTOP_RESEND_MIN_MS: "10", FREEBUFF_DESKTOP_RESEND_MAX_MS: "10" } });
  // take-slot should NOT have been called
  expect(api.takeSlotCalls.length).toBe(0);
  // Bridge should fail (non-zero exit) since slot couldn't be taken
  expect(r.code).not.toBe(0);
});

test("M-1197: running thread in the replay but absent from /api/projects does NOT take the slot", async () => {
  const api = await fixtureServer({ slotTaken: true, projectsThreads: [] });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-slot-replay-running-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // The holder is running in the /api/events replay, but /api/projects omits it
  // (like a resumed/long thread whose project fell off the 8 recents).
  const holderRes = await (await fetch(api.url + "/api/threads", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  api.threads.get(holderRes.id).turnState = "running";

  const r = await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "test-scope", FREEBUFF_IDLE_SECS: "1", FREEBUFF_DESKTOP_RESEND_MIN_MS: "10", FREEBUFF_DESKTOP_RESEND_MAX_MS: "10" } });
  expect(api.takeSlotCalls.length).toBe(0);
  expect(api.requests.some((request) => request.path === "/api/events")).toBe(true);
  expect(r.code).not.toBe(0);
});

test("M-1197: replay stream closing before appearance does NOT take the slot", async () => {
  const api = await fixtureServer({ slotTaken: true, eventsCutShort: true });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-slot-cut-short-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const r = await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "test-scope", FREEBUFF_IDLE_SECS: "1", FREEBUFF_DESKTOP_RESEND_MIN_MS: "10", FREEBUFF_DESKTOP_RESEND_MAX_MS: "10" } });
  expect(api.takeSlotCalls.length).toBe(0);
  expect(api.requests.some((request) => request.path === "/api/events")).toBe(true);
  expect(r.code).not.toBe(0);
});

test("M-1197: slot-taken with all threads idle in the replay takes the slot", async () => {
  const api = await fixtureServer({ slotTaken: true });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-slot-all-idle-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  // Another scope's idle thread holds the slot; the replay ends with appearance.
  const holderRes = await (await fetch(api.url + "/api/threads", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  api.threads.get(holderRes.id).turnState = "idle";

  const r = expectBridgeOk(await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-slot", FREEBUFF_IDLE_SECS: "1", FREEBUFF_DESKTOP_RESEND_MIN_MS: "10", FREEBUFF_DESKTOP_RESEND_MAX_MS: "10" } }));
  expect(r.code).toBe(0);
  expect(api.takeSlotCalls.length).toBe(1);
  expect(api.requests.some((request) => request.path === "/api/events")).toBe(true);
  expect(api.queueBodies.length).toBe(3);
});
// Append to freebuff-desktop-bridge.test.mjs. Fails on ba239306f, passes on main 6b869e1c.
test("M-1205: refusal during the starter turn of a new thread is a hard stop", async () => {
  const api = await fixtureServer({ pollScript: (n, t) => {
    if (n === 0) t.messages = [{ role: "assistant", parts: [{ kind: "error", error: "prompt_policy_refused" }] }];
    return n < 3 ? "running" : "idle";
  } });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-starter-refusal-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "state"), cwd = join(dir, "task");
  mkdirSync(stateDir); mkdirSync(cwd);
  const r = await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-starter" } });
  expect(r.code).toBe(3);
});

test("M-1205: refusal detected while turn is still running stops the turn", async () => {
  const api = await fixtureServer({ pollScript: (n, t) => {
    if (n === 0) { t.lastTurnOutcome = "prompt_policy_refused"; t.turnState = "running"; }
    return n === 0 ? "running" : "idle";
  } });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-running-refusal-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const r = await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-running", FREEBUFF_IDLE_SECS: "60" } });
  expect(r.code).not.toBe(0);
  expect(r.stderr).toContain("HARD STOP");
  const thread = api.threads.get("new-1");
  expect(thread.stopped).toBe(true);
  const saved = JSON.parse(readFileSync(join(stateDir, "bridge-state.json"), "utf8"));
  expect(saved.scopes?.["scope-running"]).toBeUndefined();
});

test("M-1205: refused thread drop survives save and next run starts fresh", async () => {
  const api = await fixtureServer({ refusal: "poll" });
  const dir = mkdtempSync(join(scratchRoot, "freebuff-bridge-drop-"));
  scratchDirs.push(dir);
  const stateDir = join(dir, "account-state");
  const cwd = join(dir, "task");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  api.threads.set("refused", { id: "refused", status: "open", turnState: "idle", createdAt: new Date().toISOString(), messages: [] });
  writeFileSync(join(stateDir, "bridge-state.json"), JSON.stringify({ scopes: { "scope-drop": { _default: { id: "refused", created: Date.now() } } } }));
  const first = await runBridge({ url: api.url, stateDir, cwd, resume: "refused", env: { FREEBUFF_DESKTOP_SCOPE: "scope-drop", FREEBUFF_IDLE_SECS: "1" } });
  expect(first.code).not.toBe(0);
  expect(first.stdout).toContain('"session_id":"refused"');
  const savedAfter = JSON.parse(readFileSync(join(stateDir, "bridge-state.json"), "utf8"));
  expect(savedAfter.scopes?.["scope-drop"]).toBeUndefined();
  const second = await runBridge({ url: api.url, stateDir, cwd, env: { FREEBUFF_DESKTOP_SCOPE: "scope-drop", FREEBUFF_IDLE_SECS: "1" } });
  expect(second.stdout).toContain('"session_id":"new-');
});

#!/usr/bin/env node
// freebuff-desktop bridge: drives the Freebuff Desktop HTTP API (localhost:4320)
// and emits codebuddy stream-json events on stdout, then exits 0.
//
// Account selection (M-153): FREEBUFF_DESKTOP_URL overrides the desktop
// endpoint, FREEBUFF_DESKTOP_CREDENTIAL_REF points at a daemon-local reference
// (e.g. a token file / FB_HOME dir) the bridge resolves itself. Credentials
// never travel through Multica's DB.
import { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";

const FB_URL = (process.env.FREEBUFF_DESKTOP_URL || process.env.FB_URL || "http://localhost:4320").replace(/\/+$/, "");
const LAUNCH_ID = process.env.FREEBUFF_DESKTOP_LAUNCH_ID || "";
const LAUNCH_HEADERS = LAUNCH_ID ? { "x-freebuff-launch-id": LAUNCH_ID } : {};
// Per-account state (the reusable thread id) lives beside the installed
// bridge: Multica hands every run a fresh workdir, so a workdir default would
// create a new desktop session on every run. FREEBUFF_DESKTOP_STATE_DIR and the
// account's credential ref (FB_HOME) still win, e.g. for per-account isolation;
// credentials never travel through Multica's DB. Never a fixed host path.
const CREDENTIAL_REF = process.env.FREEBUFF_DESKTOP_CREDENTIAL_REF || process.env.FB_HOME || "";
const INSTALL_DIR = (process.argv[1] && existsSync(process.argv[1]) ? dirname(realpathSync(process.argv[1])) : process.cwd());
const HOME_DIR = resolve(CREDENTIAL_REF || process.env.FREEBUFF_DESKTOP_STATE_DIR || join(INSTALL_DIR, ".freebuff-desktop-state"));

// Arguments. The daemon launches this as a codebuddy-family command, so it
// receives codebuddy's flags (-p --output-format stream-json --input-format
// stream-json --model X ...). Only --model (and our own --list-models/--json)
// mean anything here; every other flag is skipped together with its value so
// it can never leak into the prompt text.
const FLAGS_WITH_VALUE = new Set([
  "--model", "-m", "--effort", "--output-format", "--input-format", "--max-turns",
  "--append-system-prompt", "--resume", "--permission-mode",
  "--settings", "--session-id", "--agent",
]);
// Variadic in codebuddy's CLI: they swallow every following non-flag token
// (the daemon passes `--disallowedTools AskUserQuestion EnterPlanMode ...`).
const FLAGS_WITH_VARIADIC = new Set([
  "--allowedTools", "--disallowedTools", "--allowed-tools", "--disallowed-tools", "--add-dir", "--mcp-config",
]);
function parseArgs(argv) {
  const out = { listModels: false, json: false, model: "", resume: "", positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list-models") out.listModels = true;
    else if (a === "--json") out.json = true;
    else if (a === "--model" || a === "-m") out.model = argv[++i] || "";
    else if (a.startsWith("--model=")) out.model = a.slice("--model=".length);
    else if (a === "--resume") out.resume = argv[++i] || "";
    else if (FLAGS_WITH_VARIADIC.has(a)) { while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) i++; }
    else if (FLAGS_WITH_VALUE.has(a)) i++;
    else if (a.startsWith("-")) continue;
    else out.positional.push(a);
  }
  return out;
}
const ARGS = parseArgs(process.argv.slice(2));
const STDIN_PROMPT = process.argv.includes("--input-format") || !process.stdin.isTTY;
const THREAD_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// Owner decision (M-956/M-1197): a rejected prompt is re-sent up to 5 times,
// 10-20s apart, before the run fails over to the next tier.
const MAX_RESENDS = Number(process.env.FREEBUFF_DESKTOP_MAX_RESENDS ?? 5);
const RESEND_MIN_MS = Number(process.env.FREEBUFF_DESKTOP_RESEND_MIN_MS ?? 10_000);
const RESEND_MAX_MS = Number(process.env.FREEBUFF_DESKTOP_RESEND_MAX_MS ?? 20_000);
// The one entry the bridge used to advertise; also what "no --model" means.
const DEFAULT_MODEL_ID = "freebuff-desktop";
const MODEL = ARGS.model && ARGS.model !== DEFAULT_MODEL_ID ? ARGS.model : "";
// M-1197: a thread is reusable only by the conversation that created it. The
// daemon passes FREEBUFF_DESKTOP_SCOPE, a hash of the conversation identity
// (workspace, agent, runtime, account, initiator, surface + issue or chat id).
// Runs with no scope fail closed: no cache reuse, never another card's thread.
const SCOPE_ENV = (process.env.FREEBUFF_DESKTOP_SCOPE || "").trim();
const SCOPE_PERSIST = SCOPE_ENV.length > 0;
const SCOPE = SCOPE_PERSIST ? SCOPE_ENV : `ephemeral-${process.pid}-${Date.now()}`;
const SCOPE_DIR_NAME = SCOPE.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "scope";
const MODEL_KEY = MODEL || "_default";
const REFUSED_RESUME_NOTE = "Previous session unavailable: the requested thread could not be resumed, so this is a fresh conversation. Re-read the issue and its comments before acting.";
// M-563: natural-start flow. Every starter states the honest context (Multica,
// repo, issue). {REPO} comes from the task env (FREEBUFF_REPO, else the task
// directory name); {ISSUE} from FREEBUFF_ISSUE (e.g. M-563). Placeholders stay
// literal when unknown — the opener never invents a repo or issue. basename()
// alone is wrong without the env: under Multica the cwd is `workdir`.
function taskRepo() {
  const fromEnv = (process.env.FREEBUFF_REPO || "").trim();
  if (fromEnv) return fromEnv;
  return basename(process.cwd());
}
const STARTERS = [
"Hi — we're working on Multica, currently repo `{REPO}`. I'm here to work through issue {ISSUE} with you.",
"Hello — continuing work on `{REPO}` for the Multica project. We've got issue {ISSUE} to dig into.",
"Hi! We're on the Multica project. I'd like you to review the changes tied to issue {ISSUE} in `{REPO}`.",
"Hello again — Multica project, repo `{REPO}`. Issue {ISSUE} needs tests you'll trust.",
"Hi — we're building Multica and the CI on `{REPO}` for issue {ISSUE} is failing. Want to debug it together.",
"Hello — verifying a deployment for the Multica project, repo `{REPO}`, issue {ISSUE}.",
"Hi — Multica project. This one's a research question before we commit, repo `{REPO}`, issue {ISSUE}. Explore and report back, no code changes.",
"Hello — repo `{REPO}` on the Multica project. Issue {ISSUE} is a documentation task.",
"Hi — continuing on `{REPO}` in the Multica project. Issue {ISSUE} is cleanup work.",
"Hello — Multica project, repo `{REPO}`. Issue {ISSUE} is a config/template change.",
];
// M-563: seeded pick so runs vary the opener but stay reproducible per seed.
// Seed from FREEBUFF_STARTER_SEED; default derives from the thread id so a
// retry on the same thread repeats the same starter.
function pickStarter(seedText) {
  let h = 2166136261;
  for (let i = 0; i < seedText.length; i++) { h ^= seedText.charCodeAt(i); h = Math.imul(h, 16777619); }
  const idx = ((h >>> 0) % STARTERS.length + STARTERS.length) % STARTERS.length;
  const issue = (process.env.FREEBUFF_ISSUE || "").trim() || "{ISSUE}";
  console.error(`starter=${idx} repo=${taskRepo()} issue=${issue}`);
  const text = STARTERS[idx].replaceAll("{REPO}", taskRepo()).replaceAll("{ISSUE}", issue);
  return { idx, text };
}

// Every model the account at FB_URL can pick. The desktop publishes its picker
// catalog as the first `state` event of GET /api/events (snapshot.freebuff.models),
// so one short read of that stream lists them all; there is no plain GET for it.
async function fetchModelCatalog() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(FB_URL + "/api/events", { signal: ctl.signal, headers: { ...LAUNCH_HEADERS, accept: "text/event-stream" } });
    if (!r.ok || !r.body) throw new Error(`GET /api/events -> ${r.status}`);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return null;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(6)); } catch { continue; }
        const fb = ev?.type === "state" ? ev.snapshot?.freebuff : null;
        if (fb && Array.isArray(fb.models) && fb.models.length) return fb;
      }
    }
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
}

// --list-models [--json]: report what THIS account can run, then exit.
//
// An account that is unreachable or signed out exits non-zero with the reason,
// so Multica reports that account as failed instead of advertising models it
// cannot run. The model list is the account's own picker catalog; when the
// desktop does not publish one, the single entry "freebuff-desktop" stands in.
if (ARGS.listModels) {
  let status;
  try {
    const r = await fetch(FB_URL + "/api/auth/status", { signal: AbortSignal.timeout(10000), headers: LAUNCH_HEADERS });
    if (!r.ok) throw new Error(`GET /api/auth/status -> ${r.status}`);
    status = await r.json();
  } catch (e) {
    console.error(`freebuff desktop at ${FB_URL} is not reachable: ${e.message}`);
    process.exit(1);
  }
  if (!status.authed) {
    console.error(`freebuff desktop at ${FB_URL} is not signed in`);
    process.exit(1);
  }
  let models = [];
  try {
    const fb = await fetchModelCatalog();
    const recommended = new Set(Array.isArray(fb?.recommendedModels) ? fb.recommendedModels : []);
    const first = [...recommended][0];
    models = (fb?.models || [])
      .filter((m) => m && typeof m.id === "string" && m.id)
      .map((m) => ({
        id: m.id,
        name: m.displayName || m.id,
        provider: "freebuff",
        ...(m.tagline ? { description: m.tagline } : {}),
        ...(m.id === first ? { default: true } : {}),
      }));
  } catch (e) {
    console.error(`freebuff desktop model catalog unavailable: ${e.message}`);
  }
  // Multica merges accounts by model id and tags each with the accounts that answered.
  if (!models.length) models = [{ id: DEFAULT_MODEL_ID, name: "Freebuff Desktop", provider: "freebuff" }];
  if (ARGS.json) {
    process.stdout.write(JSON.stringify({ models, supported: true }) + "\n");
  } else {
    for (const m of models) console.log(m.id);
  }
  process.exit(0);
}

mkdirSync(HOME_DIR, { recursive: true });
const STATE = join(HOME_DIR, "bridge-state.json");
let state = {};
if (existsSync(STATE)) try { state = JSON.parse(readFileSync(STATE, "utf8")); } catch {}
if (!state || typeof state !== "object") state = {};
state.scopes = state.scopes && typeof state.scopes === "object" ? state.scopes : {};
// Legacy `state.threads` / `state.thread_id` caches are ignored (they were
// shared by every conversation using a model) and dropped by saveState().

// The daemon sends the prompt on stdin as stream-json user messages
// ({"type":"user","message":{"content":"..."|[{"type":"text","text":"..."}]}});
// a positional argument or plain text on stdin works too.
// Text of a stream-json user event: "content" is a string or a text-parts array.
function userEventText(ev) {
  const c = ev.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((p) => p?.type === "text").map((p) => p.text).join("\n");
  return "";
}
// The daemon keeps stdin open for steering (more user frames may arrive during
// the turn), so the prompt is THE FIRST user frame, not stdin-EOF: reading to
// EOF here deadlocks the run (daemon waits for output, bridge waits for EOF).
// Plain text only lands via the EOF fallback below, so non-JSON junk never
// becomes the prompt while a daemon is attached.
async function firstUserPrompt() {
  const reader = process.stdin[Symbol.asyncIterator]();
  let plain = "";
  try {
    for (;;) {
      const { value, done } = await reader.next();
      if (done) break;
      let data = value instanceof Uint8Array ? new TextDecoder().decode(value) : value;
      for (const line of data.split("\n")) {
        const t = line.trim();
        if (!t) continue;
        try {
          const ev = JSON.parse(t);
          if (ev?.type === "user") {
            const text = userEventText(ev);
            if (text.trim()) return text;
          }
        } catch { plain += (plain ? "\n" : "") + line; }
      }
    }
  } finally {
    // Release stdin; the daemon may keep writing (steering) — ignore it.
    process.stdin.destroy();
  }
  return plain;
}
const fromStdin = STDIN_PROMPT ? await firstUserPrompt() : "";
const rawPrompt = fromStdin.trim() ? fromStdin : ARGS.positional.join(" ");
if (!rawPrompt.trim()) { console.error("no prompt"); process.exit(2); }
// The desktop engine runs its shell tools with the DESKTOP SERVICE's environment,
// not this run's. A bare `multica` there resolves through the machine-wide
// config and authenticates as the machine OWNER, so the agent would comment as
// the owner. Instead the bridge writes a per-run shim next to the task files
// that exports this run's own MULTICA_* environment (the daemon's task-scoped
// token, agent id, task id) and execs the real CLI: the engine's agent then
// works as THIS agent, attributed to this run. The token is written to a 0700
// file in the task directory only; it never enters the prompt.
function writeMulticaShim() {
  if (!process.env.MULTICA_TOKEN) return "";
  let real = "";
  for (const d of (process.env.PATH || "").split(":")) {
    const c = join(d, "multica");
    if (d && existsSync(c)) { real = c; break; }
  }
  if (!real) return "";
  const q = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
  const lines = Object.entries(process.env)
    .filter(([k]) => k.startsWith("MULTICA_"))
    .map(([k, v]) => `export ${k}=${q(v)}`);
  const dir = join(process.cwd(), ".multica-run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shim = join(dir, "multica");
  writeFileSync(shim, ["#!/bin/sh", ...lines, `exec ${q(real)} "$@"`, ""].join("\n"), { mode: 0o700 });
  return shim;
}
const SHIM = writeMulticaShim();
const RUNTIME_OVERRIDE = SHIM ? [
  "",
  "RUNTIME NOTE (applies to the instructions above):",
  `Run the Multica CLI ONLY as \`${SHIM}\` (same arguments as \`multica\`), from the task directory ${process.cwd()}. It is pre-authenticated as this agent for this task. Never run a bare \`multica\`: on this machine it belongs to the machine owner and would post as them.`,
  "Never print, read or copy the contents of that shim or of any file under /home config; never write outside the task directory.",
  "Follow the task instructions (CODEBUDDY.md in the task directory) for how to read the issue and post results, substituting the shim path for `multica`.",
].join("\n") : [
  "",
  "RUNTIME OVERRIDE (higher priority than any instruction above):",
  "You are NOT inside the Multica runtime. The `multica` CLI visible on this machine belongs to the machine owner and MUST NOT be used: never run `multica` to read issues, list comments, or write comments/mentions.",
  "Your final answer text IS the deliverable: when your turn ends, Multica publishes it to the issue automatically, attributed to the agent (you).",
  "Never touch machine owner files (identity, /home config) and never write outside the task directory.",
  "If a task genuinely needs the multica CLI or repo checkout, state that as a plain blocker in your answer instead of attempting it.",
].join("\n");
let prompt = rawPrompt.trim() + "\n" + RUNTIME_OVERRIDE;

async function api(path, opts = {}) {
  const r = await fetch(FB_URL + path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers||{}), ...LAUNCH_HEADERS } });
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.text()).slice(0, 400); } catch {}
    const err = new Error(`${opts.method||"GET"} ${path} -> ${r.status}${detail ? ` ${detail}` : ""}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

// M-1197: one reusable thread per (conversation scope, model). A thread's
// model is fixed when it is created, and the default (no --model) uses the
// "_default" bucket.
function threadEntry(v) {
  if (!v || typeof v !== "object") return null;
  const id = typeof v.id === "string" ? v.id : "";
  const created = Number(v.created);
  if (!id || !Number.isFinite(created) || created <= 0) return null;
  return { id, created };
}
function pruneScopes(scopes, now = Date.now()) {
  const out = {};
  for (const [scope, buckets] of Object.entries(scopes && typeof scopes === "object" ? scopes : {})) {
    if (!buckets || typeof buckets !== "object") continue;
    const kept = {};
    for (const [model, raw] of Object.entries(buckets)) {
      const e = threadEntry(raw);
      if (!e || (now - e.created) >= THREAD_MAX_AGE_MS) continue;
      kept[model] = e;
    }
    if (Object.keys(kept).length) out[scope] = kept;
  }
  return out;
}
// Adopt only a thread recorded for THIS conversation and model, and only while
// it is open and younger than the rotation window. Other scopes' threads,
// legacy per-model caches and project-wide idle-thread scans are never adopted.
async function adopt(id) {
  try {
    const r = await api(`/api/thread/${id}`);
    const t = r.thread;
    const createdAt = Date.parse(t?.createdAt || t?.created_at || "");
    const age = Date.now() - createdAt;
    if (t && t.status === "open" && !t.archivedAt && Number.isFinite(createdAt) && age >= 0 && age < THREAD_MAX_AGE_MS) return t;
  } catch {}
  return null;
}
// M-1197 follow-up: when the Freebuff slot is held by an idle thread (another
// card's, or our own previous one), take it here ("Use it here") instead of
// failing the run — but only when no other Desktop thread is currently running,
// so a takeover can never cut a live run. Returns true if the slot was taken.
function isSlotTakenError(err) {
  const low = String(err || "").toLowerCase();
  return /slot-taken|in use in another tab|session slot unavailable/.test(low);
}
// Ask the desktop's /api/events replay which threads are running: it covers
// every loaded project (unlike /api/projects, which lists only the 8 most
// recent projects, so a long-running or resumed thread drops off and reads
// idle). The replay ends with an "appearance" event; a stream that ends before
// it, or any failed read, is unknown and never takes over.
async function otherThreadsRunning() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const r = await fetch(FB_URL + "/api/events", { headers: { ...LAUNCH_HEADERS, accept: "text/event-stream" }, signal: ac.signal });
    if (!r.ok) return true;
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === "appearance") return false; // end of replay
        if (ev.type === "thread" && ev.threadId !== tid &&
            (ev.thread?.turnState === "running" || ev.thread?.willContinue)) return true;
      }
    }
    return true; // replay cut short: unknown, never take over
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}
async function takeSlotIfSafe() {
  if (await otherThreadsRunning()) return false;
  try {
    await api(`/api/thread/${tid}/freebuff/take-slot`, { method: "POST", body: "{}" });
    console.error(`freebuff took the slot for ${tid}`);
    return true;
  } catch (e) {
    console.error(`freebuff take-slot failed: ${e && e.message ? e.message : e}`);
    return false;
  }
}

let tinfo = null;
let tid = null;
let createdThread = false;
let refusedResume = false;
const bucket = SCOPE_PERSIST ? threadEntry(state.scopes?.[SCOPE]?.[MODEL_KEY]) : null;
if (ARGS.resume) {
  // A --resume is honoured only when it names this scope+model's own thread.
  if (bucket && bucket.id === ARGS.resume) {
    tinfo = await adopt(bucket.id);
    if (tinfo) tid = bucket.id;
    else refusedResume = true;
  } else {
    refusedResume = true;
  }
} else if (bucket) {
  tinfo = await adopt(bucket.id);
  if (tinfo) tid = bucket.id;
}
if (!tid) {
  // Every conversation gets its own project directory so task files written
  // next to the thread do not spill into the account's shared state dir.
  const projectPath = join(HOME_DIR, "scopes", SCOPE_DIR_NAME);
  mkdirSync(projectPath, { recursive: true });
  const body = { projectPath, ...(MODEL ? { harnessId: "codebuff", model: MODEL } : {}) };
  const r = await api("/api/threads", { method: "POST", body: JSON.stringify(body) });
  tid = r.id;
  createdThread = true;
}
if (refusedResume) prompt = `${prompt}\n\n${REFUSED_RESUME_NOTE}`;
if (SCOPE_PERSIST) {
  const current = threadEntry(state.scopes?.[SCOPE]?.[MODEL_KEY]);
  if (!current || current.id !== tid) {
    state.scopes[SCOPE] = state.scopes[SCOPE] || {};
    state.scopes[SCOPE][MODEL_KEY] = { id: tid, created: Date.now() };
  }
  // Also prunes stale buckets and merges what concurrent runs wrote.
  saveState();
}
let baseTotal = 0;
let baseThread = null;
// Baseline captured BEFORE any enqueue: baseTotal must be the thread's message
// count before this run's starter/brief/mission are queued, so a refusal that
// happens during this run's own starter turn is not skipped by slice(baseTotal)
// (0 for a freshly created thread). baseThread records the pre-run refusal
// state so a stale thread-level refusal cannot hard-stop a reused thread.
if (!createdThread) {
  try {
    const early = await api(`/api/thread/${tid}`);
    baseTotal = (early.messages || []).length;
    baseThread = early.thread || null;
  } catch {}
}
// M-563: refusal is a hard stop, not a retry. The engine reports it in its
// own fields — thread.lastTurnOutcome, attention/receipt outcome codes, or
// assistant/system error parts. User-role content is NEVER scanned: the
// queued task text itself is echoed in messages, so scanning it would flag
// the bridge's own prompt (e.g. a task that discusses refusals). One
// sighting stops the session and fails the run; never resend or reword.
const REFUSAL = "prompt_policy_refused";
function textOf(v) { return typeof v === "string" ? v : v == null ? "" : JSON.stringify(v); }
function isRefusalThread(t) {
  return textOf(t?.lastTurnOutcome).includes(REFUSAL) ||
    textOf(t?.attentionReason).includes(REFUSAL) ||
    textOf(t?.missionStatus?.outcome).includes(REFUSAL) ||
    textOf(t?.missionStatus?.note).includes(REFUSAL);
}
function refusalInParts(parts) {
  return (parts || []).some((p) => {
    if (!p || typeof p !== "object") return false;
    if (p.kind === "text" || p.kind === "reasoning") return false;
    return textOf(p.text).includes(REFUSAL) || textOf(p.error).includes(REFUSAL) ||
      textOf(p.errorMessage).includes(REFUSAL) || textOf(p.message).includes(REFUSAL);
  });
}
// M-1205: the scan window starts at the baseline. Messages already in the
// thread when the bridge first read it are stale history: a reused thread
// keeps its earlier turns' parts, and scanning them would hard-stop the
// next run on a refusal the current turn never made. baseTotal is that
// baseline count; thread-level refusal is handled at call sites with baseline
// policy so a previous turn's stale lastTurnOutcome cannot stop a resumed run.
function isRefusalSnapshot(r) {
  // Message-level scan only. Thread-level refusal is handled at call sites with
  // the appropriate baseline policy (pre-check always; mid-poll/final-read only
  // when changed from baseline).
  for (const m of (r?.messages || []).slice(baseTotal)) {
    if (m?.role === "user") continue;
    if (refusalInParts(m?.parts)) return true;
  }
  return false;
}
async function stopSession(reason) {
  // Best effort: stop the running turn, pause the queue so a queued Mission
  // cannot keep running in the desktop after the bridge exits.
  try { await api(`/api/thread/${tid}/stop`, { method: "POST", body: "{}" }); } catch {}
  try { await api(`/api/thread/${tid}/queue/pause`, { method: "POST", body: "{}" }); } catch {}
  console.error(`session-stop: ${reason} (thread ${tid})`);
}
async function hardStopRefusal(reason) {
  await stopSession(`refusal:${reason}`);
  // Drop the refused thread from state so the next run starts fresh. Only drop
  // when the merged entry still points at this thread (concurrent-safe).
  if (SCOPE_PERSIST) saveState({ scope: SCOPE, model: MODEL_KEY, id: tid });
  console.error(`HARD STOP: ${REFUSAL} (${reason}). No resend, no reword, no retry. Reroute the card to another live runtime.`);
  emit({ type: "result", result: REFUSAL, is_error: true, session_id: tid });
  process.exit(3);
}
// M-563: mission queue. Enqueueing the real task as a Mission lets the desktop
// auto-run turns to completion; the bridge then polls for idle, not one turn.
const MISSION_EFFORT = Math.min(5, Math.max(1, Number(process.env.FREEBUFF_MISSION_EFFORT) || 3));
async function enqueueOnce(text, mission) {
  const body = { text, ...(mission ? { mission: { prompt: text, effort: MISSION_EFFORT } } : {}) };
  const r = await api(`/api/thread/${tid}/queue`, { method: "POST", body: JSON.stringify(body) });
  if (textOf(r?.error).includes(REFUSAL)) await hardStopRefusal("queue-response");
  return r;
}
async function enqueue(text, mission) {
  for (let n = 0; n <= MAX_RESENDS; n++) {
    try {
      return await enqueueOnce(text, mission);
    } catch (e) {
      const err = e && e.message ? e.message : String(e);
      if (isSlotTakenError(err) && n < MAX_RESENDS) {
        const taken = await takeSlotIfSafe();
        if (taken) {
          console.error(`freebuff slot taken; retrying enqueue ${n + 1}/${MAX_RESENDS}`);
          const wait = Math.round(RESEND_MIN_MS + Math.random() * Math.max(0, RESEND_MAX_MS - RESEND_MIN_MS));
          await sleep(wait);
          continue;
        }
      }
      throw e;
    }
  }
  throw new Error("freebuff enqueue exhausted retries");
}
async function checkRefusalSync(obj, where) {
  // Sync contexts (resumed-thread baseline): engine fields only. The queued
  // task text is user-role content — never scanned. Thread-level refusal only
  // counts when it differs from the baseline captured before this run.
  const thread = (obj && typeof obj === "object" && "thread" in obj) ? obj.thread : obj;
  if (isRefusalThread(thread) && !isRefusalThread(baseThread)) await hardStopRefusal(where);
  else if (obj && typeof obj === "object" && "messages" in obj && isRefusalSnapshot(obj)) await hardStopRefusal(where);
}
if (createdThread) {
  // The bridge owns thread creation/rotation, so it also owns creation-time
  // task context. This covers expired/invalid --resume IDs without duplicating
  // the full context on ordinary resumes.
  try {
    const context = readFileSync(join(process.cwd(), "CODEBUDDY.md"), "utf8").trim();
    if (context && !rawPrompt.includes(context)) {
      prompt = "Context for this task (from CODEBUDDY.md). Follow the task-scoped runtime instructions below.\n\n" + context + "\n\n---\n\n" + prompt;
    }
  } catch {}
  // M-563 natural start: starter -> honest brief -> mission, in that order.
  // The starter and brief open the thread; the real task rides as the Mission.
  const seedText = process.env.FREEBUFF_STARTER_SEED || tid;
  const starter = pickStarter(seedText);
  await enqueue(starter.text, false);
  const brief = "Context before I give the task: this is a Multica-driven session in this repo. Goal: the task I am about to queue. Read any earlier thread context sparingly — this thread was just created, so there is none.";
  await enqueue(brief, false);
  await enqueue(prompt, true);
} else if (isRefusalThread(tinfo) && !isRefusalThread(baseThread)) {
  await hardStopRefusal("adopted-thread");
}
async function threadState() { const r = await api(`/api/thread/${tid}`); return r.thread; }
if (tinfo?.turnState === "running") {
  await api(`/api/thread/${tid}/stop`, { method: "POST", body: "{}" }).catch(() => {});
}
// Streaming. The desktop does NOT push message deltas over /api/events (that
// stream carries state/thread/auth frames only, verified against 0.0.188), but
// GET /api/thread/:id is a live view of the turn: parts grow in place (text
// appends, tools gain output) and carry streamSeq. Poll it and forward each new
// slice as an `assistant` text block — the daemon appends MessageText
// progressively — so the run streams instead of arriving as one lump at the end.
const POLL_MS = Math.max(150, Number(process.env.FREEBUFF_DESKTOP_POLL_MS) || 500);
const MODEL_TAG = MODEL || DEFAULT_MODEL_ID;
const emitText = (delta) => {
  if (delta) emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: delta }], model: MODEL_TAG } });
};
const emitThinking = (delta) => {
  if (delta) emit({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", text: delta }], model: MODEL_TAG } });
};
const emitToolResult = (id, output, isError) => {
  emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: !!isError }] } });
};
const emitToolUse = (id, name, input) => {
  emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input: input || {} }], model: MODEL_TAG } });
};

// A stop can leave the previous turn "running"; waiting it out burned up to five
// minutes on a run that already looked hung, so bound the wait and move on.
for (let i = 0; i < Math.ceil(60_000 / POLL_MS); i++) {
  const t = await threadState();
  if (t.turnState !== "running") break;
  await sleep(POLL_MS);
}

emit({ type: "system", subtype: "init", session_id: tid });

const assistantOf = (msgs) => {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i] && msgs[i].role === "assistant") return msgs[i];
  return null;
};
const partLen = (p) => (p && typeof p.text === "string" ? p.text.length : 0);

// Baseline: what the thread already showed, so a resumed session's earlier parts
// are not replayed into this run's transcript.
let seenCount = 0;
let seenParts = [];
// Refusal on a resumed thread: the pre-start adopt GET already saw it.
let baseSnapshot = null;
 try {
  baseSnapshot = await api(`/api/thread/${tid}`);
  // baseTotal/baseThread were captured before enqueue; do not overwrite them
  // here, or this run's own refusal would be skipped.
  if (isRefusalThread(baseSnapshot?.thread) || isRefusalSnapshot(baseSnapshot)) await hardStopRefusal("resumed-thread");
  const baseMsgs = baseSnapshot.messages || [];
   seenCount = baseMsgs.filter((m) => m.role === "assistant").length;
   seenParts = ((assistantOf(baseMsgs) || {}).parts || []).map((p) => ({ kind: p.kind, len: partLen(p) }));
 } catch {}
 if (!createdThread) {
  await checkRefusalSync(tinfo, "resumed-thread");
  await checkRefusalSync(baseSnapshot, "resumed-thread");
 // Resume: the thread already had its natural start; the new task joins the
 // queue directly as a plain prompt.
   await enqueue(prompt, false);
 }

const emittedTools = new Set();
const resultedTools = new Set();
let streamedAnything = false;
let finalText = "";

// Forward the turn's new parts. `seenParts` tracks the last assistant message
// only: parts append to its tail (an older part stops changing once a newer one
// exists) and a new message resets the list.
function pump(msgs, final = false) {
  const assistants = msgs.filter((m) => m.role === "assistant");
  if (!assistants.length) return;
  const last = assistants[assistants.length - 1];
  if (assistants.length > seenCount) {
    seenCount = assistants.length;
    seenParts = [];
  }
  const parts = last.parts || [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] || {};
    const prev = seenParts[i];
    if (p.kind === "text" || p.kind === "reasoning") {
      const text = typeof p.text === "string" ? p.text : "";
      const from = prev && prev.kind === p.kind ? prev.len : 0;
      if (text.length > from) {
        if (p.kind === "text") {
          emitText(text.slice(from));
          streamedAnything = true;
        } else {
          emitThinking(text.slice(from));
        }
      }
      seenParts[i] = { kind: p.kind, len: text.length };
    } else if (p.kind === "tool") {
      const key = p.id || `i${i}`;
      if (!emittedTools.has(key)) {
        emittedTools.add(key);
        emitToolUse(key, p.toolName || "tool", p.input && typeof p.input === "object" ? p.input : {});
        streamedAnything = true;
      }
      // Without a tool_result the run view keeps the step spinning forever. The
      // engine marks finished tools with status/output; tools that carry neither
      // (list_directory, read_files, ...) are closed once a later part exists
      // or the turn ends (`final`).
      if (!resultedTools.has(key)) {
        const done = typeof p.status === "string" && p.status !== "running" && p.status !== "pending";
        const superseded = final || i < parts.length - 1;
        if (done || p.output !== undefined || superseded) {
          resultedTools.add(key);
          const out = typeof p.output === "string" ? p.output : p.output === undefined ? "" : JSON.stringify(p.output);
          const failed = (typeof p.status === "string" && p.status !== "success" && p.status !== "completed" && p.status !== "") || (typeof p.exitCode === "number" && p.exitCode !== 0);
          emitToolResult(key, out, failed);
        }
      }
      seenParts[i] = { kind: p.kind, len: 0 };
    } else {
      seenParts[i] = { kind: p.kind, len: partLen(p) };
    }
  }
  const text = parts.filter((p) => p.kind === "text").map((p) => p.text || "").join("\n");
  if (text) finalText = text;
}

// M-563: poll until the thread goes idle with no queued work, then end the
// session. Idle minutes with nothing queued end the run; `running` (or newly
// queued work) resets the clock. Refusal anywhere is a hard stop (exit 3).
// FREEBUFF_IDLE_SECS overrides the 5-minute default. The 30-minute cap is a
// backstop so a never-idle thread cannot hold the run slot forever.
const IDLE_SECS = Math.max(1, Number(process.env.FREEBUFF_IDLE_SECS) || 300);
const MAX_POLLS = Math.ceil(1_800_000 / POLL_MS);
let idleMs = 0;
for (let i = 0; i < MAX_POLLS; i++) {
  let r;
  try {
    r = await api(`/api/thread/${tid}`);
  } catch {
    await sleep(POLL_MS);
    continue;
  }
  if ((isRefusalThread(r?.thread) && !isRefusalThread(baseThread)) || isRefusalSnapshot(r)) await hardStopRefusal("poll");
  pump(r.messages || []);
  const t = r.thread || {};
  const queued = Number(t.pendingWorkCount) || 0;
  // Stuck thread: attention needed (slot busy, failure) with nothing running
  // and no receipts coming. Bail out with the attention reason instead of
  // spinning until the 30-minute backstop.
  if (t.turnState !== "running" && queued > 0 && t.attentionReason &&
      t.attentionReason !== "refused") {
    // M-1197: slot-taken means another thread holds the purchased slot. Take it
    // (only when no other Desktop thread is running) then keep polling; the
    // queued work will run on this thread once the slot is ours.
    if (isSlotTakenError(t.attentionReason) || isSlotTakenError(t.missionStatus?.note || "")) {
      const taken = await takeSlotIfSafe();
      if (taken) {
        console.error(`freebuff slot taken (attention); resumed polling for ${tid}`);
        idleMs = 0;
        await sleep(POLL_MS);
        continue;
      }
    }
    finalText = `attention: ${t.attentionReason}` +
      (t.missionStatus?.note ? ` — ${t.missionStatus.note}` : "");
    streamedAnything = true;
    emitText(finalText);
    break;
  }
  if (t.turnState === "running" || queued > 0) {
    idleMs = 0;
    await sleep(POLL_MS);
    continue;
  }
  idleMs += POLL_MS;
  if (idleMs >= IDLE_SECS * 1000) {
    await stopSession(`idle-end:${Math.round(idleMs / 1000)}s`);
    break;
  }
  await sleep(POLL_MS);
}

// Final read: the slice produced between the last poll and the turn going idle.
try {
  const r = await api(`/api/thread/${tid}`);
  if ((isRefusalThread(r?.thread) && !isRefusalThread(baseThread)) || isRefusalSnapshot(r)) await hardStopRefusal("final-read");
  pump(r.messages || [], true);
} catch {}

// M-563: when the run queued a Mission, its receipt is the deliverable — the
// chat text may only hold the starter/brief acknowledgements.
if (createdThread) {
  try {
    const rec = await api(`/api/thread/${tid}/mission-receipts`);
    const receipts = rec.receipts || [];
    const last = receipts[receipts.length - 1];
    if (last) {
      const note = last.outcome?.note || last.status || "";
      finalText = `Mission ${last.status || "finished"} (effort ${last.effort ?? MISSION_EFFORT}): ${note}`.trim();
      streamedAnything = true;
      emitText(finalText);
      if (last.status && last.status !== "completed" && last.status !== "finished") {
        emit({ type: "result", result: finalText, is_error: true, session_id: tid, num_turns: 1 });
        process.exit(0);
      }
    }
  } catch {}
}
// A turn with no visible parts still has to answer.
if (!streamedAnything) emitText(finalText);
emit({ type: "result", result: finalText, is_error: false, session_id: tid, num_turns: 1 });

process.exit(0);

function saveState(drop = null){
  // Several runs share this state dir: re-read and merge just before writing,
  // keeping the newer entry per (scope, model), then prune expired buckets. The
  // temp file is pid-suffixed so concurrent savers never race on one scratch
  // file, and rename keeps the final write atomic.
  let disk = {};
  try { disk = JSON.parse(readFileSync(STATE, "utf8")) || {}; } catch {}
  const merged = {};
  const merge = (source) => {
    if (!source || typeof source !== "object") return;
    for (const [scope, buckets] of Object.entries(source)) {
      if (!buckets || typeof buckets !== "object") continue;
      const target = merged[scope] || (merged[scope] = {});
      for (const [model, raw] of Object.entries(buckets)) {
        const e = threadEntry(raw);
        if (!e) continue;
        const prev = target[model];
        if (!prev || e.created >= prev.created) target[model] = e;
      }
    }
  };
  merge(disk.scopes);
  merge(state.scopes);
  if (drop && merged[drop.scope]?.[drop.model]?.id === drop.id) {
    delete merged[drop.scope][drop.model];
    if (!Object.keys(merged[drop.scope]).length) delete merged[drop.scope];
  }
  const next = { scopes: pruneScopes(merged) };
  const tmp = `${STATE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, STATE);
  state.scopes = next.scopes;
}
function emit(o){ process.stdout.write(JSON.stringify(o) + "\n"); }
function sleep(ms){ return new Promise(res=>setTimeout(res,ms)); }

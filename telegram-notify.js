// telegram-notify — opencode plugin
//
// Bidirectional: sends the model's recap to Telegram when opencode finishes
// responding (session.idle), AND accepts replies from Telegram injected back
// into the session that sent the latest recap.
//
// Global plugin: auto-loaded from ~/.config/opencode/plugins/, fires in
// every chat/session across all projects.
//
// OUTBOUND (opencode -> Telegram):
//   The model is instructed (via experimental.chat.system.transform) to end
//   each response with a recap block wrapped in [[RECAP]] ... [[/RECAP]].
//   The plugin extracts only that block and pushes it — not the full
//   response. The instruction forbids code/secrets/keys in the recap; a
//   regex backstop also skips sends containing common secret patterns.
//
// INBOUND (Telegram -> opencode):
//   Every opencode process runs a getUpdates long-poll (timeout=30). Telegram
//   409-throttles to one concurrent poll, and each fetched update is CLAIMED
//   by exactly one process (a shared lastUpdateId is advanced by 1 under a
//   file lock before handling), so a reply is injected exactly once. A
//   quote-reply (Telegram "reply" feature) routes to the session that
//   originated the quoted message; a plain reply routes to the globally
//   last-idle session. Routing state (msgId->session, lastSessionId,
//   lastUpdateId) lives in a file so it is shared across opencode processes.
//   Injection works across processes because sessions live in the shared
//   SQLite DB — any process's client can load and run any session. Only the
//   configured chat_id is accepted; other chats are rejected. getUpdates
//   returns only messages sent TO the bot, so the bot's own recaps are never
//   re-injected (no echo loop).
//
// SAFETY: bot chats are NOT end-to-end encrypted. The recap is a
// model-authored summary, not raw code, so this is safer than sending the
// full response. Anyone with the bot token can send injectable prompts —
// same trust level as the token itself. Disable the secret backstop with
// TELEGRAM_ALLOW_SECRETS=1 (not recommended).
//
// APPROVAL / QUESTION NOTIFICATION:
//   permission.asked / permission.v2.asked → pings Telegram with the tool
//   name and targets (secret-filtered), then routes inbound replies:
//     y/yes/approve/accept   -> allow once
//     n/no/disapprove/reject -> reject
//   question.asked / question.v2.asked (the model's clarification picker) →
//   pings with the question + numbered options; a number or label reply is
//   routed back as the answer. Any other reply gets "Unrecognized reply.
//   Possible reply options: ..." listing the valid options. "always" is not
//   wired (persistent approvals from a chat bot are a footgun). Multi-select
//   questions send only the first matched option.
//
// Credentials via shell env vars (e.g. ~/.zshrc):
//   export TELEGRAM_BOT_TOKEN=123456:ABC...
//   export TELEGRAM_CHAT_ID=987654321
// Get chat id from https://api.telegram.org/bot<TOKEN>/getUpdates after
// messaging the bot once.
//
// Unconfigured (missing env) = silent no-op. Network/429 failure = swallowed
// so a notify can never block opencode.

const RECAP_RE = /\[\[RECAP\]\]([\s\S]*?)\[\[\/RECAP\]\]/g;

// note: regex covers common secret shapes — not exhaustive. Add
// patterns as you hit false negatives. Upgrade path: a real secret
// scanner (trufflehog).
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:sk|pk|sk-ant-)[-_][A-Za-z0-9_\-]{20,}/, // openai/anthropic-style keys
  /[0-9]{6,}:[A-Za-z0-9_\-]{30,}/,            // telegram bot tokens
  /xox[baprs]-[A-Za-z0-9-]{10,}/,             // slack tokens
  /gh[ps]_[A-Za-z0-9]{36}/,                   // github tokens
  /AIza[0-9A-Za-z_\-]{35}/,                   // google api keys
];

function looksLikeSecret(text) {
  if (process.env.TELEGRAM_ALLOW_SECRETS === "1") return false;
  return SECRET_PATTERNS.some((re) => re.test(text));
}

function extractRecap(text) {
  if (!text) return null;
  const matches = [...text.matchAll(RECAP_RE)];
  if (!matches.length) return null;
  // note: take last match — if model emits a partial then a final
  // recap, the last is the complete one.
  return matches[matches.length - 1][1].trim() || null;
}

function getSessionId(event) {
  const p = event.properties || {};
  return p.sessionID || p.id || (p.session && p.session.id) || p.sessionId;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// note: capped LRU-ish map set — evict oldest on overflow. Keeps a long-
// running global plugin's memory bounded without a dependency.
function setCapped(map, cap, k, v) {
  map.set(k, v);
  if (map.size > cap) map.delete(map.keys().next().value);
}

// note: env-gated debug — TELEGRAM_DEBUG=1 writes trace to /tmp. Off
// by default so no perf cost in normal use.
import { appendFileSync, readFileSync, writeFileSync, openSync, closeSync, unlinkSync, statSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
function dbg(msg) {
  if (process.env.TELEGRAM_DEBUG !== "1") return;
  try {
    appendFileSync("/tmp/telegram-notify-debug.log", `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

// Always-on trace of routing decisions, written into the shared state dir so
// it survives across processes and needs no env var to enable. note: a
// few lines per inbound message — cheap, and the only way to debug routing
// without restarting opencode with TELEGRAM_DEBUG=1.
let _tracePath = null;
function trace(msg) {
  try {
    if (!_tracePath && STATE_DIR) _tracePath = join(STATE_DIR, "trace.log");
    if (!_tracePath) return;
    appendFileSync(_tracePath, `${new Date().toISOString()} pid=${process.pid} ${msg}\n`);
  } catch {}
}

// ---- cross-process shared routing state ----
// opencode often runs as several processes sharing one SQLite session DB
// (multiple TUI windows / projects). Each process loads this global plugin,
// so each would run its own getUpdates poll loop and keep its own in-memory
// msgId->session map. Telegram returns unconfirmed updates to every poller,
// so one reply got handled by every process and injected into each one's
// last-idle session ("all chats" bug). Fix: persist routing state to a file.
// Every process polls, but Telegram 409-throttles getUpdates to one at a time,
// and each update is CLAIMED by exactly one process — the shared lastUpdateId
// is advanced by 1 under a short lock before handling, so a later poller that
// re-fetches the same unconfirmed update sees it already claimed and skips it.
// No single-poller lock is needed (a long AI response would stale-out any
// heartbeat). Any process writes recap->session mappings into the shared
// file; the process that claims an update reads them to route the reply.
// Injection works across processes because sessions live in the shared DB —
// any process's client can load and run any session.
const STATE_DIR = process.env.TELEGRAM_STATE_DIR || join(tmpdir(), "telegram-notify");
const STATE_FILE = join(STATE_DIR, "state.json");
const STATE_LOCK = join(STATE_DIR, "state.lock");
const LOCK_STALE_MS = 120000; // recover a state lock if a process dies holding it
try { mkdirSync(STATE_DIR, { recursive: true }); } catch {}

function readState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")) || {}; }
  catch { return {}; }
}
// note: atomic via tmp+rename — unlocked readers never see a torn file.
function writeStateAtomic(s) {
  const tmp = `${STATE_FILE}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, STATE_FILE);
}
async function lockAcquire(lockPath, maxWaitMs = 2000) {
  const start = Date.now();
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(lockPath, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {}
      if (Date.now() - start > maxWaitMs) return false;
      await sleep(50);
    }
  }
}
function lockRelease(lockPath) { try { unlinkSync(lockPath); } catch {} }
// Serialize a read-modify-write of the state file so concurrent writers
// (multiple processes sending recaps / idling) don't clobber each other.
async function withStateLock(fn) {
  if (!(await lockAcquire(STATE_LOCK))) return null;
  try {
    const st = readState();
    const out = fn(st) || st;
    writeStateAtomic(out);
    return out;
  } finally {
    lockRelease(STATE_LOCK);
  }
}

// Per-process (NOT shared): title cache + approval slot. Approvals are
// per-server (in-memory request queues), so a reply handled by a different
// process can't answer them anyway; keep pending local. note:
// cross-process approval routing is a non-goal — wire it if you start
// approving across windows.
const titleById = new Map();
// Sessions that received a Telegram-injected prompt. At session.idle we send
// the FULL AI response (not just recap) for these, so the user sees the answer
// on Telegram without needing the TUI. Normal TUI prompts → recap only.
const injectedSessions = new Set();
let pending = null;

// Captured at factory time (per process).
let TG_TOKEN = null, TG_CHAT = null, TG_CLIENT = null;

async function getTitle(id) {
  if (!id) return "";
  const cached = titleById.get(id);
  if (cached) return cached;
  try {
    const r = await TG_CLIENT.session.get({ path: { id } });
    const s = (r && (r.data || r)) || {};
    const t = s.title || "";
    if (t) setCapped(titleById, 200, id, t);
    return t;
  } catch {
    return "";
  }
}

// Send a session-bound message: prefix its conversation title and record the
// outbound Telegram message_id in the SHARED state so any process's poller
// can route a later quote-reply back to this session.
async function sendTitled(sessionId, text) {
  const title = sessionId ? await getTitle(sessionId) : "";
  const body = title ? `${title}\n\n${text}` : text;
  const mid = await send(TG_TOKEN, TG_CHAT, body);
  if (mid != null && sessionId) {
    await withStateLock((st) => {
      st.msgIdToSession = st.msgIdToSession || {};
      st.msgIdToSession[String(mid)] = { sessionId, title };
      // note: cap 500, evict oldest (object key insertion order is stable)
      const keys = Object.keys(st.msgIdToSession);
      if (keys.length > 500) {
        for (let i = 0; i < keys.length - 500; i++) delete st.msgIdToSession[keys[i]];
      }
      return st;
    });
  }
}

async function handleUpdate(update) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return;
  if (String(msg.chat.id) !== String(TG_CHAT)) return;

  // Route 1: a permission/question is pending in THIS process — interpret as
  // a reply. (Cross-process approvals are not routed; see pending note above.)
  if (pending) {
    const { ok, value } = interpretReply(msg.text, pending);
    if (!ok) {
      await sendTitled(pending.sessionID, helpText(pending));
      return;
    }
    const saved = pending;
    pending = null;
    try {
      await replyToPending(TG_CLIENT, saved, value);
      const confirm = saved.kind === "permission"
        ? (value === "reject" ? "✓ rejected" : "✓ approved")
        : `✓ answered: ${value}`;
      await sendTitled(saved.sessionID, confirm);
    } catch (e) {
      dbg(`reply failed: ${e && e.message}`);
      pending = saved; // restore so the user can retry or use the TUI
      await sendTitled(saved.sessionID, "Reply failed — retry or approve in the TUI.");
    }
    return;
  }

  // Route 2: quote-reply -> the session that originated the quoted message
  // (looked up in the SHARED state); plain reply -> the globally last-idle
  // session (also shared). Each update is claimed by exactly one process
  // (see claimOneUpdate), so this inject runs exactly once per reply.
  const quotedId = msg.reply_to_message && msg.reply_to_message.message_id;
  const st = readState();
  const mapped = quotedId ? (st.msgIdToSession || {})[String(quotedId)] : null;
  const target = (mapped && mapped.sessionId) || st.lastSessionId || null;
  trace(`inbound msg_id=${msg.message_id} text=${JSON.stringify((msg.text || "").slice(0, 40))} quoted=${quotedId} mapped=${mapped && mapped.sessionId} last=${st.lastSessionId} -> target=${target}`);
  if (!target) {
    await send(TG_TOKEN, TG_CHAT, "No active opencode session to reply to.");
    return;
  }
  // Inject as a user prompt. The target session may be briefly busy finishing
  // a prior response; retry a few times before giving up so a quote-reply
  // lands instead of being silently dropped. note: 4 tries, 1.5s apart =
  // ~6s max — covers a typical response tail without hanging the poll loop.
  let lastErr = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await TG_CLIENT.session.prompt({
        path: { id: target },
        body: { parts: [{ type: "text", text: msg.text }] },
      });
      trace(`injected into ${target} (try ${attempt + 1})`);
      // Mark this session as Telegram-injected so session.idle sends the full
      // AI response (not just recap) back to Telegram. note: the TUI does
      // NOT live-update for unfocused windows, and tui.session.select hijacks
      // the claimer's window — so we don't switch. Instead, the user sees the
      // answer on Telegram and can navigate to the session manually when ready.
      injectedSessions.add(target);
      // Toast tells the user which session got the reply (best effort).
      try {
        const title = (mapped && mapped.title) || await getTitle(target) || target.slice(0, 12);
        await TG_CLIENT.tui.showToast({
          body: {
            title: "Telegram reply",
            message: `Routed to: ${title}`,
            variant: "info",
            duration: 10000,
          },
        });
        trace(`toast shown for ${target} (${title})`);
      } catch (e) {
        trace(`toast failed: ${e && e.message}`);
      }
      return;
    } catch (e) {
      lastErr = (e && e.message) || String(e);
      trace(`inject try ${attempt + 1} failed: ${lastErr}`);
      if (attempt < 3) await sleep(1500);
    }
  }
  // All retries failed — tell the user instead of going silent. The session
  // may still be busy; a later plain reply will route to the last-idle session.
  await send(
    TG_TOKEN, TG_CHAT,
    `Could not deliver to that conversation (busy after retries). Last error: ${lastErr.slice(0, 200)}`
  );
}

// Claim the first not-yet-claimed update in a fetched batch: advance the
// shared lastUpdateId by 1 under the state lock. Returns the claimed update
// or null. note: claim ONE per iteration so a second process can handle
// the next reply in parallel while this one awaits a (possibly slow) AI
// response — serial within a process, parallel across processes/sessions.
async function claimOneUpdate(updates) {
  if (!(await lockAcquire(STATE_LOCK))) return null;
  try {
    const st = readState();
    const cur = st.lastUpdateId || 0;
    const fresh = updates.find((u) => u.update_id >= cur);
    if (!fresh) return null;
    st.lastUpdateId = fresh.update_id + 1;
    writeStateAtomic(st);
    return fresh;
  } finally {
    lockRelease(STATE_LOCK);
  }
}

async function pollLoop() {
  while (true) {
    let update = null;
    try {
      const offset = readState().lastUpdateId || 0;
      const r = await fetch(
        `https://api.telegram.org/bot${TG_TOKEN}/getUpdates` +
        `?offset=${offset}&timeout=30`
      );
      const d = await r.json();
      if (!d.ok) { await sleep(5000); continue; } // 409 conflict while another process polls
      const updates = d.result || [];
      if (updates.length) update = await claimOneUpdate(updates);
    } catch {
      await sleep(2000);
      continue;
    }
    if (update) await handleUpdate(update);
  }
}

const APPROVE_WORDS = new Set(["y", "yes", "approve", "accept"]);
const REJECT_WORDS = new Set(["n", "no", "disapprove", "reject"]);

// Normalize the four asked-event variants (permission/question × v1/v2) into
// one shape so the rest of the plugin is variant-agnostic.
function normalizeAsked(event) {
  const p = event.properties || {};
  if (event.type === "permission.asked") {
    return {
      kind: "permission", variant: "v1",
      id: p.id, sessionID: p.sessionID,
      label: p.permission || "tool",
      targets: p.patterns || [],
    };
  }
  if (event.type === "permission.v2.asked") {
    return {
      kind: "permission", variant: "v2",
      id: p.id, sessionID: p.sessionID,
      label: p.action || "tool",
      targets: p.resources || [],
    };
  }
  if (event.type === "question.asked" || event.type === "question.v2.asked") {
    const q = (p.questions && p.questions[0]) || {};
    return {
      kind: "question",
      variant: event.type === "question.v2.asked" ? "v2" : "v1",
      id: p.id, sessionID: p.sessionID,
      question: q.question || "",
      options: (q.options || []).map((o) => o.label),
    };
  }
  return null;
}

function askedNotificationText(p) {
  if (p.kind === "permission") {
    const targets = (p.targets || []).join("\n").slice(0, 400);
    return `🔐 opencode needs approval\nTool: ${p.label}${targets ? `\n${targets}` : ""}`;
  }
  const opts = (p.options || []).map((o, i) => `${i + 1}. ${o}`).join("\n");
  const q = (p.question || "").slice(0, 500);
  return `❓ opencode asks:\n${q}${opts ? `\n\nOptions:\n${opts}\n\nReply with a number or label.` : ""}`;
}

function helpText(p) {
  if (p.kind === "permission") {
    return "Unrecognized reply. Possible reply options: " +
      "y/yes/approve/accept to allow, n/no/disapprove/reject to deny.";
  }
  const opts = (p.options || []).map((o, i) => `${i + 1}. ${o}`).join(", ");
  return "Unrecognized reply. Possible reply options: " + (opts || "(none)");
}

function interpretReply(text, p) {
  const t = (text || "").trim().toLowerCase();
  if (!t) return { ok: false };
  if (p.kind === "permission") {
    if (APPROVE_WORDS.has(t)) return { ok: true, value: "once" };
    if (REJECT_WORDS.has(t)) return { ok: true, value: "reject" };
    return { ok: false };
  }
  // question: "1"/"2"/... or exact label, else substring match (first hit).
  // note: substring is looser than exact but the option list is short and
  // model-authored, so collisions are unlikely; upgrade to exact-only if they
  // bite.
  const n = Number(t);
  if (Number.isInteger(n) && n >= 1 && n <= (p.options || []).length) {
    return { ok: true, value: p.options[n - 1] };
  }
  const exact = (p.options || []).findIndex((o) => o.toLowerCase() === t);
  if (exact >= 0) return { ok: true, value: p.options[exact] };
  const sub = (p.options || []).find((o) => o.toLowerCase().includes(t));
  if (sub) return { ok: true, value: sub };
  return { ok: false };
}

async function replyToPending(client, p, value) {
  if (p.kind === "permission" && p.variant === "v1") {
    await client.permission.reply({ requestID: p.id, reply: value });
  } else if (p.kind === "permission" && p.variant === "v2") {
    await client.v2.session.permission.reply({
      sessionID: p.sessionID, requestID: p.id, reply: value,
    });
  } else if (p.kind === "question" && p.variant === "v1") {
    await client.question.reply({ requestID: p.id, answers: [[value]] });
  } else if (p.kind === "question" && p.variant === "v2") {
    await client.v2.session.question.reply({
      sessionID: p.sessionID, requestID: p.id,
      questionV2Reply: { answers: [[value]] },
    });
  }
}

async function fetchLastAssistantText(client, sessionId) {
  // session.idle can fire before the just-completed assistant message is
  // committed to the queryable message list. Retry with backoff so we
  // catch it once it lands. note: fixed 5 retries, 300ms each = 1.5s
  // max — covers commit lag without blocking opencode.
  for (let attempt = 0; attempt < 5; attempt++) {
    let result;
    try {
      result = await client.session.messages({ path: { id: sessionId } });
    } catch (e) {
      dbg(`fetch#${attempt}: error ${e && e.message}`);
      await sleep(300);
      continue;
    }
    // SDK wraps responses in { data: [...] }; handle both shapes.
    const messages = Array.isArray(result) ? result : (result && result.data) || [];
    dbg(`fetch#${attempt}: messages=${messages.length}`);
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || !m.info || m.info.role !== "assistant") continue;
      const texts = (m.parts || [])
        .filter((p) => p && p.type === "text" && p.text)
        .map((p) => p.text);
      if (texts.length) {
        dbg(`fetch#${attempt}: found assistant text len=${texts.join("\n").length}`);
        return texts.join("\n");
      }
    }
    dbg(`fetch#${attempt}: no assistant text, retrying`);
    await sleep(300);
  }
  dbg("fetch: exhausted retries");
  return null;
}

async function send(token, chatId, text) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    const d = await r.json();
    return (d && d.result && d.result.message_id) || null;
  } catch {
    return null;
  } // note: swallow — never block opencode
}

const RECAP_INSTRUCTION =
  "End every response with a recap block: [[RECAP]] followed by a brief " +
  "plain-text summary of what you did (a few sentences — actions taken, " +
  "files changed, outcome). Then [[/RECAP]]. The recap must contain NO " +
  "code, NO file contents, NO secrets/keys/tokens/sensitive data — only " +
  "prose describing what you did. This block is sent to an external " +
  "notification service, so keep it clean.";

export const TelegramNotify = async ({ client } = {}) => {
  // Capture env + client once per process. Every opencode process loads this
  // plugin and polls getUpdates; Telegram 409-throttles to one poll at a time
  // and claimOneUpdate ensures each reply is handled by exactly one process.
  // ALL processes send recaps + write shared routing state, so whichever
  // process claims a reply can route it to any session (shared DB).
  if (!TG_CLIENT && client) TG_CLIENT = client;
  if (!TG_TOKEN) TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  if (!TG_CHAT) TG_CHAT = process.env.TELEGRAM_CHAT_ID;
  if (TG_TOKEN && TG_CHAT && TG_CLIENT) pollLoop();

  return {
    // Inject the recap instruction into the system prompt every turn.
    "experimental.chat.system.transform": async (_input, output) => {
      if (!output || !Array.isArray(output.system)) return;
      output.system.push(RECAP_INSTRUCTION);
    },

    event: async ({ event } = {}) => {
      if (!event || !TG_TOKEN || !TG_CHAT) return;

      // permission/question asked → notify + remember for reply routing
      if (
        event.type === "permission.asked" ||
        event.type === "permission.v2.asked" ||
        event.type === "question.asked" ||
        event.type === "question.v2.asked"
      ) {
        const p = normalizeAsked(event);
        if (!p) return;
        pending = p;
        if (p.sessionID) {
          await withStateLock((st) => { st.lastSessionId = p.sessionID; return st; });
        }
        let text = askedNotificationText(p);
        if (looksLikeSecret(text)) {
          text = p.kind === "permission"
            ? `🔐 opencode needs approval (${p.label}) — details skipped: possible secrets`
            : "❓ opencode asks — details skipped: possible secrets";
        }
        await sendTitled(p.sessionID, text);
        return;
      }

      // replied/rejected → clear pending if it matches (user may have
      // replied at the TUI instead of Telegram)
      if (
        event.type === "permission.replied" ||
        event.type === "permission.v2.replied" ||
        event.type === "question.replied" ||
        event.type === "question.v2.replied" ||
        event.type === "question.v2.rejected"
      ) {
        const p = event.properties || {};
        const rid = p.requestID || p.id;
        if (pending && rid && pending.id === rid) pending = null;
        return;
      }

      // session.error → clear stale pending (TUI shows the error)
      if (event.type === "session.error") {
        pending = null;
        return;
      }

      // session.created/updated carry the title — cache it (per-process) so
      // getTitle rarely needs to fetch. note: free refresh off the event
      // bus, no round-trip; not shared since each process can fetch its own.
      if (event.type === "session.created" || event.type === "session.updated") {
        const info = (event.properties || {}).info;
        if (info && info.id && info.title) {
          setCapped(titleById, 200, info.id, info.title);
        }
        return;
      }

      // everything else is ignored except session.idle
      if (event.type !== "session.idle") return;
      pending = null;

      const sessionId = getSessionId(event);
      if (sessionId) {
        // Global last-idle across all processes — the plain-reply fallback.
        await withStateLock((st) => { st.lastSessionId = sessionId; return st; });
      }

      let text = "opencode done";
      const wasInjected = sessionId && injectedSessions.has(sessionId);
      if (wasInjected) injectedSessions.delete(sessionId);
      if (sessionId && TG_CLIENT) {
        try {
          const full = await fetchLastAssistantText(TG_CLIENT, sessionId);
          if (wasInjected && full) {
            // Telegram reply: send the full AI response so the user sees the
            // answer without the TUI. note: truncate to 4000 chars —
            // Telegram's limit is 4096; keep margin for the title prefix.
            text = full.slice(0, 4000);
          } else {
            const recap = extractRecap(full);
            if (recap) text = recap;
          }
        } catch {} // note: best-effort — fall back to plain ping
      }

      if (looksLikeSecret(text)) {
        await sendTitled(
          sessionId,
          "opencode done (recap skipped: possible secrets detected)"
        );
        return;
      }

      await sendTitled(sessionId, text);
    },
  };
};

export default TelegramNotify;

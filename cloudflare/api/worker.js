// TIMOK Player remote setup: public API for TV devices (Worker "timok-api").
//
// Binding: DEVICES (KV namespace TIMOK_DEVICES), shared with the admin Worker.
// No secrets live here. Account credentials reach this Worker only encrypted in the admin's browser with the
// device's public key, so neither the Worker nor KV can read them.
//
// KV layout:
//   dev:<deviceId>      device record (JSON): accounts without passwords, settings, device info, last results;
//                       its metadata carries what the admin list shows
//   code:<CODE>         deviceId for the short code shown on the TV
//   cmd:<secretHash>    queue of pending commands for the device (expires 24 h after the last one was added)
//   log:<deviceId>      last error log the device sent (kept 7 days)
//
// Free plan has ~1000 KV writes a day, so polling only reads; writes happen on register, ack, logs and commands.

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L: read aloud over the phone
const CODE_LENGTH = 6;
const LOG_TTL_S = 7 * 24 * 60 * 60;
const MAX_LOG_CHARS = 60000;
const MAX_RESULTS = 10;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/register" && request.method === "POST") return await register(request, env);
      if (url.pathname === "/api/poll" && request.method === "GET") return await poll(request, env);
      if (url.pathname === "/api/ack" && request.method === "POST") return await ack(request, env);
      if (url.pathname === "/api/log" && request.method === "POST") return await uploadLog(request, env);
      return json({ error: "not_found" }, 404);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status);
      return json({ error: "server_error" }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** Registers a device or refreshes its record; returns the short code shown on the TV. */
async function register(request, env) {
  const body = await readJson(request, 16384);
  const id = str(body.id, /^[A-Za-z0-9-]{16,64}$/);
  const secret = str(body.secret, /^[A-Za-z0-9_-]{32,128}$/);
  const publicKey = str(body.publicKey, /^[A-Za-z0-9+/=]{200,1200}$/);
  const model = clean(body.model, 64);
  const version = clean(body.version, 32);
  const remote = body.remote !== false;
  // What support sees about the TV; only while remote setup is allowed. Never passwords.
  const accounts = remote ? cleanAccounts(body.accounts) : [];
  const settings = remote ? cleanObject(body.settings) : {};
  const info = remote ? cleanObject(body.info) : {};
  const epgOptions = remote ? cleanList(body.epgOptions, 200, 80) : [];
  const secretHash = await sha256Hex(secret);
  const now = Date.now();

  let record = await env.DEVICES.get(`dev:${id}`, "json");
  if (record) {
    if (record.secretHash !== secretHash) throw new HttpError(403, "forbidden");
    record = { ...record, publicKey, model, version, remote, accounts, settings, info, epgOptions, lastSeen: now };
  } else {
    const code = await newCode(env);
    await env.DEVICES.put(`code:${code}`, id);
    record = {
      id, code, secretHash, publicKey, model, version, remote, accounts, settings, info, epgOptions,
      registeredAt: now, lastSeen: now, result: null, results: [],
    };
  }
  await saveDevice(env, record);
  return json({ code: record.code });
}

/**
 * The device's pending commands, if any. Only reads KV. With ?device=<id>, a device deleted on the admin page
 * gets 410 and registers again with a new code right away instead of at its next daily registration.
 */
async function poll(request, env) {
  const hash = await sha256Hex(bearer(request));
  const device = new URL(request.url).searchParams.get("device");
  if (device !== null) {
    const id = str(device, /^[A-Za-z0-9-]{16,64}$/);
    const record = await env.DEVICES.get(`dev:${id}`, "json");
    if (!record) return json({ error: "unknown_device" }, 410);
    if (record.secretHash !== hash) throw new HttpError(403, "forbidden");
  }
  const queue = await env.DEVICES.get(`cmd:${hash}`, "json");
  const items = queueItems(queue);
  if (!items.length) return new Response(null, { status: 204 });
  return json({ commands: items.map((c) => ({ id: c.id, type: c.type, payload: c.payload || null, data: c.data || null })) });
}

/** The device ran (or failed) commands: drop them from the queue and keep the outcomes for the admin page. */
async function ack(request, env) {
  const secret = bearer(request);
  const body = await readJson(request, 4096);
  const id = str(body.device, /^[A-Za-z0-9-]{16,64}$/);
  const results = Array.isArray(body.results) ? body.results.slice(0, 20) : [];
  const hash = await sha256Hex(secret);
  const record = await env.DEVICES.get(`dev:${id}`, "json");
  if (!record || record.secretHash !== hash) throw new HttpError(403, "forbidden");
  const queue = { items: queueItems(await env.DEVICES.get(`cmd:${hash}`, "json")) };
  const now = Date.now();
  const done = [];
  for (const r of results) {
    const cmdId = typeof r.cmd === "string" && /^[A-Za-z0-9-]{8,64}$/.test(r.cmd) ? r.cmd : null;
    if (!cmdId) continue;
    const cmd = queue.items.find((c) => c.id === cmdId);
    done.push({
      cmd: cmdId,
      type: cmd ? cmd.type : clean(r.type, 32) || null,
      ok: r.ok === true,
      error: r.ok === true ? null : clean(r.error, 40),
      note: clean(r.note, 40) || null,
      at: now,
    });
  }
  const remaining = queue.items.filter((c) => !done.some((d) => d.cmd === c.id));
  if (remaining.length !== queue.items.length) {
    // Same expiry as the admin Worker gives the queue: a week while a message waits, else a day.
    const ttl = remaining.some((c) => c.type === "message") ? 7 * 86400 : 86400;
    if (remaining.length) await env.DEVICES.put(`cmd:${hash}`, JSON.stringify({ items: remaining }), { expirationTtl: ttl });
    else await env.DEVICES.delete(`cmd:${hash}`);
  }
  if (done.length) {
    record.result = done[done.length - 1];
    record.results = [...done.reverse(), ...(record.results || [])].slice(0, MAX_RESULTS);
  }
  record.lastSeen = now;
  await saveDevice(env, record);
  return json({ ok: true });
}

/** The device's error log, sent on request or after a crash. */
async function uploadLog(request, env) {
  const secret = bearer(request);
  const body = await readJson(request, MAX_LOG_CHARS + 8192);
  const id = str(body.device, /^[A-Za-z0-9-]{16,64}$/);
  const hash = await sha256Hex(secret);
  const record = await env.DEVICES.get(`dev:${id}`, "json");
  if (!record || record.secretHash !== hash) throw new HttpError(403, "forbidden");
  const reason = body.reason === "crash" ? "crash" : "request";
  const text = typeof body.text === "string" ? body.text.slice(0, MAX_LOG_CHARS) : "";
  const now = Date.now();
  await env.DEVICES.put(`log:${id}`, JSON.stringify({ at: now, reason, text }), { expirationTtl: LOG_TTL_S });
  record.logAt = now;
  record.logReason = reason;
  if (reason === "crash") record.crashAt = now;
  record.lastSeen = now;
  await saveDevice(env, record);
  return json({ ok: true });
}

/** Commands waiting for a device; a single command object is the format before queues. */
function queueItems(queue) {
  if (!queue) return [];
  if (Array.isArray(queue.items)) return queue.items;
  return queue.type ? [queue] : [];
}

async function saveDevice(env, record) {
  // Metadata (max 1 KiB) lets the admin list every device with a single KV list call.
  const metadata = {
    code: record.code,
    model: record.model,
    version: record.version,
    remote: record.remote,
    lastSeen: record.lastSeen,
    result: record.result,
    active: activeSummary(record.accounts),
    crashAt: record.crashAt || null,
    logAt: record.logAt || null,
  };
  await env.DEVICES.put(`dev:${record.id}`, JSON.stringify(record), { metadata });
}

function cleanAccounts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map((a) => ({
    server: clean(a && a.server, 200),
    username: clean(a && a.username, 100),
    name: clean(a && a.name, 64),
    active: !!(a && a.active === true),
  })).filter((a) => a.server || a.username);
}

/** Flat object of simple values (settings, device info): booleans, numbers, short strings, lists of strings. */
function cleanObject(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value).slice(0, 40)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(k)) continue;
    if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "string") out[k] = clean(v, 300);
    else if (Array.isArray(v)) out[k] = cleanList(v, 200, 80);
  }
  return out;
}

function cleanList(value, maxItems, maxLength) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).filter((x) => typeof x === "string").map((x) => clean(x, maxLength));
}

/** Active account for the admin list; shortened so the KV metadata stays under 1 KiB. */
function activeSummary(accounts) {
  const a = (accounts || []).find((x) => x.active) || (accounts || [])[0];
  return a ? { server: a.server.slice(0, 120), username: a.username.slice(0, 64), count: accounts.length } : null;
}

async function newCode(env) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
    const code = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
    if (!(await env.DEVICES.get(`code:${code}`))) return code;
  }
  throw new HttpError(503, "busy");
}

function bearer(request) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/);
  if (!m) throw new HttpError(401, "unauthorized");
  return m[1];
}

async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "too_large");
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object") return value;
  } catch (_) {}
  throw new HttpError(400, "bad_json");
}

function str(value, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) throw new HttpError(400, "bad_field");
  return value;
}

/** Free text from the device, trimmed and stripped of control characters. */
function clean(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

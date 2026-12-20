// TIMOK Player remote setup: admin page (Worker "timok-remote").
//
// The whole Worker sits behind Cloudflare Access; on top of that every request is checked here against the
// Access token, so a mistake in the Access setup fails closed instead of opening the page.
//
// Binding:   DEVICES (KV namespace TIMOK_DEVICES), shared with the "timok-api" Worker.
// Variables: ACCESS_TEAM_DOMAIN  e.g. "example.cloudflareaccess.com" (Zero Trust → Settings → Team domain)
//            ACCESS_AUD          "Application Audience (AUD) Tag" of the Access application
//
// Account data is encrypted in the browser with the TV's public key (RSA-OAEP + AES-GCM) before it is sent,
// so this Worker and KV only ever hold ciphertext.

const COMMAND_TTL_S = 24 * 60 * 60;
// A message waits longer: the TV may stay off for days, and it only reads commands while the app is open.
const MESSAGE_TTL_S = 7 * 24 * 60 * 60;
const MESSAGE_MAX = 500;
const MAX_QUEUE = 10;
// KV metadata holds at most 1024 bytes; 200 characters stay under it even in Cyrillic.
const NOTE_MAX = 200;
// Encrypted in the browser (carry account data or a password).
const SEALED_TYPES = ["set_account", "change_server"];
// Plain: they only name an account the TV already reports, or carry settings.
const PLAIN_TYPES = ["switch_account", "rename_account", "remove_account", "settings", "refresh", "check_update", "send_log", "message"];
// One of these waiting is enough; sending again returns the waiting one.
const SINGLE_TYPES = ["refresh", "check_update", "send_log"];

/** Settings support may change, with the values the app accepts. Same list as RemoteSettings.kt in the app. */
const SETTINGS = {
  secureDns: "bool",
  textureVideo: "bool",
  limitVideo: "bool",
  standbyAwake: "bool",
  autoStart: "bool",
  decoder: ["HARDWARE", "SOFTWARE"],
  buffer: ["AUTO", "SHORT", "LONG"],
  screenMargin: [0, 2, 4, 6],
  uiScale: [0.7, 0.8, 0.9, 1],
  language: ["", "sr", "en", "de", "sk"],
  epgUrl: "url",
  epgPresets: "ids",
};

export default {
  async fetch(request, env) {
    try {
      const email = await verifyAccess(request, env);
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (request.method === "GET" && (path === "/" || path === "/admin")) return html(page());
      if (request.method === "GET" && path === "/admin/app.js") return script(APP_JS);
      if (request.method === "GET" && path === "/admin/manifest.webmanifest") return manifest();
      if (request.method === "GET" && ASSETS[path]) return png(ASSETS[path]);
      if (path.startsWith("/admin/api/")) {
        // A custom header cannot be sent cross-site without a CORS preflight, which this Worker never allows.
        if (request.method !== "GET" && request.headers.get("X-Timok-Admin") !== "1") throw new HttpError(403, "forbidden");
        if (request.method === "GET" && path === "/admin/api/me") return json({ email });
        if (request.method === "GET" && path === "/admin/api/devices") return await listDevices(env);
        if (request.method === "GET" && path === "/admin/api/device") return await getDevice(env, url.searchParams.get("code"));
        if (request.method === "POST" && path === "/admin/api/command") return await sendCommand(request, env, email);
        if (request.method === "DELETE" && path === "/admin/api/command") return await cancelCommand(env, url.searchParams);
        if (request.method === "DELETE" && path === "/admin/api/device") return await deleteDevice(env, url.searchParams.get("code"));
        if (request.method === "PUT" && path === "/admin/api/note") return await saveNote(request, env, url.searchParams.get("code"));
        if (request.method === "GET" && path === "/admin/api/log") return await getLog(env, url.searchParams.get("code"));
      }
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

// --- Access token -------------------------------------------------------------------------------------------

let accessKeys = null;
let accessKeysAt = 0;

async function verifyAccess(request, env) {
  const team = env.ACCESS_TEAM_DOMAIN;
  const aud = env.ACCESS_AUD;
  if (!team || !aud) throw new HttpError(500, "access_not_configured");
  const token = request.headers.get("Cf-Access-Jwt-Assertion") || cookie(request, "CF_Authorization");
  if (!token) throw new HttpError(403, "forbidden");
  const parts = token.split(".");
  if (parts.length !== 3) throw new HttpError(403, "forbidden");
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
  } catch (_) {
    throw new HttpError(403, "forbidden");
  }
  if (header.alg !== "RS256") throw new HttpError(403, "forbidden");
  let jwk = (await keys(team, false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await keys(team, true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) throw new HttpError(403, "forbidden");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const now = Date.now() / 1000;
  if (!valid || !auds.includes(aud) || !(payload.exp > now) || payload.iss !== `https://${team}`) {
    throw new HttpError(403, "forbidden");
  }
  return typeof payload.email === "string" ? payload.email : "";
}

async function keys(team, refresh) {
  if (!refresh && accessKeys && Date.now() - accessKeysAt < 60 * 60 * 1000) return accessKeys;
  const response = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!response.ok) throw new HttpError(503, "access_keys_unavailable");
  accessKeys = (await response.json()).keys || [];
  accessKeysAt = Date.now();
  return accessKeys;
}

function cookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

function b64urlBytes(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

// --- Devices and commands -----------------------------------------------------------------------------------

async function listDevices(env) {
  const devices = [];
  let cursor;
  do {
    const page = await env.DEVICES.list({ prefix: "dev:", cursor });
    for (const k of page.keys) devices.push({ id: k.name.slice(4), ...(k.metadata || {}) });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  // Notes live under their own keys (the API Worker rewrites dev: records); the text is in the metadata.
  const notes = new Map();
  do {
    const page = await env.DEVICES.list({ prefix: "note:", cursor });
    for (const k of page.keys) if (k.metadata && k.metadata.text) notes.set(k.name.slice(5), k.metadata.text);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  for (const d of devices) if (notes.has(d.id)) d.note = notes.get(d.id);
  devices.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  return json({ devices });
}

async function deviceByCode(env, rawCode) {
  const code = String(rawCode || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (!/^[0-9A-Z]{6}$/.test(code)) throw new HttpError(400, "bad_code");
  const id = await env.DEVICES.get(`code:${code}`);
  const record = id && (await env.DEVICES.get(`dev:${id}`, "json"));
  if (!record) throw new HttpError(404, "unknown_device");
  return record;
}

async function getDevice(env, code) {
  const record = await deviceByCode(env, code);
  const queue = queueItems(await env.DEVICES.get(`cmd:${record.secretHash}`, "json"));
  const { secretHash, ...visible } = record;
  const note = (await env.DEVICES.get(`note:${record.id}`)) || "";
  return json({ ...visible, note, pending: queue.map((c) => ({ id: c.id, type: c.type, created: c.created })) });
}

/** Admin's own note about a device (whose TV it is); kept apart from the record the TV updates. */
async function saveNote(request, env, code) {
  const record = await deviceByCode(env, code);
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch (_) {
    throw new HttpError(400, "bad_json");
  }
  const note = String((body && body.note) || "").replace(/\s+/g, " ").trim();
  if (note.length > NOTE_MAX) throw new HttpError(400, "note_too_long");
  if (note) await env.DEVICES.put(`note:${record.id}`, note, { metadata: { text: note } });
  else await env.DEVICES.delete(`note:${record.id}`);
  return json({ note });
}

async function getLog(env, code) {
  const record = await deviceByCode(env, code);
  const log = await env.DEVICES.get(`log:${record.id}`, "json");
  if (!log) throw new HttpError(404, "no_log");
  return json(log);
}

async function sendCommand(request, env, email) {
  const text = await request.text();
  if (text.length > 16384) throw new HttpError(413, "too_large");
  let body;
  try {
    body = JSON.parse(text);
  } catch (_) {
    throw new HttpError(400, "bad_json");
  }
  const record = await deviceByCode(env, body.code);
  if (record.remote === false) throw new HttpError(409, "remote_disabled");
  const command = { id: crypto.randomUUID(), type: body.type, created: Date.now(), by: email };
  if (SEALED_TYPES.includes(body.type)) {
    const p = body.payload || {};
    const b64 = /^[A-Za-z0-9+/=]+$/;
    if (![p.k, p.iv, p.c].every((v) => typeof v === "string" && v.length < 4096 && b64.test(v))) {
      throw new HttpError(400, "bad_payload");
    }
    command.payload = { k: p.k, iv: p.iv, c: p.c };
  } else if (PLAIN_TYPES.includes(body.type)) {
    command.data = plainData(body.type, body.data);
  } else {
    throw new HttpError(400, "bad_type");
  }
  const key = `cmd:${record.secretHash}`;
  const queue = queueItems(await env.DEVICES.get(key, "json"));
  if (SINGLE_TYPES.includes(command.type)) {
    const waiting = queue.find((c) => c.type === command.type);
    if (waiting) return json({ id: waiting.id });
  }
  if (queue.length >= MAX_QUEUE) throw new HttpError(429, "queue_full");
  queue.push(command);
  await env.DEVICES.put(key, JSON.stringify({ items: queue }), { expirationTtl: queueTtl(queue) });
  return json({ id: command.id });
}

/** Checks the plain part of a command; the app checks it again before applying anything. */
function plainData(type, data) {
  const d = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const text = (v, max) => {
    if (typeof v !== "string" || v.length > max) throw new HttpError(400, "bad_data");
    return v;
  };
  switch (type) {
    case "switch_account":
    case "remove_account":
      return { server: text(d.server, 200), username: text(d.username, 100) };
    case "message": {
      const t = text(d.text, MESSAGE_MAX * 2).replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      if (!t || t.length > MESSAGE_MAX) throw new HttpError(400, "bad_data");
      return { text: t };
    }
    case "rename_account":
      return { server: text(d.server, 200), username: text(d.username, 100), name: text(d.name, 64).trim() };
    case "settings": {
      const out = {};
      for (const [k, v] of Object.entries(d)) {
        const rule = SETTINGS[k];
        if (!rule) throw new HttpError(400, "bad_setting");
        const ok = rule === "bool" ? typeof v === "boolean"
          : rule === "url" ? typeof v === "string" && v.length <= 500 && (v === "" || /^https?:\/\/\S+$/.test(v))
          : rule === "ids" ? Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === "string" && /^[a-z0-9_]{1,32}$/.test(x))
          : rule.includes(v);
        if (!ok) throw new HttpError(400, "bad_setting");
        out[k] = v;
      }
      if (!Object.keys(out).length) throw new HttpError(400, "bad_data");
      return out;
    }
    default:
      return null;
  }
}

/** Cancels one waiting command (?id=) or all of them. */
async function cancelCommand(env, params) {
  const record = await deviceByCode(env, params.get("code"));
  const key = `cmd:${record.secretHash}`;
  const id = params.get("id");
  const queue = queueItems(await env.DEVICES.get(key, "json"));
  const left = id ? queue.filter((c) => c.id !== id) : [];
  if (left.length) await env.DEVICES.put(key, JSON.stringify({ items: left }), { expirationTtl: queueTtl(left) });
  else await env.DEVICES.delete(key);
  return json({ ok: true });
}

async function deleteDevice(env, code) {
  const record = await deviceByCode(env, code);
  await env.DEVICES.delete(`cmd:${record.secretHash}`);
  await env.DEVICES.delete(`code:${record.code}`);
  await env.DEVICES.delete(`log:${record.id}`);
  await env.DEVICES.delete(`note:${record.id}`);
  await env.DEVICES.delete(`dev:${record.id}`);
  return json({ ok: true });
}

/** The whole queue shares one expiry; a waiting message keeps it for a week. */
function queueTtl(items) {
  return items.some((c) => c.type === "message") ? MESSAGE_TTL_S : COMMAND_TTL_S;
}

/** Commands waiting for a device; a single command object is the format before queues. */
function queueItems(queue) {
  if (!queue) return [];
  if (Array.isArray(queue.items)) return queue.items;
  return queue.type ? [queue] : [];
}

// --- Responses ----------------------------------------------------------------------------------------------

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/json" },
  });
}

function html(body) {
  return new Response(body, {
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; manifest-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}

function script(body) {
  return new Response(body, { headers: { ...SECURITY_HEADERS, "Content-Type": "text/javascript; charset=utf-8" } });
}

function png(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  // Private: everything here sits behind Access.
  return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" } });
}

// Icons are inlined: Access answers every request without its cookie with a login redirect, and the
// home-screen icon (iOS "Add to Home Screen") and favicon are fetched without it, so URLs gave no icon.
function dataUri(path) { return "data:image/png;base64," + ASSETS[path]; }

let pageHtml;
function page() {
  if (!pageHtml) pageHtml = PAGE.replace("__FAVICON__", dataUri("/admin/favicon.png")).replace("__ICON180__", dataUri("/admin/icon-180.png"));
  return pageHtml;
}

/** Lets "Add to Home Screen" open the page like an app, with the TIM-OK icon. */
function manifest() {
  const body = {
    name: "TIMOK – podešavanje sa daljine",
    short_name: "TIMOK",
    start_url: "/admin",
    scope: "/",
    display: "standalone",
    background_color: "#0b1220",
    theme_color: "#0b1220",
    icons: [
      { src: dataUri("/admin/icon-192.png"), sizes: "192x192", type: "image/png" },
      { src: dataUri("/admin/icon-180.png"), sizes: "180x180", type: "image/png" },
    ],
  };
  return new Response(JSON.stringify(body), {
    headers: { ...SECURITY_HEADERS, "Content-Type": "application/manifest+json" },
  });
}

// --- Page ---------------------------------------------------------------------------------------------------

const PAGE = `<!DOCTYPE html>
<html lang="sr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b1220">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="TIMOK">
<title>TIMOK – podešavanje sa daljine</title>
<link rel="icon" type="image/png" href="__FAVICON__">
<link rel="apple-touch-icon" href="__ICON180__">
<link rel="manifest" href="/admin/manifest.webmanifest" crossorigin="use-credentials">
<style>
  :root { color-scheme: dark; --bg:#0b1220; --card:#131d2e; --card2:#0e1726; --line:#24324a; --line2:#1c2a40; --text:#e8eef8; --muted:#8fa0b8;
          --primary:#2f8be6; --primary-soft:#1d3a5c; --green:#7ed957; --ok:#3ecf8e; --ok-soft:#123829; --warn:#e5b84b; --err:#ff7b7b; --err-soft:#3a1d24; }
  * { box-sizing: border-box; }
  html, body { margin:0; background:var(--bg); color:var(--text); }
  body { font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-text-size-adjust:100%; padding-bottom: env(safe-area-inset-bottom); }
  .mono, .code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .code { letter-spacing: 1px; font-weight: 600; }
  .muted { color: var(--muted); }
  .ok { color: var(--ok); } .err { color: var(--err); }
  .hidden { display:none !important; }

  header.top { position: sticky; top:0; z-index:10; display:flex; align-items:center; gap:12px; padding: 12px 20px; padding-top: max(12px, env(safe-area-inset-top));
               background: rgba(11,18,32,.92); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); border-bottom:1px solid var(--line2); }
  header.top img { width:36px; height:36px; flex:none; }
  .brand { flex:1; min-width:0; }
  .brand b { display:block; font-size:16px; font-weight:600; }
  .brand span { display:block; color:var(--muted); font-size:12px; }
  .who { display:flex; align-items:center; gap:10px; color:var(--muted); font-size:13px; white-space:nowrap; }
  .who a { color: var(--text); text-decoration:none; border:1px solid var(--line); border-radius:8px; padding:6px 10px; }
  main { max-width: 1040px; margin: 0 auto; padding: 18px 16px 90px; }

  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px; margin-bottom: 14px; }
  .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  .grow { flex:1; min-width:0; }
  h2 { font-size: 17px; margin: 0; font-weight:600; }
  h3 { font-size: 13px; color: var(--muted); font-weight: 500; margin: 18px 4px 8px; text-transform: none; }

  input, select { background: var(--card2); color: var(--text); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; font: inherit; min-width:0; min-height:44px; }
  input:focus, select:focus { outline: 2px solid var(--primary); border-color: transparent; }
  label.f { display:block; color:var(--muted); font-size:13px; margin: 12px 0 5px; }
  .grid2 { display:grid; grid-template-columns: 1fr 1fr; gap: 0 14px; }
  .grid2 input, .full { width:100%; }
  button, .btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:44px; padding: 0 16px; border-radius:10px; font: inherit; font-weight:600; cursor:pointer;
                 background: var(--primary); color:#fff; border:1px solid var(--primary); text-decoration:none; }
  button.ghost { background: transparent; color: var(--text); border-color: var(--line); font-weight:500; }
  button.danger { background: transparent; color: var(--err); border-color: #5a2a2a; font-weight:500; }
  button.small { min-height:34px; padding: 0 12px; font-size:13px; }
  button.icon { width:44px; padding:0; background:transparent; border-color: var(--line); color: var(--text); font-size:18px; }
  button:disabled { opacity:.45; cursor:default; }
  button.icon.busy { color: var(--primary); }
  button.icon.busy span { display:inline-block; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .stamp { color: var(--muted); font-size: 12px; font-weight: 400; margin-left: 6px; }
  button.wide { width:100%; }

  .pill { display:inline-block; padding: 1px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space:nowrap; vertical-align: middle; }
  .pill.on { background: var(--ok-soft); color: var(--ok); }
  .pill.more { background: #22314a; color: var(--muted); }
  .pill.warn { background: var(--err-soft); color: var(--err); }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; vertical-align: 1px; background:#5b6678; }
  .dot.live { background: var(--ok); } .dot.today { background: var(--warn); }
  .server .dim { color: var(--muted); }

  /* Device list: a table on wide screens, cards on phones (same markup). */
  .list-head, .dev { display:grid; grid-template-columns: 168px minmax(0,1fr) minmax(0,1.3fr) minmax(0,1.3fr) 96px minmax(0,1.3fr); gap: 10px; align-items:center; }
  .list-head { color: var(--muted); font-size: 12px; padding: 0 14px 8px; }
  .dev { background: var(--card); border:1px solid var(--line); border-radius: 12px; padding: 12px 14px; margin-bottom: 8px; cursor:pointer; }
  .dev:hover { border-color: #33476a; background: #162236; }
  .dev > div { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .dev .c-user b { font-weight:600; }
  .dev .c-result { font-size: 13px; }
  .dev .c-note { grid-column: 2 / -1; color: var(--muted); font-size: 12px; margin-top: -6px; }
  .dev .c-note::before { content: "✎ "; }
  .note-edit { display:flex; gap: 8px; flex-wrap: wrap; align-items:center; }
  .note-edit input { flex: 1 1 220px; }
  .empty { text-align:center; color: var(--muted); padding: 28px 10px; }
  .empty i { display:block; font-style:normal; font-size: 26px; margin-bottom: 6px; }

  /* Device view */
  .devbar { position: sticky; top: 61px; z-index: 5; display:flex; align-items:center; gap:10px; background: rgba(11,18,32,.94); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
            margin: -18px -16px 14px; padding: 10px 16px; border-bottom:1px solid var(--line2); }
  .devbar .code { font-size: 18px; }
  .devbar .sub { font-size: 12px; color: var(--muted); }
  dl.info { display:grid; grid-template-columns: max-content minmax(0,1fr); gap: 8px 18px; margin: 0; }
  dl.info dt { color: var(--muted); }
  dl.info dd { margin: 0; min-width:0; overflow-wrap:anywhere; }
  ul.results { margin: 0; padding-left: 18px; }
  .accs { display:grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }
  .acc { background: var(--card); border:1px solid var(--line); border-radius: 12px; padding: 12px 14px; }
  .acc.active { border-color: #1f6b4c; }
  .acc .top { display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .acc .name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .acc .sub { color: var(--muted); font-size: 13px; margin-top: 2px; overflow-wrap:anywhere; }
  .acc .actions { display:flex; gap:8px; margin-top: 10px; flex-wrap:wrap; }
  .acc .actions button { flex:1; }
  .acc input { width:100%; }

  .tabs { display:flex; gap:8px; overflow-x:auto; padding: 2px 2px 10px; margin: 18px 0 4px; scrollbar-width: none; }
  .tabs::-webkit-scrollbar { display:none; }
  .tabs button { flex:none; min-height:38px; border-radius:999px; background: transparent; border:1px solid var(--line); color: var(--muted); font-weight:500; }
  .tabs button.on { background: var(--primary-soft); border-color: var(--primary); color: #d6e9ff; }

  .set-grid { display:grid; grid-template-columns: 1fr 1fr; gap: 0 28px; }
  .set { display:flex; align-items:center; justify-content:space-between; gap:12px; padding: 10px 0; border-bottom: 1px solid var(--line2); }
  .set > span { flex:1; }
  .set select { min-width: 150px; }
  .hint { color: var(--muted); font-size: 12px; margin-top: 3px; }
  input.switch { appearance:none; -webkit-appearance:none; width: 46px; height: 28px; min-height: 0; padding:0; border-radius: 14px; background: #3a4658; border: 0; position: relative; cursor:pointer; flex:none; transition: background .15s; }
  input.switch::after { content:""; position:absolute; top:3px; left:3px; width:22px; height:22px; border-radius:50%; background:#fff; transition: left .15s; }
  input.switch:checked { background: var(--primary); }
  input.switch:checked::after { left: 21px; }
  input.switch:disabled { opacity:.4; }
  .checks { display:grid; grid-template-columns: repeat(auto-fill, minmax(165px, 1fr)); gap: 0 12px; max-height: 300px; overflow:auto; border:1px solid var(--line); border-radius:10px; padding:6px 10px; }
  .checks label { display:flex; gap:8px; align-items:center; font-size:14px; padding: 6px 0; cursor:pointer; }
  .checks input { min-height:0; width:18px; height:18px; accent-color: var(--primary); }
  .sendbar { display:flex; align-items:center; gap:12px; margin-top: 16px; flex-wrap:wrap; }
  .actions-list { display:grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .action { display:flex; flex-direction:column; align-items:flex-start; gap:4px; text-align:left; min-height: 74px; padding: 12px 14px; background: var(--card2); border:1px solid var(--line); color: var(--text); font-weight:600; }
  .action span { color: var(--muted); font-weight:400; font-size:13px; }
  textarea { width:100%; min-height: 120px; resize: vertical; background: var(--card2); color: var(--text); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; font: inherit; }
  textarea:focus { outline: 2px solid var(--primary); border-color: transparent; }
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin: 0 0 10px; }
  pre.log { background: var(--card2); border:1px solid var(--line); border-radius:10px; padding:12px; max-height:60vh; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font: 12px/1.5 ui-monospace, Menlo, monospace; margin: 0; }

  .toast { position: fixed; left: 50%; bottom: calc(18px + env(safe-area-inset-bottom)); transform: translateX(-50%); z-index: 50; max-width: min(560px, calc(100% - 24px)); width: max-content;
           background: #1b2638; border:1px solid var(--line); color: var(--text); border-radius: 12px; padding: 12px 16px; font-size: 14px; box-shadow: 0 8px 30px rgba(0,0,0,.45); }
  .toast.ok { background: var(--ok-soft); border-color:#1f6b4c; color:#a8f0cc; }
  .toast.err { background: var(--err-soft); border-color:#6a2c35; color:#ffc2c2; }

  @media (max-width: 760px) {
    header.top { padding: 10px 14px; padding-top: max(10px, env(safe-area-inset-top)); }
    .who .email { display:none; }
    main { padding: 14px 12px 90px; }
    .devbar { top: 57px; margin: -14px -12px 12px; padding: 10px 12px; }
    .list-head { display:none; }
    .dev { grid-template-columns: minmax(0,1fr) auto; grid-template-areas: "code seen" "user user" "server server" "model model" "result result" "note note"; row-gap: 2px; }
    .dev .c-code { grid-area: code; } .dev .c-seen { grid-area: seen; text-align:right; font-size: 13px; }
    .dev .c-user { grid-area: user; margin-top: 4px; } .dev .c-server { grid-area: server; font-size: 13px; }
    .dev .c-model { grid-area: model; color: var(--muted); font-size: 13px; }
    .dev .c-result { grid-area: result; font-size: 12px; margin-top: 2px; }
    .dev .c-note { grid-area: note; margin-top: 4px; }
    .dev .c-result:empty, .dev .c-result.none { display:none; }
    .grid2, .set-grid { grid-template-columns: 1fr; }
    dl.info { grid-template-columns: 1fr; gap: 0; }
    dl.info dt { font-size: 12px; margin-top: 8px; }
    .set select { min-width: 0; max-width: 55%; }
  }
</style>
</head>
<body>
<header class="top">
  <img src="/admin/logo.png" alt="">
  <div class="brand"><b>TIM-OK Digital</b><span>Podešavanje sa daljine</span></div>
  <div class="who"><span id="me" class="email"></span><a href="/cdn-cgi/access/logout">Odjavi se</a></div>
</header>
<main>
  <section id="home">
    <div class="card">
      <form id="open-form" class="row" autocomplete="off">
        <input id="code" class="code grow" placeholder="Kod uređaja, npr. K7M-42P" maxlength="8" autocomplete="off" autocapitalize="characters" spellcheck="false">
        <button type="submit">Otvori</button>
      </form>
    </div>
    <div class="row" style="margin: 6px 2px 12px">
      <h2 class="grow">Uređaji <span id="count" class="muted" style="font-weight:400"></span><span id="stamp" class="stamp"></span></h2>
      <input id="filter" placeholder="Traži" autocomplete="off" style="width: 190px">
      <button id="reload" class="icon" title="Osveži listu" aria-label="Osveži listu"><span>⟳</span></button>
    </div>
    <div class="list-head"><span>Kod</span><span>Korisnik</span><span>Server</span><span>Model</span><span>Viđen</span><span>Poslednji rezultat</span></div>
    <div id="list"></div>
  </section>

  <section id="device" class="hidden">
    <div class="devbar">
      <button id="back" class="icon" aria-label="Nazad">←</button>
      <div class="grow"><div id="d-code" class="code"></div><div id="d-sub" class="sub"></div></div>
      <span id="d-stamp" class="stamp"></span>
      <button id="refresh" class="icon" title="Osveži" aria-label="Osveži"><span>⟳</span></button>
    </div>

    <div class="card">
      <dl class="info">
        <dt>Beleška</dt><dd id="d-note"></dd>
        <dt>Model</dt><dd id="d-model"></dd>
        <dt>Sistem</dt><dd id="d-system"></dd>
        <dt>Verzija aplikacije</dt><dd id="d-version"></dd>
        <dt>Podešavanje sa daljine</dt><dd id="d-remote"></dd>
        <dt>Dnevnik grešaka</dt><dd id="d-log"></dd>
        <dt>Na čekanju</dt><dd id="d-pending"></dd>
        <dt>Poslednji rezultati</dt><dd id="d-results"></dd>
      </dl>
    </div>

    <div id="log-box" class="card hidden">
      <div class="row" style="margin-bottom:10px">
        <h2 class="grow">Dnevnik grešaka <span id="log-meta" class="muted" style="font-weight:400; font-size:13px"></span></h2>
        <button id="log-copy" class="ghost small">Kopiraj</button>
        <button id="log-save" class="ghost small">Sačuvaj</button>
        <button id="log-close" class="ghost small">Zatvori</button>
      </div>
      <pre id="log-text" class="log"></pre>
    </div>

    <div id="forms">
      <h3>Nalozi na TV-u</h3>
      <div id="d-accounts" class="accs"></div>

      <div class="tabs" role="tablist">
        <button id="tab-account" class="on">Prijavi nalog</button>
        <button id="tab-server">Promeni server</button>
        <button id="tab-settings">Podešavanja</button>
        <button id="tab-message">Poruka</button>
        <button id="tab-actions">Radnje</button>
      </div>

      <div class="card">
        <form id="f-account" autocomplete="off">
          <div class="grid2">
            <div><label class="f" for="a-server">Server (host:port)</label><input id="a-server" required autocapitalize="off" spellcheck="false"></div>
            <div><label class="f" for="a-name">Naziv naloga (opciono)</label><input id="a-name"></div>
            <div><label class="f" for="a-user">Korisničko ime</label><input id="a-user" required autocomplete="off" autocapitalize="off" spellcheck="false"></div>
            <div><label class="f" for="a-pass">Lozinka</label><input id="a-pass" type="password" required autocomplete="new-password"></div>
          </div>
          <p class="hint" style="margin:12px 0">Nalog se dodaje i uključuje. Isti server i korisnik samo ažuriraju postojeći nalog (npr. nova lozinka). Lozinka se šifruje ovde, u pregledaču.</p>
          <button type="submit" class="wide">Pošalji na TV</button>
        </form>

        <form id="f-server" class="hidden" autocomplete="off">
          <label class="f" for="s-server">Nova adresa servera (host:port)</label>
          <input id="s-server" class="full" required autocapitalize="off" spellcheck="false">
          <p class="hint" style="margin:12px 0">Menja adresu aktivnog naloga. TV prvo proveri nalog na novoj adresi; omiljeni kanali ostaju.</p>
          <button type="submit" class="wide">Pošalji na TV</button>
        </form>

        <form id="f-settings" class="hidden" autocomplete="off">
          <p class="hint" style="margin:0 0 6px">Prikazano je kako je TV trenutno podešen. Šalju se samo izmene.</p>
          <div class="set-grid">
            <div>
              <h3 style="margin-left:0">Reprodukcija</h3>
              <label class="set"><span>Video dekoder</span><select id="st-decoder"><option value="HARDWARE">Hardverski</option><option value="SOFTWARE">Softverski</option></select></label>
              <label class="set"><span>Bafer</span><select id="st-buffer"><option value="AUTO">Automatski</option><option value="SHORT">Kratak</option><option value="LONG">Dug</option></select></label>
              <label class="set"><span>Kompatibilni prikaz videa<div class="hint">Za TV-e sa tragovima menija; na nekim slika trza.</div></span><input type="checkbox" class="switch" id="st-textureVideo"></label>
              <label class="set"><span>Video do rezolucije ekrana</span><input type="checkbox" class="switch" id="st-limitVideo"></label>
              <label class="set"><span>Ispravan dekoder posle standby-a<div class="hint">Amlogic boxovi sa crnom slikom posle standby-a.</div></span><input type="checkbox" class="switch" id="st-standbyAwake"></label>
            </div>
            <div>
              <h3 style="margin-left:0">Mreža i izgled</h3>
              <label class="set"><span>Sigurni DNS<div class="hint">Zaobilazi DNS blokadu (npr. mts).</div></span><input type="checkbox" class="switch" id="st-secureDns"></label>
              <label class="set"><span>Margina ekrana</span><select id="st-screenMargin"><option value="0">0 %</option><option value="2">2 %</option><option value="4">4 %</option><option value="6">6 %</option></select></label>
              <label class="set"><span>Veličina prikaza</span><select id="st-uiScale"><option value="0.7">70 %</option><option value="0.8">80 %</option><option value="0.9">90 %</option><option value="1">100 %</option></select></label>
              <label class="set"><span>Jezik</span><select id="st-language"><option value="">Kao sistem</option><option value="sr">Srpski</option><option value="en">English</option><option value="de">Deutsch</option><option value="sk">Slovenčina</option></select></label>
              <label class="set"><span>Automatsko pokretanje<div class="hint" id="st-autoStart-hint"></div></span><input type="checkbox" class="switch" id="st-autoStart"></label>
            </div>
          </div>
          <h3 style="margin-left:0">TV vodič (aktivni nalog)</h3>
          <label class="f" for="st-epgUrl" style="margin-top:0">Link vodiča (prazno = vodič sa servera)</label>
          <input id="st-epgUrl" class="full" autocapitalize="off" spellcheck="false">
          <div class="hint" id="st-epgUrl-hint"></div>
          <label class="f">Ugrađeni vodiči</label>
          <div class="checks" id="st-epgPresets"></div>
          <div class="sendbar">
            <button type="submit">Pošalji izmene na TV</button>
            <span id="settings-diff" class="muted"></span>
          </div>
        </form>

        <form id="f-message" class="hidden" autocomplete="off">
          <p class="hint" style="margin:0 0 10px">Poruka iskače preko celog ekrana, i preko kanala koji se gleda, i ostaje dok korisnik ne pritisne OK. TV je dobija kad sledeći put proveri komande (dok je aplikacija otvorena najviše 15 min, inače pri sledećem pokretanju); čeka najviše 7 dana.</p>
          <div class="chips">
            <button type="button" class="ghost small" data-tpl="Vaša pretplata ističe za 3 dana. Za produženje javite se na Telegram: t.me/TimOKDigital">Ističe za 3 dana</button>
            <button type="button" class="ghost small" data-tpl="Vaša pretplata ističe sutra. Za produženje javite se na Telegram: t.me/TimOKDigital">Ističe sutra</button>
            <button type="button" class="ghost small" data-tpl="Vaša pretplata je istekla. Za produženje javite se na Telegram: t.me/TimOKDigital">Istekla</button>
          </div>
          <textarea id="m-text" maxlength="500" placeholder="Tekst poruke" required></textarea>
          <div class="sendbar">
            <button type="submit" id="m-send">Pošalji poruku na TV</button>
            <span id="m-count" class="muted"></span>
          </div>
          <div id="m-old" class="hint err hidden"></div>
        </form>

        <div id="f-actions" class="hidden">
          <p class="hint" style="margin:0 0 12px">Radnje se izvršavaju kad TV sledeći put proveri komande.</p>
          <div class="actions-list">
            <button id="act-refresh" class="action">Osveži kanale i vodič<span>Ponovo učitava listu kanala i TV vodič.</span></button>
            <button id="act-update" class="action">Proveri ažuriranje<span>Ako postoji nova verzija, TV je odmah ponudi.</span></button>
            <button id="act-log" class="action">Preuzmi dnevnik grešaka<span>TV šalje dnevnik; otvara se ovde kad stigne.</span></button>
          </div>
        </div>
      </div>
    </div>

    <div class="row" style="justify-content:flex-end; margin-top: 18px">
      <button id="delete" class="danger small">Obriši uređaj sa liste</button>
    </div>
  </section>
</main>
<div id="toast" class="toast hidden" role="status" aria-live="polite"></div>
<script src="/admin/app.js"></script>
</body>
</html>`;

const APP_JS = `"use strict";
const $ = (id) => document.getElementById(id);
let current = null;
let watch = null;
let devices = [];

const ERRORS = {
  auth: "pogrešno korisničko ime ili lozinka",
  expired: "nalog je istekao",
  disabled: "nalog je isključen",
  network: "TV nema internet",
  unreachable: "server nije dostupan",
  bad_response: "server ne odgovara ispravno",
  empty: "server nema kanala",
  decrypt: "TV ne može da dešifruje (ponovo otvorite uređaj i pošaljite opet)",
  no_account: "na TV-u nema tog naloga",
  disabled_on_tv: "podešavanje sa daljine je isključeno na TV-u",
  expired_command: "komanda je zastarela",
  bad_setting: "TV ne prihvata tu vrednost",
  update_unavailable: "provera ažuriranja nije uspela",
  last_account: "to je jedini nalog na TV-u",
  other: "nepoznata greška",
};
const NOTES = {
  no_update: "TV već ima najnoviju verziju",
  update_offered: "nova verzija je ponuđena na TV-u",
  message_shown: "poruka je prikazana na TV-u",
};
const TYPES = {
  set_account: "prijava naloga",
  change_server: "promena servera",
  switch_account: "prebacivanje naloga",
  rename_account: "preimenovanje naloga",
  remove_account: "uklanjanje naloga",
  settings: "podešavanja",
  refresh: "osvežavanje",
  check_update: "provera ažuriranja",
  send_log: "dnevnik grešaka",
  message: "poruka",
};
const SETTING_KEYS = ["decoder", "buffer", "textureVideo", "limitVideo", "standbyAwake",
  "secureDns", "screenMargin", "uiScale", "language", "autoStart"];
const NUMERIC = ["screenMargin", "uiScale"];

function fmtCode(code) { return code ? code.slice(0, 3) + "-" + code.slice(3) : ""; }
function fmtTime(ms) {
  if (!ms) return "—";
  const diff = (Date.now() - ms) / 1000;
  if (diff < 90) return "upravo";
  if (diff < 3600) return Math.round(diff / 60) + " min";
  if (diff < 86400 * 2) return Math.round(diff / 3600) + " h";
  return new Date(ms).toLocaleDateString("sr-Latn");
}
function fmtResult(r) {
  if (!r) return { text: "—", cls: "muted" };
  const what = TYPES[r.type] || "komanda";
  if (r.ok) return { text: what + ": " + (NOTES[r.note] || "uspelo") + " (" + fmtTime(r.at) + ")", cls: "ok" };
  return { text: what + ": " + (ERRORS[r.error] || r.error || ERRORS.other) + " (" + fmtTime(r.at) + ")", cls: "err" };
}
let toastTimer = null;
/** Short message at the bottom of the screen; errors and results stay a little longer. */
function setStatus(text, cls) {
  const t = $("toast");
  clearTimeout(toastTimer);
  if (!text) { t.classList.add("hidden"); return; }
  t.textContent = text;
  t.className = "toast" + (cls === "ok" || cls === "err" ? " " + cls : "");
  toastTimer = setTimeout(() => t.classList.add("hidden"), cls === "muted" ? 6000 : 9000);
}

async function api(path, options) {
  const response = await fetch(path, {
    ...options,
    headers: { "X-Timok-Admin": "1", "Content-Type": "application/json", ...((options && options.headers) || {}) },
    credentials: "same-origin",
  });
  let body = null;
  try { body = await response.json(); } catch (_) {}
  if (!response.ok) throw new Error((body && body.error) || ("HTTP " + response.status));
  return body;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** "http://host:8080" → host, with the scheme (only when https) and port dimmed. */
function serverNode(url) {
  const span = el("span", "server");
  if (!url) { span.textContent = "—"; return span; }
  const m = String(url).match(/^(https?):\\/\\/([^:/]+)(:\\d+)?(.*)$/);
  if (!m) { span.textContent = url; return span; }
  if (m[1] === "https") span.append(el("span", "dim", "https://"));
  span.append(m[2]);
  if (m[3]) span.append(el("span", "dim", m[3]));
  if (m[4] && m[4] !== "/") span.append(el("span", "dim", m[4]));
  return span;
}

// --- Device list ---------------------------------------------------------------------------------------------

function clock() { return new Date().toLocaleTimeString("sr-Latn", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }

/** Spins the button while [work] runs, so a refresh that changes nothing still shows it happened. */
async function busy(button, work) {
  button.classList.add("busy");
  button.disabled = true;
  const started = Date.now();
  try { return await work(); }
  finally {
    // Long enough to be seen even when the answer is instant.
    await new Promise((r) => setTimeout(r, Math.max(0, 400 - (Date.now() - started))));
    button.classList.remove("busy");
    button.disabled = false;
  }
}

async function loadList() {
  try {
    devices = (await api("/admin/api/devices")).devices;
    renderList();
    $("stamp").textContent = "osveženo " + clock();
  } catch (e) {
    const list = $("list"); list.textContent = "";
    list.append(el("div", "empty err", "Greška: " + e.message));
    $("stamp").textContent = "";
  }
}

function crashedRecently(d) { return d.crashAt && Date.now() - d.crashAt < 7 * 86400 * 1000; }

/** Green: seen in the last 20 minutes (app open), yellow: today, gray: earlier. */
function seenNode(ms) {
  const span = el("span");
  const age = ms ? Date.now() - ms : Infinity;
  span.append(el("span", "dot" + (age < 20 * 60000 ? " live" : age < 86400000 ? " today" : "")), fmtTime(ms));
  return span;
}

function cell(row, cls, ...children) {
  const div = el("div", cls);
  div.append(...children);
  row.append(div);
  return div;
}

function renderList() {
  const list = $("list");
  list.textContent = "";
  const q = $("filter").value.trim().toLowerCase().replace(/-/g, "");
  const shown = devices.filter((d) => !q || [d.code, d.model, d.note, d.active && d.active.username, d.active && d.active.server]
    .some((v) => v && String(v).toLowerCase().replace(/-/g, "").includes(q)));
  $("count").textContent = devices.length ? "· " + devices.length : "";
  if (!shown.length) {
    const empty = el("div", "empty");
    empty.append(el("i", null, devices.length ? "⌕" : "📺"),
      devices.length ? "Nijedan uređaj ne odgovara pretrazi." : "Još nijedan TV se nije javio. Kod se pojavi kad korisnik otvori aplikaciju.");
    list.append(empty);
    return;
  }
  for (const d of shown) {
    const row = el("div", "dev");
    const code = cell(row, "c-code", el("span", "code", fmtCode(d.code)));
    if (crashedRecently(d)) code.append(" ", el("span", "pill warn", "pad"));
    if (d.remote === false) code.append(" ", el("span", "pill more", "isključeno"));
    const user = cell(row, "c-user");
    if (d.active) {
      user.append(el("b", null, d.active.username || "?"));
      if (d.active.count > 1) user.append(" ", el("span", "pill more", "+" + (d.active.count - 1)));
    } else user.append(el("span", "muted", d.remote === false ? "—" : "Nema naloga"));
    cell(row, "c-server", d.active ? serverNode(d.active.server) : "");
    cell(row, "c-model", (d.model || "—") + (d.version ? " · " + d.version : ""));
    cell(row, "c-seen", seenNode(d.lastSeen));
    const res = fmtResult(d.result);
    const r = cell(row, "c-result " + (d.result ? res.cls : "none"), d.result ? res.text : "");
    if (d.note) cell(row, "c-note", d.note).title = d.note;
    row.addEventListener("click", () => openDevice(d.code));
    list.append(row);
  }
}

// --- One device ----------------------------------------------------------------------------------------------

function showDevice(on) {
  $("home").classList.toggle("hidden", on);
  $("device").classList.toggle("hidden", !on);
  window.scrollTo(0, 0);
}

async function openDevice(code, keepView) {
  try {
    current = await api("/admin/api/device?code=" + encodeURIComponent(code));
    $("log-box").classList.add("hidden");
    render();
    fillForms();
    $("d-stamp").textContent = "osveženo " + clock();
    if (!keepView) {
      selectTab("account");
      history.pushState({ code: current.code }, "", "#" + current.code);
    }
    showDevice(true);
  } catch (e) {
    setStatus(e.message === "unknown_device" ? "Nema uređaja sa tim kodom." : e.message === "bad_code" ? "Kod ima 6 znakova, npr. K7M-42P." : "Greška: " + e.message, "err");
  }
}

function closeDevice() {
  current = null;
  if (location.hash) history.replaceState(null, "", location.pathname);
  clearInterval(watch);
  showDevice(false);
  loadList();
}

async function reloadDevice() {
  current = await api("/admin/api/device?code=" + encodeURIComponent(current.code));
  render();
  $("d-stamp").textContent = "osveženo " + clock();
}

function activeAccount() {
  const list = (current && current.accounts) || [];
  return list.find((a) => a.active) || list[0] || null;
}

function systemText(info) {
  if (!info || !info.android) return "—";
  const parts = ["Android " + info.android];
  if (info.hardware) parts.push(info.hardware);
  if (info.display) parts.push("ekran " + info.display);
  if (info.heapMb) parts.push(info.heapMb + " MB memorije za aplikaciju");
  return parts.join(" · ");
}

function render() {
  const d = current;
  $("forms").classList.toggle("hidden", d.remote === false);
  $("d-code").textContent = fmtCode(d.code);
  const sub = $("d-sub");
  sub.textContent = "";
  sub.append(seenNode(d.lastSeen), " · " + (d.model || "—"));
  renderNote();
  $("d-model").textContent = d.model || "—";
  $("d-system").textContent = systemText(d.info);
  $("d-version").textContent = d.version || "—";
  $("d-remote").textContent = d.remote === false ? "isključeno na TV-u (TV ne prima komande i ne šalje podatke)" : "dozvoljeno";
  $("d-remote").className = d.remote === false ? "err" : "ok";

  const log = $("d-log");
  log.textContent = "";
  const count = d.info && typeof d.info.logCount === "number" ? d.info.logCount : null;
  log.append(count === null ? "—" : count + (count === 1 ? " događaj" : " događaja") + " na TV-u");
  if (d.crashAt) log.append(" ", el("span", "pill warn", "pad " + fmtTime(d.crashAt)));
  if (d.logAt) {
    log.append(" · poslat " + fmtTime(d.logAt) + " ");
    const show = el("button", "ghost small", "Prikaži");
    show.addEventListener("click", showLog);
    log.append(show);
  }

  const pending = $("d-pending");
  pending.textContent = "";
  if (d.pending && d.pending.length) {
    for (const p of d.pending) {
      const line = el("div");
      line.style.marginBottom = "4px";
      line.append((TYPES[p.type] || "komanda") + ", poslato " + fmtTime(p.created) + " ");
      const cancel = el("button", "ghost small", "Otkaži");
      cancel.addEventListener("click", () => cancelPending(p.id));
      line.append(cancel);
      pending.append(line);
    }
  } else pending.textContent = "—";

  const results = $("d-results");
  results.textContent = "";
  const list = (d.results && d.results.length ? d.results : d.result ? [d.result] : []).slice(0, 5);
  if (!list.length) results.textContent = "—";
  else {
    const ul = el("ul", "results");
    for (const r of list) { const res = fmtResult(r); ul.append(el("li", res.cls, res.text)); }
    results.append(ul);
  }

  renderAccounts();
}

function renderNote() {
  const box = $("d-note");
  box.textContent = "";
  box.append(current.note ? current.note : el("span", "muted", "nema"), " ");
  const edit = el("button", "ghost small", current.note ? "Izmeni" : "Dodaj");
  edit.addEventListener("click", startNote);
  box.append(edit);
}

/** Inline editor; the note is only for the admin and never goes to the TV. */
function startNote() {
  const box = $("d-note");
  box.textContent = "";
  const wrap = el("div", "note-edit");
  const input = el("input");
  input.value = current.note || "";
  input.maxLength = 200;
  input.placeholder = "npr. Petar, komšija sa 3. sprata";
  const save = el("button", "small", "Sačuvaj");
  const cancel = el("button", "ghost small", "Otkaži");
  const code = current.code;
  const submit = () => busy(save, async () => {
    try {
      const r = await api("/admin/api/note?code=" + encodeURIComponent(code), { method: "PUT", body: JSON.stringify({ note: input.value }) });
      const d = devices.find((x) => x.code === code);
      if (d) d.note = r.note;
      if (current && current.code === code) { current.note = r.note; renderNote(); }
      setStatus(r.note ? "Beleška sačuvana." : "Beleška obrisana.", "ok");
    } catch (e) {
      setStatus("Greška: " + e.message, "err");
    }
  });
  save.addEventListener("click", submit);
  cancel.addEventListener("click", renderNote);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); if (e.key === "Escape") renderNote(); });
  wrap.append(input, save, cancel);
  box.append(wrap);
  input.focus();
}

function renderAccounts() {
  const d = current;
  const list = $("d-accounts");
  list.textContent = "";
  if (!d.accounts || !d.accounts.length) {
    list.append(el("div", "acc muted", d.remote === false ? "TV ne šalje podatke dok je podešavanje sa daljine isključeno." : "Na TV-u nema naloga. Dodajte ga ispod, u kartici „Prijavi nalog“."));
    return;
  }
  for (const a of d.accounts) {
    const card = el("div", "acc" + (a.active ? " active" : ""));
    const top = el("div", "top");
    const name = el("div", "name" + (a.name ? "" : " muted"), a.name || "Bez naziva");
    top.append(name);
    if (a.active) top.append(el("span", "pill on", "aktivan"));
    const sub = el("div", "sub");
    sub.append(el("b", null, a.username || "?"), " · ", serverNode(a.server));
    const actions = el("div", "actions");
    if (!a.active) {
      const use = el("button", "ghost small", "Uključi");
      use.addEventListener("click", () => sendPlain("switch_account", { server: a.server, username: a.username }));
      actions.append(use);
    }
    const rename = el("button", "ghost small", "Preimenuj");
    rename.addEventListener("click", () => startRename(name, a));
    actions.append(rename);
    const remove = el("button", "danger small", "Ukloni");
    remove.addEventListener("click", () => confirmRemove(actions, a));
    actions.append(remove);
    card.append(top, sub, actions);
    list.append(card);
  }
}

function startRename(nameNode, account) {
  const input = el("input");
  input.value = account.name || "";
  input.maxLength = 64;
  let done = false;
  const save = () => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (name && name !== account.name) sendPlain("rename_account", { server: account.server, username: account.username, name });
    else renderAccounts();
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); if (e.key === "Escape") { done = true; renderAccounts(); } });
  input.addEventListener("blur", save);
  nameNode.replaceWith(input);
  input.focus();
  input.select();
}

// An inline second tap instead of confirm(): removing an account also drops its favorites on the TV.
function confirmRemove(actions, account) {
  actions.textContent = "";
  const yes = el("button", "danger small", "Da, ukloni");
  yes.addEventListener("click", () => sendPlain("remove_account", { server: account.server, username: account.username }));
  const no = el("button", "ghost small", "Ne");
  no.addEventListener("click", renderAccounts);
  const q = el("div", "err", "Ukloniti nalog i njegove omiljene kanale sa TV-a?");
  q.style.width = "100%";
  q.style.fontSize = "13px";
  actions.append(q, yes, no);
}


// --- Forms ---------------------------------------------------------------------------------------------------

function fillForms() {
  // Start from the TV's current server: usually only the account or the address changes.
  const active = activeAccount();
  $("a-server").value = active ? active.server : "";
  $("s-server").value = active ? active.server : "";
  $("m-text").value = "";
  fillSettings();
  fillMessage();
}

// Messages need app 0.6.2; older versions answer an unknown command with an error.
const MESSAGE_SINCE = [0, 6, 2];
function supportsMessages(version) {
  const v = String(version || "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((v[i] || 0) !== MESSAGE_SINCE[i]) return (v[i] || 0) > MESSAGE_SINCE[i];
  return true;
}

function fillMessage() {
  const ok = supportsMessages(current && current.version);
  $("m-send").disabled = !ok;
  $("m-old").classList.toggle("hidden", ok);
  $("m-old").textContent = ok ? "" : "TV ima verziju " + ((current && current.version) || "?") + ". Poruke rade od verzije 0.6.2; prvo ga ažurirajte (Radnje → Proveri ažuriranje).";
  updateCount();
}

function updateCount() {
  const n = $("m-text").value.length;
  $("m-count").textContent = n ? n + " / 500" : "";
}

function fillSettings() {
  const s = (current && current.settings) || {};
  const known = Object.keys(s).length > 0;
  $("tab-settings").disabled = !known;
  for (const key of SETTING_KEYS) {
    const input = $("st-" + key);
    if (!(key in s)) { input.disabled = true; continue; }
    input.disabled = false;
    if (input.type === "checkbox") input.checked = !!s[key];
    else input.value = String(s[key]);
  }
  $("st-autoStart-hint").textContent = s.autoStartNeedsGrant
    ? "Na ovom TV-u automatsko pokretanje traži i dozvolu koju korisnik mora da odobri na TV-u."
    : "";
  $("st-epgUrl").value = s.epgUrl || "";
  $("st-epgUrl").disabled = !("epgUrl" in s);
  $("st-epgUrl-hint").textContent = s.epgUrlMasked
    ? "Link sadrži korisničko ime ili lozinku, pa je ovde skraćen (***). Menjajte ga samo ako šaljete ceo novi link."
    : "";
  const box = $("st-epgPresets");
  box.textContent = "";
  const chosen = new Set(s.epgPresets || []);
  for (const option of current.epgOptions || []) {
    const [id, label] = option.split("|");
    const row = el("label");
    const check = el("input");
    check.type = "checkbox";
    check.value = id;
    check.checked = chosen.has(id);
    row.append(check, " " + (label || id));
    box.append(row);
  }
  updateDiff();
}

/** Settings that differ from what the TV reported. */
function settingsDiff() {
  const s = (current && current.settings) || {};
  const out = {};
  for (const key of SETTING_KEYS) {
    const input = $("st-" + key);
    if (input.disabled || !(key in s)) continue;
    let value = input.type === "checkbox" ? input.checked : input.value;
    if (NUMERIC.includes(key)) value = Number(value);
    if (value !== s[key]) out[key] = value;
  }
  if ("epgUrl" in s) {
    const url = $("st-epgUrl").value.trim();
    if (url !== (s.epgUrl || "")) out.epgUrl = url;
  }
  if (current && current.epgOptions && current.epgOptions.length) {
    const ids = Array.from($("st-epgPresets").querySelectorAll("input:checked"), (c) => c.value).sort();
    const before = (s.epgPresets || []).slice().sort();
    if (ids.join(",") !== before.join(",")) out.epgPresets = ids;
  }
  return out;
}

function updateDiff() {
  const n = Object.keys(settingsDiff()).length;
  $("settings-diff").textContent = n ? n + (n === 1 ? " izmena" : " izmene") : "nema izmena";
  $("f-settings").querySelector("button[type=submit]").disabled = n === 0;
}

function b64(bytes) { let s = ""; new Uint8Array(bytes).forEach((b) => { s += String.fromCharCode(b); }); return btoa(s); }
function unb64(text) { return Uint8Array.from(atob(text), (c) => c.charCodeAt(0)); }

// Hybrid encryption for the TV: AES-256-GCM for the data, its key wrapped with the TV's RSA key (OAEP, SHA-1,
// the variant every Android Keystore supports). Only that TV holds the private key.
async function encryptFor(publicKey, data) {
  const rsa = await crypto.subtle.importKey("spki", unb64(publicKey), { name: "RSA-OAEP", hash: "SHA-1" }, false, ["encrypt"]);
  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const c = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, new TextEncoder().encode(JSON.stringify(data)));
  const k = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsa, await crypto.subtle.exportKey("raw", aes));
  return { k: b64(k), iv: b64(iv), c: b64(c) };
}

const SENT_TEXT = "Poslato. TV ga preuzima za najviše 30 s na ekranu za prijavu ili posle prethodne komande, inače do 15 min (ili odmah po pokretanju aplikacije).";

function sendError(e) {
  const known = { remote_disabled: "Podešavanje sa daljine je isključeno na tom TV-u.", queue_full: "Na čekanju je već 10 komandi." };
  setStatus(known[e.message] || "Greška: " + e.message, "err");
}

async function sendSealed(type, data, form) {
  if (!current) return;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  setStatus("Šifrujem i šaljem…", "muted");
  try {
    const payload = await encryptFor(current.publicKey, { v: 1, type, at: Date.now(), ...data });
    const { id } = await api("/admin/api/command", { method: "POST", body: JSON.stringify({ code: current.code, type, payload }) });
    form.reset();
    fillForms();
    setStatus(SENT_TEXT, "muted");
    await reloadDevice();
    waitForResult(id);
  } catch (e) {
    sendError(e);
  } finally {
    button.disabled = false;
  }
}

async function sendPlain(type, data) {
  if (!current) return;
  setStatus("Šaljem…", "muted");
  try {
    const { id } = await api("/admin/api/command", { method: "POST", body: JSON.stringify({ code: current.code, type, data }) });
    setStatus(SENT_TEXT, "muted");
    await reloadDevice();
    waitForResult(id);
    return true;
  } catch (e) {
    sendError(e);
    renderAccounts();
    return false;
  }
}

function waitForResult(cmdId) {
  clearInterval(watch);
  const started = Date.now();
  watch = setInterval(async () => {
    if (!current || Date.now() - started > 20 * 60 * 1000) { clearInterval(watch); return; }
    try {
      await reloadDevice();
      const done = (current.results || []).find((r) => r.cmd === cmdId) || (current.result && current.result.cmd === cmdId ? current.result : null);
      if (done) {
        clearInterval(watch);
        const res = fmtResult(done);
        setStatus(res.text, res.cls);
        // The TV reports its new accounts and settings before acknowledging.
        fillForms();
        if (done.type === "send_log" && done.ok) showLog();
        loadList();
      }
    } catch (_) {}
  }, 5000);
}

async function cancelPending(id) {
  if (!current) return;
  try {
    await api("/admin/api/command?code=" + current.code + "&id=" + encodeURIComponent(id), { method: "DELETE" });
    await reloadDevice();
    setStatus("Otkazano.", "muted");
  } catch (e) { setStatus("Greška: " + e.message, "err"); }
}

// --- Error log -----------------------------------------------------------------------------------------------

let logText = "";

async function showLog() {
  if (!current) return;
  try {
    const log = await api("/admin/api/log?code=" + current.code);
    logText = log.text || "";
    $("log-meta").textContent = "· " + (log.reason === "crash" ? "poslat posle pada" : "poslat na zahtev") + ", " + fmtTime(log.at);
    $("log-text").textContent = logText || "(prazan)";
    $("log-box").classList.remove("hidden");
    $("log-box").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    setStatus(e.message === "no_log" ? "Dnevnik još nije poslat (čuva se 7 dana)." : "Greška: " + e.message, "err");
  }
}

function saveLog() {
  const blob = new Blob([logText], { type: "text/plain;charset=utf-8" });
  const a = el("a");
  a.href = URL.createObjectURL(blob);
  a.download = "timok-dnevnik-" + (current ? current.code : "") + ".txt";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// --- Wiring --------------------------------------------------------------------------------------------------

const TABS = ["account", "server", "settings", "message", "actions"];
function selectTab(name) {
  for (const t of TABS) {
    $("tab-" + t).classList.toggle("on", t === name);
    $("f-" + t).classList.toggle("hidden", t !== name);
  }
}

$("open-form").addEventListener("submit", (e) => { e.preventDefault(); openDevice($("code").value); });
$("refresh").addEventListener("click", () => current && busy($("refresh"), () => openDevice(current.code, true)));
$("back").addEventListener("click", () => { if (history.state && history.state.code) history.back(); else closeDevice(); });
window.addEventListener("popstate", () => { if (current) closeDevice(); });
$("reload").addEventListener("click", () => busy($("reload"), loadList));
// The list refreshes itself while it is on screen, so a TV that just opened the app shows up without a click.
setInterval(() => { if (!current && document.visibilityState === "visible") loadList(); }, 30000);
document.addEventListener("visibilitychange", () => { if (!current && document.visibilityState === "visible") loadList(); });
$("filter").addEventListener("input", renderList);
for (const t of TABS) $("tab-" + t).addEventListener("click", () => selectTab(t));
$("delete").addEventListener("click", async () => {
  if (!current || !confirm("Obrisati uređaj " + fmtCode(current.code) + " sa liste? TV odmah dobija novi kod.")) return;
  try { await api("/admin/api/device?code=" + current.code, { method: "DELETE" }); setStatus("Uređaj je obrisan.", "ok"); closeDevice(); }
  catch (e) { setStatus("Greška: " + e.message, "err"); }
});
$("f-account").addEventListener("submit", (e) => {
  e.preventDefault();
  sendSealed("set_account", { server: $("a-server").value.trim(), username: $("a-user").value.trim(), password: $("a-pass").value, name: $("a-name").value.trim() }, e.target);
});
$("f-message").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("m-text").value.trim();
  if (!text || !supportsMessages(current && current.version)) return;
  busy($("m-send"), async () => {
    if (!(await sendPlain("message", { text }))) return;
    $("m-text").value = "";
    updateCount();
  });
});
$("m-text").addEventListener("input", updateCount);
for (const b of document.querySelectorAll("[data-tpl]")) {
  b.addEventListener("click", () => { $("m-text").value = b.dataset.tpl; updateCount(); $("m-text").focus(); });
}
$("f-server").addEventListener("submit", (e) => {
  e.preventDefault();
  sendSealed("change_server", { server: $("s-server").value.trim() }, e.target);
});
$("f-settings").addEventListener("input", updateDiff);
$("f-settings").addEventListener("change", updateDiff);
$("f-settings").addEventListener("submit", (e) => {
  e.preventDefault();
  const diff = settingsDiff();
  if (Object.keys(diff).length) sendPlain("settings", diff);
});
$("act-refresh").addEventListener("click", () => sendPlain("refresh", null));
$("act-update").addEventListener("click", () => sendPlain("check_update", null));
$("act-log").addEventListener("click", () => sendPlain("send_log", null));
$("log-save").addEventListener("click", saveLog);
$("log-copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(logText); setStatus("Dnevnik je kopiran.", "ok"); }
  catch (_) { setStatus("Kopiranje nije dozvoljeno u ovom pregledaču.", "err"); }
});
$("log-close").addEventListener("click", () => $("log-box").classList.add("hidden"));
api("/admin/api/me").then((me) => { $("me").textContent = me.email || ""; }).catch(() => {});
loadList();
// A link with #CODE opens that device directly.
if (/^#[0-9A-Z]{6}$/.test(location.hash)) openDevice(location.hash.slice(1));
`;

// --- Images (TIM-OK logo from the Android app, resized; base64 PNG) ---------------------------------------

const ASSETS = {
  "/admin/logo.png": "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",
  "/admin/favicon.png": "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",
  "/admin/icon-180.png": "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",
  "/admin/icon-192.png": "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",
};

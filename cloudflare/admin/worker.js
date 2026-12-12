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
const MAX_QUEUE = 10;
// Encrypted in the browser (carry account data or a password).
const SEALED_TYPES = ["set_account", "change_server"];
// Plain: they only name an account the TV already reports, or carry settings.
const PLAIN_TYPES = ["switch_account", "rename_account", "remove_account", "settings", "refresh", "check_update", "send_log"];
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
      if (request.method === "GET" && (path === "/" || path === "/admin")) return html(PAGE);
      if (request.method === "GET" && path === "/admin/app.js") return script(APP_JS);
      if (path.startsWith("/admin/api/")) {
        // A custom header cannot be sent cross-site without a CORS preflight, which this Worker never allows.
        if (request.method !== "GET" && request.headers.get("X-Timok-Admin") !== "1") throw new HttpError(403, "forbidden");
        if (request.method === "GET" && path === "/admin/api/devices") return await listDevices(env);
        if (request.method === "GET" && path === "/admin/api/device") return await getDevice(env, url.searchParams.get("code"));
        if (request.method === "POST" && path === "/admin/api/command") return await sendCommand(request, env, email);
        if (request.method === "DELETE" && path === "/admin/api/command") return await cancelCommand(env, url.searchParams);
        if (request.method === "DELETE" && path === "/admin/api/device") return await deleteDevice(env, url.searchParams.get("code"));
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
  return json({ ...visible, pending: queue.map((c) => ({ id: c.id, type: c.type, created: c.created })) });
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
  await env.DEVICES.put(key, JSON.stringify({ items: queue }), { expirationTtl: COMMAND_TTL_S });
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
  if (left.length) await env.DEVICES.put(key, JSON.stringify({ items: left }), { expirationTtl: COMMAND_TTL_S });
  else await env.DEVICES.delete(key);
  return json({ ok: true });
}

async function deleteDevice(env, code) {
  const record = await deviceByCode(env, code);
  await env.DEVICES.delete(`cmd:${record.secretHash}`);
  await env.DEVICES.delete(`code:${record.code}`);
  await env.DEVICES.delete(`log:${record.id}`);
  await env.DEVICES.delete(`dev:${record.id}`);
  return json({ ok: true });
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
        "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}

function script(body) {
  return new Response(body, { headers: { ...SECURITY_HEADERS, "Content-Type": "text/javascript; charset=utf-8" } });
}

// --- Page ---------------------------------------------------------------------------------------------------

const PAGE = `<!DOCTYPE html>
<html lang="sr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TIMOK – podešavanje sa daljine</title>
<style>
  :root { color-scheme: dark; --bg:#0b1220; --card:#131d2e; --line:#24324a; --text:#e8eef8; --muted:#8fa0b8; --accent:#f28c28; --ok:#3ecf8e; --err:#ff6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  main { max-width: 980px; margin: 0 auto; padding: 28px 20px 60px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 0 0 12px; }
  p.sub { color: var(--muted); margin: 0 0 24px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 18px; margin-bottom: 18px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  input, select { background:#0e1726; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:9px 11px; font:inherit; min-width:0; }
  input:focus, select:focus { outline: 2px solid var(--accent); border-color: transparent; }
  label { display:block; color:var(--muted); font-size:13px; margin: 10px 0 4px; }
  .grid { display:grid; grid-template-columns: 1fr 1fr; gap: 0 14px; }
  .grid input { width:100%; }
  button { background:var(--accent); color:#111; border:0; border-radius:8px; padding:9px 16px; font:inherit; font-weight:600; cursor:pointer; }
  button.ghost { background:transparent; color:var(--text); border:1px solid var(--line); font-weight:500; }
  button.danger { background:transparent; color:var(--err); border:1px solid #5a2a2a; font-weight:500; }
  button:disabled { opacity:.5; cursor:default; }
  table { width:100%; border-collapse: collapse; }
  th, td { text-align:left; padding: 8px 6px; border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-weight: 500; font-size: 13px; }
  tr.dev { cursor:pointer; }
  tr.dev:hover td { background: #182439; }
  .code { font-family: ui-monospace, Menlo, monospace; letter-spacing: 1px; font-weight: 600; }
  .user { font-weight: 600; }
  .server { font-family: ui-monospace, Menlo, monospace; font-size: 13px; }
  .server .dim { color: var(--muted); }
  .pill { display:inline-block; padding: 1px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .pill.on { background: rgba(62,207,142,.15); color: var(--ok); }
  .pill.more { background: #22314a; color: var(--muted); margin-left: 6px; }
  h3 { font-size: 14px; color: var(--muted); font-weight: 500; margin: 16px 0 6px; }
  table.accounts td, table.accounts th { padding: 7px 6px; }
  .muted { color: var(--muted); }
  .ok { color: var(--ok); }
  .err { color: var(--err); }
  .tabs { display:flex; gap:8px; margin-bottom: 4px; }
  .tabs button { background:transparent; color:var(--muted); border:1px solid var(--line); font-weight:500; }
  .tabs button.on { color:#111; background: var(--accent); border-color: var(--accent); font-weight:600; }
  dl { display:grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0 0 8px; }
  dt { color: var(--muted); }
  dd { margin: 0; }
  #status { min-height: 22px; margin-top: 12px; }
  .hidden { display:none; }
  .actions { display:flex; gap:6px; justify-content:flex-end; }
  button.small { padding: 3px 10px; font-size: 13px; }
  .pill.warn { background: rgba(255,107,107,.15); color: var(--err); margin-left: 6px; }
  .checks { display:grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 2px 12px; max-height: 260px; overflow:auto; border:1px solid var(--line); border-radius:8px; padding:8px 10px; }
  .checks label, label.check { display:flex; gap:8px; align-items:center; color: var(--text); font-size:14px; margin: 3px 0; }
  .settings-grid { display:grid; grid-template-columns: 1fr 1fr; gap: 4px 24px; }
  .settings-grid select { width:100%; }
  .hint { color: var(--muted); font-size: 12px; margin-top: 2px; }
  pre.log { background:#0e1726; border:1px solid var(--line); border-radius:8px; padding:12px; max-height:480px; overflow:auto; white-space:pre-wrap; font: 12px/1.45 ui-monospace, Menlo, monospace; }
  ul.results { margin: 0; padding-left: 18px; }
</style>
</head>
<body>
<main>
  <h1>TIMOK Player – podešavanje sa daljine</h1>
  <p class="sub">Korisnik vam pročita kod uređaja sa ekrana za prijavu ili iz Podešavanja → Nalog.</p>

  <div class="card">
    <div class="row">
      <input id="code" class="code" placeholder="Kod uređaja (npr. K7M-42P)" maxlength="8" autocomplete="off">
      <button id="open">Otvori</button>
    </div>
  </div>

  <div id="device" class="card hidden">
    <div class="row" style="justify-content:space-between">
      <h2>Uređaj <span id="d-code" class="code"></span></h2>
      <div class="row">
        <button id="refresh" class="ghost">Osveži</button>
        <button id="delete" class="danger">Obriši uređaj</button>
      </div>
    </div>
    <dl>
      <dt>Model</dt><dd id="d-model"></dd>
      <dt>Sistem</dt><dd id="d-system"></dd>
      <dt>Verzija aplikacije</dt><dd id="d-version"></dd>
      <dt>Poslednji put viđen</dt><dd id="d-seen"></dd>
      <dt>Podešavanje sa daljine</dt><dd id="d-remote"></dd>
      <dt>Dnevnik grešaka</dt><dd id="d-log"></dd>
      <dt>Na čekanju</dt><dd id="d-pending"></dd>
      <dt>Poslednji rezultati</dt><dd id="d-results"></dd>
    </dl>

    <div id="forms">
      <h3>Nalozi na TV-u</h3>
      <table class="accounts">
        <thead><tr><th>Naziv</th><th>Korisničko ime</th><th>Server</th><th></th><th></th></tr></thead>
        <tbody id="d-accounts"></tbody>
      </table>

      <div class="tabs" style="margin-top:18px">
        <button id="tab-account" class="on">Prijavi nalog</button>
        <button id="tab-server">Promeni server</button>
        <button id="tab-settings">Podešavanja</button>
        <button id="tab-actions">Radnje</button>
      </div>
      <form id="f-account" autocomplete="off">
        <div class="grid">
          <div><label for="a-server">Server (host:port)</label><input id="a-server" required></div>
          <div><label for="a-name">Naziv naloga (opciono)</label><input id="a-name"></div>
          <div><label for="a-user">Korisničko ime</label><input id="a-user" required autocomplete="off"></div>
          <div><label for="a-pass">Lozinka</label><input id="a-pass" type="password" required autocomplete="new-password"></div>
        </div>
        <p class="muted" style="margin:12px 0">Nalog se dodaje i uključuje. Isti server i korisnik samo ažuriraju postojeći nalog (npr. nova lozinka).</p>
        <button type="submit">Pošalji na TV</button>
      </form>
      <form id="f-server" class="hidden" autocomplete="off">
        <label for="s-server">Nova adresa servera (host:port)</label>
        <input id="s-server" required style="width:100%">
        <p class="muted" style="margin:12px 0">Menja adresu aktivnog naloga na TV-u. Nalog se prvo proveri na novoj adresi; omiljeni kanali ostaju.</p>
        <button type="submit">Pošalji na TV</button>
      </form>
      <form id="f-settings" class="hidden" autocomplete="off">
        <p class="muted" style="margin:8px 0 4px">Prikazano je kako je TV trenutno podešen. Šalju se samo izmenjene stavke.</p>
        <div class="settings-grid">
          <div>
            <h3>Reprodukcija</h3>
            <label for="st-decoder">Video dekoder</label>
            <select id="st-decoder"><option value="HARDWARE">Hardverski</option><option value="SOFTWARE">Softverski</option></select>
            <label for="st-buffer">Bafer</label>
            <select id="st-buffer"><option value="AUTO">Automatski</option><option value="SHORT">Kratak</option><option value="LONG">Dug</option></select>
            <label class="check"><input type="checkbox" id="st-textureVideo"> Kompatibilni prikaz videa</label>
            <div class="hint">Za TV-e na kojima ostaju tragovi menija. Na nekim TV-ima slika tada trza.</div>
            <label class="check"><input type="checkbox" id="st-limitVideo"> Video do rezolucije ekrana</label>
            <label class="check"><input type="checkbox" id="st-standbyAwake"> Ispravan dekoder posle standby-a</label>
            <div class="hint">Za Amlogic boxove kojima posle standby-a ostaje crna slika.</div>
          </div>
          <div>
            <h3>Mreža i izgled</h3>
            <label class="check"><input type="checkbox" id="st-secureDns"> Sigurni DNS</label>
            <div class="hint">Zaobilazi DNS blokadu (npr. mts).</div>
            <label for="st-screenMargin">Margina ekrana</label>
            <select id="st-screenMargin"><option value="0">0 %</option><option value="2">2 %</option><option value="4">4 %</option><option value="6">6 %</option></select>
            <label for="st-uiScale">Veličina prikaza</label>
            <select id="st-uiScale"><option value="0.7">70 %</option><option value="0.8">80 %</option><option value="0.9">90 %</option><option value="1">100 %</option></select>
            <label for="st-language">Jezik</label>
            <select id="st-language"><option value="">Kao sistem</option><option value="sr">Srpski</option><option value="en">English</option><option value="de">Deutsch</option><option value="sk">Slovenčina</option></select>
            <label class="check"><input type="checkbox" id="st-autoStart"> Automatsko pokretanje</label>
            <div class="hint" id="st-autoStart-hint"></div>
          </div>
        </div>
        <h3>TV vodič (aktivni nalog)</h3>
        <label for="st-epgUrl">Link vodiča (prazno = vodič sa servera)</label>
        <input id="st-epgUrl" style="width:100%">
        <div class="hint" id="st-epgUrl-hint"></div>
        <label>Ugrađeni vodiči</label>
        <div class="checks" id="st-epgPresets"></div>
        <div class="row" style="margin-top:14px">
          <button type="submit">Pošalji izmene na TV</button>
          <span id="settings-diff" class="muted"></span>
        </div>
      </form>
      <div id="f-actions" class="hidden">
        <p class="muted" style="margin:8px 0 12px">Radnje se izvršavaju kad TV sledeći put proveri komande.</p>
        <div class="row">
          <button id="act-refresh" class="ghost">Osveži kanale i vodič</button>
          <button id="act-update" class="ghost">Proveri ažuriranje</button>
          <button id="act-log" class="ghost">Preuzmi dnevnik grešaka</button>
        </div>
      </div>
    </div>
    <div id="status"></div>

    <div id="log-box" class="hidden">
      <div class="row" style="justify-content:space-between; margin-top:14px">
        <h3 style="margin:0">Dnevnik grešaka <span id="log-meta" class="muted"></span></h3>
        <div class="row"><button id="log-save" class="ghost small">Sačuvaj kao fajl</button><button id="log-close" class="ghost small">Zatvori</button></div>
      </div>
      <pre id="log-text" class="log"></pre>
    </div>
  </div>

  <div class="card">
    <div class="row" style="justify-content:space-between">
      <h2>Uređaji</h2>
      <div class="row">
        <input id="filter" placeholder="Traži (kod, korisnik, server, model)" autocomplete="off">
        <button id="reload" class="ghost">Osveži listu</button>
      </div>
    </div>
    <table>
      <thead><tr><th>Kod</th><th>Korisnik</th><th>Server</th><th>Model</th><th>Verzija</th><th>Viđen</th><th>Daljinsko</th><th>Poslednji rezultat</th></tr></thead>
      <tbody id="list"></tbody>
    </table>
  </div>
</main>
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
function setStatus(text, cls) { const s = $("status"); s.textContent = text; s.className = cls || ""; }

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

async function loadList() {
  try {
    devices = (await api("/admin/api/devices")).devices;
    renderList();
  } catch (e) {
    const tbody = $("list"); tbody.textContent = "";
    const tr = tbody.insertRow(); const td = tr.insertCell(); td.colSpan = 8; td.className = "err";
    td.textContent = "Greška: " + e.message;
  }
}

function crashedRecently(d) { return d.crashAt && Date.now() - d.crashAt < 7 * 86400 * 1000; }

function renderList() {
  const tbody = $("list");
  tbody.textContent = "";
  const q = $("filter").value.trim().toLowerCase().replace(/-/g, "");
  const shown = devices.filter((d) => !q || [d.code, d.model, d.active && d.active.username, d.active && d.active.server]
    .some((v) => v && String(v).toLowerCase().replace(/-/g, "").includes(q)));
  if (!shown.length) {
    const tr = tbody.insertRow(); const td = tr.insertCell(); td.colSpan = 8; td.className = "muted";
    td.textContent = devices.length ? "Nijedan uređaj ne odgovara pretrazi." : "Još nijedan uređaj se nije javio.";
    return;
  }
  for (const d of shown) {
    const tr = tbody.insertRow(); tr.className = "dev";
    const codeCell = tr.insertCell();
    codeCell.append(el("span", "code", fmtCode(d.code)));
    if (crashedRecently(d)) codeCell.append(el("span", "pill warn", "pad " + fmtTime(d.crashAt)));
    const user = tr.insertCell();
    if (d.active) {
      user.append(el("span", "user", d.active.username || "?"));
      if (d.active.count > 1) user.append(el("span", "pill more", "+" + (d.active.count - 1)));
    } else user.append(el("span", "muted", "—"));
    tr.insertCell().append(d.active ? serverNode(d.active.server) : el("span", "muted", "—"));
    [d.model || "—", d.version || "—", fmtTime(d.lastSeen), d.remote === false ? "isključeno" : "dozvoljeno"]
      .forEach((text) => { tr.insertCell().textContent = text; });
    const res = fmtResult(d.result); const td = tr.insertCell(); td.textContent = res.text; td.className = res.cls;
    tr.addEventListener("click", () => { $("code").value = fmtCode(d.code); openDevice(d.code); });
  }
}

// --- One device ----------------------------------------------------------------------------------------------

async function openDevice(code) {
  setStatus("");
  $("log-box").classList.add("hidden");
  try {
    current = await api("/admin/api/device?code=" + encodeURIComponent(code));
    render();
    fillForms();
    $("device").classList.remove("hidden");
  } catch (e) {
    $("device").classList.add("hidden");
    current = null;
    alertBox(e.message === "unknown_device" ? "Nema uređaja sa tim kodom." : "Greška: " + e.message);
  }
}

async function reloadDevice() {
  current = await api("/admin/api/device?code=" + encodeURIComponent(current.code));
  render();
}

function alertBox(text) { $("device").classList.remove("hidden"); $("forms").classList.add("hidden"); setStatus(text, "err"); }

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
  $("d-model").textContent = d.model || "—";
  $("d-system").textContent = systemText(d.info);
  $("d-version").textContent = d.version || "—";
  $("d-seen").textContent = fmtTime(d.lastSeen);
  $("d-remote").textContent = d.remote === false ? "isključeno na TV-u" : "dozvoljeno";
  $("d-remote").className = d.remote === false ? "err" : "ok";

  const log = $("d-log");
  log.textContent = "";
  const count = d.info && typeof d.info.logCount === "number" ? d.info.logCount : null;
  log.append(count === null ? "—" : count + (count === 1 ? " događaj" : " događaja") + " na TV-u");
  if (d.crashAt) log.append(el("span", "pill warn", "pad " + fmtTime(d.crashAt)));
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

function renderAccounts() {
  const d = current;
  const list = $("d-accounts");
  list.textContent = "";
  if (!d.accounts || !d.accounts.length) {
    const td = list.insertRow().insertCell(); td.colSpan = 5; td.className = "muted";
    td.textContent = d.remote === false ? "TV ne šalje podatke dok je podešavanje sa daljine isključeno." : "Na TV-u nema naloga.";
    return;
  }
  for (const a of d.accounts) {
    const tr = list.insertRow();
    const nameCell = tr.insertCell();
    nameCell.append(el("span", a.name ? "" : "muted", a.name || "—"));
    tr.insertCell().append(el("span", "user", a.username || "?"));
    tr.insertCell().append(serverNode(a.server));
    const badge = tr.insertCell();
    if (a.active) badge.append(el("span", "pill on", "aktivan"));
    const actions = el("div", "actions");
    if (!a.active) {
      const use = el("button", "ghost small", "Uključi");
      use.addEventListener("click", () => sendPlain("switch_account", { server: a.server, username: a.username }));
      actions.append(use);
    }
    const rename = el("button", "ghost small", "Preimenuj");
    rename.addEventListener("click", () => startRename(nameCell, a));
    actions.append(rename);
    const remove = el("button", "danger small", "Ukloni");
    remove.addEventListener("click", () => confirmRemove(actions, a));
    actions.append(remove);
    tr.insertCell().append(actions);
  }
}

function startRename(cell, account) {
  cell.textContent = "";
  const input = el("input");
  input.value = account.name || "";
  input.maxLength = 64;
  input.style.width = "100%";
  const save = () => {
    const name = input.value.trim();
    if (name && name !== account.name) sendPlain("rename_account", { server: account.server, username: account.username, name });
    else renderAccounts();
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); if (e.key === "Escape") renderAccounts(); });
  input.addEventListener("blur", save);
  cell.append(input);
  input.focus();
  input.select();
}

// An inline second click instead of confirm(): removing an account also drops its favorites on the TV.
function confirmRemove(actions, account) {
  actions.textContent = "";
  actions.append(el("span", "err", "Ukloniti nalog i njegove omiljene? "));
  const yes = el("button", "danger small", "Da, ukloni");
  yes.addEventListener("click", () => sendPlain("remove_account", { server: account.server, username: account.username }));
  const no = el("button", "ghost small", "Ne");
  no.addEventListener("click", renderAccounts);
  actions.append(yes, no);
}

// --- Forms ---------------------------------------------------------------------------------------------------

function fillForms() {
  // Start from the TV's current server: usually only the account or the address changes.
  const active = activeAccount();
  $("a-server").value = active ? active.server : "";
  $("s-server").value = active ? active.server : "";
  fillSettings();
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
  } catch (e) {
    sendError(e);
    renderAccounts();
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

const TABS = ["account", "server", "settings", "actions"];
function selectTab(name) {
  for (const t of TABS) {
    $("tab-" + t).classList.toggle("on", t === name);
    $("f-" + t).classList.toggle("hidden", t !== name);
  }
}

$("open").addEventListener("click", () => openDevice($("code").value));
$("code").addEventListener("keydown", (e) => { if (e.key === "Enter") openDevice($("code").value); });
$("refresh").addEventListener("click", () => current && openDevice(current.code));
$("reload").addEventListener("click", loadList);
$("filter").addEventListener("input", renderList);
for (const t of TABS) $("tab-" + t).addEventListener("click", () => selectTab(t));
$("delete").addEventListener("click", async () => {
  if (!current || !confirm("Obrisati uređaj " + fmtCode(current.code) + " sa liste? TV odmah dobija novi kod.")) return;
  try { await api("/admin/api/device?code=" + current.code, { method: "DELETE" }); current = null; $("device").classList.add("hidden"); loadList(); }
  catch (e) { setStatus("Greška: " + e.message, "err"); }
});
$("f-account").addEventListener("submit", (e) => {
  e.preventDefault();
  sendSealed("set_account", { server: $("a-server").value.trim(), username: $("a-user").value.trim(), password: $("a-pass").value, name: $("a-name").value.trim() }, e.target);
});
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
$("log-close").addEventListener("click", () => $("log-box").classList.add("hidden"));
loadList();
`;

'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { randomUUID, timingSafeEqual, randomBytes } = require('crypto');
const http  = require('node:http');
const net   = require('node:net');
const https = require('node:https');

const app = express();
const PORT       = process.env.PORT       || 3000;
const DATA_FILE  = process.env.DATA_FILE  || '/data/config.json';
const DATA_TEMP  = DATA_FILE + '.tmp';
const ICONS_DIR  = process.env.ICONS_DIR  || '/data/icons';
// Keep the favicon next to the config file so it honours DATA_FILE instead of a
// hardcoded /data (which breaks any non-Docker run). Docker keeps /data/favicon.
const FAVICON_FILE = process.env.FAVICON_FILE || path.join(path.dirname(DATA_FILE), 'favicon');
const FAVICON_MIME = FAVICON_FILE + '.mime';

// ─── Auth (optional, session-cookie based) ────────────────────────────────────

const AUTH_USER = (process.env.AUTH_USER || '').trim();
const AUTH_PASS = (process.env.AUTH_PASS || '').trim();
const PASSWORD_AUTH = !!(AUTH_USER && AUTH_PASS);

// ─── Sign-in methods and roles ────────────────────────────────────────────────
// Besides the shared password above: a login proxy's headers (AUTH_PROXY_HEADER), an LDAP
// directory such as LLDAP (LDAP_URL), or an OpenID Connect provider (OIDC_ISSUER). All of
// them end in the same { name, groups } identity; src/identity.js says who gets in and who
// may edit (AUTH_PROXY_USERS / AUTH_GROUPS, AUTH_ADMINS / AUTH_ADMIN_GROUPS).
const identity = require('./identity');
const PROXY_AUTH = identity.PROXY;
const FORM_AUTH = PASSWORD_AUTH || identity.LDAP_ON;          // the username/password form
const SESSION_AUTH = FORM_AUTH || identity.OIDC_ON;            // ways that end in our own session
const AUTH_ENABLED = SESSION_AUTH || PROXY_AUTH;
// Sharing only means something when some users can end up as viewers.
const SHARING_ENABLED = AUTH_ENABLED && identity.ROLES;
// Where proxy users sign out: the SSO portal's logout page, e.g. https://auth.example.com/logout.
const PROXY_LOGOUT_URL = /^https?:\/\//i.test((process.env.AUTH_PROXY_LOGOUT_URL || '').trim()) ? process.env.AUTH_PROXY_LOGOUT_URL.trim() : '';

// ─── Split links (optional) ───────────────────────────────────────────────────
// When SPLIT_LINKS is on, each link may carry a second `mobileUrl` used instead of
// `url` on small screens — e.g. an http:// address on the LAN desktop and an
// https:// one on a phone that roams off-network.
//
// The flag only controls whether mobileUrl is *offered and used*; it is always
// persisted, so turning the flag off and back on does not lose what was entered.
const SPLIT_LINKS = /^(1|true|yes|on)$/i.test((process.env.SPLIT_LINKS || '').trim());

function safeEq(a, b) {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const SESSION_COOKIE  = 'tbsession';
const SESSION_MAX_AGE = 7 * 24 * 60 * 60; // seconds — 7 days

/** token → { exp: expiry epoch ms, user: { name, groups, via, password? } } */
const sessions = new Map();
/** flow id → what an OpenID Connect sign in keeps for the way back, for 10 minutes */
const oidcFlows = new Map();
const FLOW_COOKIE = 'tbflow';

// Prune expired sessions and sign-ins hourly
setInterval(() => {
  const now = Date.now();
  for (const [tok, s] of sessions) { if (s.exp < now) sessions.delete(tok); }
  for (const [id, f] of oidcFlows) { if (f.exp < now) oidcFlows.delete(id); }
}, 3_600_000);

/** The signed-in user of a session cookie, or null. */
function sessionUser(req) {
  const tok = getCookie(req, SESSION_COOKIE);
  const s = tok && sessions.get(tok);
  return (s && s.exp > Date.now()) ? s.user : null;
}

/** Only over HTTPS when the page came over it (directly, or through a trusted proxy). */
function secureFlag(req) {
  return (req.secure || String(req.headers['x-forwarded-proto'] || '') === 'https') ? '; Secure' : '';
}

/** Starts a session for someone and returns its Set-Cookie value. Lax, so it is sent on the
 *  way back from an identity provider; changes are JSON API calls other sites cannot send. */
function startSession(req, user) {
  const token = randomBytes(32).toString('hex');
  sessions.set(token, { exp: Date.now() + SESSION_MAX_AGE * 1000, user });
  remember(user);
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE}${secureFlag(req)}`;
}

// ─── People seen, for the share picker ────────────────────────────────────────
// Names and groups of everyone who signed in, kept next to the config, so admins can
// share with them without typing names.
const SEEN_FILE = path.join(path.dirname(DATA_FILE), 'users.json');
let seen = {};
try { seen = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')) || {}; } catch (_) { seen = {}; }
function remember(user) {
  if (!user || !user.name || user.password) return;
  const groups = [...(user.groups || [])].sort();
  const known = seen[user.name];
  if (known && JSON.stringify(known.groups) === JSON.stringify(groups)) return;
  seen[user.name] = { groups };
  try { fs.writeFileSync(SEEN_FILE, JSON.stringify(seen, null, 2)); } catch (e) { console.warn('users.json:', e.message); }
}

// ─── Failed sign-ins ──────────────────────────────────────────────────────────
// Five wrong tries in 15 minutes from one address, and that address waits.
const LOGIN_TRIES = 5, LOGIN_WINDOW = 15 * 60 * 1000;
const failures = new Map();
function resting(req) {
  const ip = req.socket.remoteAddress || '';
  const now = Date.now();
  const recent = (failures.get(ip) || []).filter(t => now - t < LOGIN_WINDOW);
  failures.set(ip, recent);
  return recent.length >= LOGIN_TRIES;
}
function failed(req) {
  const ip = req.socket.remoteAddress || '';
  failures.set(ip, [...(failures.get(ip) || []), Date.now()]);
}

function getCookie(req, name) {
  for (const chunk of (req.headers.cookie || '').split(';')) {
    const eq = chunk.indexOf('=');
    if (eq === -1) continue;
    if (chunk.slice(0, eq).trim() === name) return chunk.slice(eq + 1).trim();
  }
  return null;
}

function isAuthenticated(req) {
  if (!AUTH_ENABLED) return true;
  return !!(identity.fromProxy(req) || sessionUser(req));
}

/**
 * Who is making the request: { name, groups, admin, via }. A proxy's identity wins over a
 * session cookie, matching isAuthenticated(). Without auth everyone is an admin.
 * Only meaningful for requests that already passed the auth middleware.
 */
function requestUser(req) {
  if (req._tbUser) return req._tbUser;
  let u;
  if (!AUTH_ENABLED) u = { name: null, groups: [], admin: true, via: null };
  else {
    const id = identity.fromProxy(req) || sessionUser(req);
    if (id && id.via === 'proxy') remember(id);
    u = id ? { name: id.name, groups: id.groups || [], admin: identity.isAdmin(id), via: id.via } : { name: null, groups: [], admin: false, via: null };
  }
  req._tbUser = u;
  return u;
}

function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function loginHtml(errorMsg) {
  const errBlock = errorMsg
    ? `<div style="background:#450a0a;border:1px solid #7f1d1d;color:#fca5a5;border-radius:.5rem;padding:.625rem .75rem;font-size:.875rem;margin-bottom:1rem">${errorMsg}</div>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Sign in — Tailboard</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0c0a09;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}
    .card{background:#1c1917;border:1px solid #292524;border-radius:1rem;padding:2rem;width:100%;max-width:360px;box-shadow:0 25px 50px -12px rgba(0,0,0,.6)}
    h1{color:#f5f5f4;font-size:1.25rem;font-weight:700;text-align:center;margin-bottom:.25rem}
    .sub{color:#78716c;font-size:.875rem;text-align:center;margin-bottom:1.75rem}
    label{display:block;font-size:.7rem;font-weight:700;text-transform:uppercase;letter-spacing:.07em;color:#a8a29e;margin-bottom:.4rem}
    input{display:block;width:100%;padding:.625rem .75rem;background:#292524;border:1px solid #44403c;border-radius:.5rem;color:#f5f5f4;font-size:.9rem;outline:none;transition:border-color .15s;margin-bottom:1.1rem}
    input:focus{border-color:#6366f1;box-shadow:0 0 0 2px rgba(99,102,241,.2)}
    button{width:100%;padding:.7rem;background:#6366f1;color:#fff;font-size:.9rem;font-weight:600;border:none;border-radius:.5rem;cursor:pointer;transition:background .15s;letter-spacing:.01em}
    button:hover{background:#4f46e5}
    button:active{background:#4338ca}
    .sso{display:block;text-align:center;text-decoration:none;padding:.7rem;background:#292524;border:1px solid #44403c;color:#f5f5f4;font-size:.9rem;font-weight:600;border-radius:.5rem}
    .sso:hover{border-color:#6366f1}
    .or{color:#78716c;font-size:.8rem;text-align:center;margin:1rem 0}
  </style>
</head>
<body>
  <div class="card">
    <h1>Tailboard</h1>
    <p class="sub">Sign in to continue</p>
    ${errBlock}
    ${identity.OIDC_ON ? `<a class="sso" href="/login/oidc">Sign in with ${escapeHtml(identity.OIDC_NAME)}</a>` : ''}
    ${identity.OIDC_ON && FORM_AUTH ? '<p class="or">or</p>' : ''}
    ${FORM_AUTH ? `<form method="POST" action="/login" autocomplete="on">
      <label for="u">Username</label>
      <input id="u" name="username" type="text" autocomplete="username" autofocus required>
      <label for="p">Password</label>
      <input id="p" name="password" type="password" autocomplete="current-password" required>
      <button type="submit">Sign in</button>
    </form>` : ''}
  </div>
</body>
</html>`;
}

// Login / logout routes registered BEFORE auth middleware so they're always reachable
function sendLogin(res, status, message) {
  res.status(status).setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(loginHtml(message ? escapeHtml(message) : ''));
}

app.get('/login', (req, res) => {
  if (!AUTH_ENABLED || isAuthenticated(req)) return res.redirect('/');
  if (!SESSION_AUTH) {
    return res.status(401).type('text/plain').send('Not signed in. Tailboard expects you to sign in through your login proxy.');
  }
  sendLogin(res, 200, '');
});

app.post('/login', express.urlencoded({ extended: false }), async (req, res) => {
  if (!FORM_AUTH) return res.redirect('/login');
  if (resting(req)) return sendLogin(res, 429, 'Too many tries. Wait a few minutes and try again.');
  const u = String(req.body.username || '').trim();
  const p = String(req.body.password || '');
  // The shared password first: the owner's login, always an admin.
  if (PASSWORD_AUTH && safeEq(u, AUTH_USER) && safeEq(p, AUTH_PASS)) {
    res.setHeader('Set-Cookie', startSession(req, { name: AUTH_USER, groups: [], via: 'password', password: true }));
    return res.redirect('/');
  }
  if (identity.LDAP_ON && u.length <= 128) {
    try {
      const id = await identity.ldapLogin(u, p);
      if (id && identity.isAllowed(id)) {
        res.setHeader('Set-Cookie', startSession(req, id));
        return res.redirect('/');
      }
    } catch (e) {
      console.error('LDAP login:', e.message);
      return sendLogin(res, 502, 'The directory did not answer. Try again in a moment.');
    }
  }
  failed(req);
  sendLogin(res, 401, 'Invalid username or password.');
});

// OpenID Connect: off to the provider with state, nonce and a PKCE verifier kept here, and
// tied to this browser by a short cookie; back with a code that becomes our own session.
app.get('/login/oidc', async (req, res) => {
  if (!identity.OIDC_ON) return res.redirect('/login');
  try {
    const { url, flow } = await identity.oidcStart();
    const id = randomBytes(24).toString('hex');
    oidcFlows.set(id, { ...flow, exp: Date.now() + 10 * 60 * 1000 });
    res.setHeader('Set-Cookie', `${FLOW_COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${secureFlag(req)}`);
    res.redirect(url);
  } catch (e) {
    console.error('OIDC start:', e.message);
    sendLogin(res, 502, 'The sign-in provider did not answer. Try again in a moment.');
  }
});

app.get('/login/oidc/callback', async (req, res) => {
  if (!identity.OIDC_ON) return res.redirect('/login');
  const flowId = getCookie(req, FLOW_COOKIE);
  const flow = flowId && oidcFlows.get(flowId);
  if (flowId) oidcFlows.delete(flowId);
  const clear = `${FLOW_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  if (!flow || flow.exp < Date.now()) {
    res.setHeader('Set-Cookie', clear);
    return sendLogin(res, 400, 'That sign-in was started elsewhere or too long ago. Start it again.');
  }
  try {
    const id = await identity.oidcFinish(req.query, flow);
    if (!id) {
      res.setHeader('Set-Cookie', clear);
      return sendLogin(res, 403, 'You are signed in there, but not allowed to use Tailboard.');
    }
    res.setHeader('Set-Cookie', [clear, startSession(req, id)]);
    res.redirect('/');
  } catch (e) {
    console.error('OIDC callback:', e.message);
    res.setHeader('Set-Cookie', clear);
    sendLogin(res, 400, 'Signing in did not work. Start it again.');
  }
});

app.get('/logout', (req, res) => {
  if (!SESSION_AUTH) return res.redirect('/');
  const tok = getCookie(req, SESSION_COOKIE);
  if (tok) sessions.delete(tok);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.redirect('/login');
});

// ─── Auth middleware ───────────────────────────────────────────────────────────

if (AUTH_ENABLED) {
  app.use((req, res, next) => {
    if (req.path === '/health') return next();
    if (isAuthenticated(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'unauthorized' });
    res.redirect('/login');
  });
}

// ─── Role guard ────────────────────────────────────────────────────────────────
// Viewers are read-only: every mutating API call (and the full-config export,
// which contains everything plus secrets) is admin-only. One guard here instead
// of a check in each route, so new routes are protected by default.
app.use('/api', (req, res, next) => {
  const write = req.method !== 'GET' && req.method !== 'HEAD';
  // Express matches routes case-insensitively and ignores a trailing slash, so normalise
  // before comparing or /api/CONFIG/export/ would slip past.
  const p = req.path.toLowerCase().replace(/\/+$/, '');
  if ((write || p === '/config/export') && !requestUser(req).admin) {
    return res.status(403).json({ error: 'forbidden: read-only user' });
  }
  next();
});

app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Config helpers ───────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  version: 1,
  title: 'My Dashboard',
  basePalette: 'stone',
  darkMode: true,
  pingInterval: 60,
  viewMode: 'grid',
  showClock: false,
  showWeather: false,
  showFilters: false,
  clockAccent: '',
  weatherAccent: '',
  sharpCorners: false,
  gap: 20,
  showCardTags: true,
  sidebarMode: 'overlay',
  customCss: '',
  weather: { apiKey: '', city: '', units: 'metric' },
  background: { type: 'none', value: '' },
  notes:      [],
  feeds:      [],
  iframes:    [],
  countdowns: [],
  calendars:  [],
  groups:     [],
  widgetOrder:   [],
  widgetColumns: [],   // 2-D: array of columns, each column is an array of widget IDs
  colSpan:       {},
  hiddenNotes:   [],
  hiddenGroups:  [],
};

function loadConfig() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      // Merge with DEFAULT_CONFIG so new fields are always present
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      const cfg = { ...DEFAULT_CONFIG, ...raw };
      if (raw.showWeather === undefined) {
        cfg.showWeather = Boolean(raw.showClock && (raw.weather || {}).apiKey);
      }
      return cfg;
    }
  } catch {
    // fall through to default
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_TEMP, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(DATA_TEMP, DATA_FILE);
}

function findGroup(cfg, groupId) {
  return cfg.groups.find(g => g.id === groupId);
}

// ─── Sharing ──────────────────────────────────────────────────────────────────
// Groups, links and widget items may carry `share`:
//   absent            → admins only
//   { all: true }     → every signed-in user
//   { users: [...], groups: [...] } → those users and members of those groups (plus admins)
// A link without its own `share` inherits its group's; a link's own `share` may
// widen (or, with { users: [] }, narrow) what the group allows.

const WIDGET_KINDS = ['notes', 'feeds', 'iframes', 'countdowns', 'calendars'];

/**
 * Validate a `share` value. Returns the clean object, or null for "no share".
 * An empty users list is only kept when `keepEmpty` (links: "admins only" in an
 * otherwise shared group); elsewhere it means the same as no share at all.
 */
function sanitizeShare(v, keepEmpty) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (v.all === true) return { all: true };
  if (!Array.isArray(v.users) && !Array.isArray(v.groups)) return null;
  const names = (a) => [...new Set((Array.isArray(a) ? a : [])
    .filter(u => typeof u === 'string')
    .map(u => u.trim().slice(0, 64))
    .filter(Boolean))].slice(0, 200);
  const users = names(v.users), groups = names(v.groups);
  if (!users.length && !groups.length && !keepEmpty) return null;
  return groups.length ? { users, groups } : { users };
}

/** Copy body.share onto target if the body mentions it (null/invalid removes it). */
function applyShare(target, body, keepEmpty) {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'share')) return;
  const share = sanitizeShare(body.share, keepEmpty);
  if (share) target.share = share; else delete target.share;
}

/** Re-validate every share field of an imported config in place. */
function sanitizeConfigShares(cfg) {
  const fix = (obj, keepEmpty) => {
    if (!obj || typeof obj !== 'object' || !('share' in obj)) return;
    const share = sanitizeShare(obj.share, keepEmpty);
    if (share) obj.share = share; else delete obj.share;
  };
  for (const g of cfg.groups || []) {
    fix(g, false);
    for (const l of (g && Array.isArray(g.links)) ? g.links : []) fix(l, true);
  }
  for (const kind of WIDGET_KINDS) for (const w of cfg[kind] || []) fix(w, false);
}

/** Whether a share lets this user ({ name, groups }) see the item. */
function shareAllows(share, user) {
  if (!share || typeof share !== 'object') return false;
  if (share.all === true) return true;
  if (!user || !user.name) return false;
  if (Array.isArray(share.users) && share.users.includes(user.name)) return true;
  return Array.isArray(share.groups) && (user.groups || []).some(g => share.groups.includes(g));
}

function linkVisible(link, group, user) {
  return shareAllows(link.share !== undefined ? link.share : group.share, user);
}

/**
 * The slice of the config a viewer may see: shared groups/links/widgets only,
 * no share lists (they name other users) and no credentials.
 */
function viewerConfig(cfg, user) {
  const strip = ({ share, ...rest }) => rest;
  const out = { ...cfg };
  // The weather key stays on the server (/api/weather uses it); the frontend
  // only needs showWeather to decide whether to render the card.
  out.weather = { city: (cfg.weather || {}).city || '', units: (cfg.weather || {}).units || 'metric' };
  out.groups = (cfg.groups || []).map(g => {
    const links = (g.links || []).filter(l => linkVisible(l, g, user))
      // pingUrl is only used server-side and may carry tokens (health-check URLs).
      .map(l => { const { pingUrl, ...rest } = strip(l); return rest; });
    if (!links.length && !shareAllows(g.share, user)) return null;
    return { ...strip(g), links };
  }).filter(Boolean);
  for (const kind of WIDGET_KINDS) {
    out[kind] = (cfg[kind] || []).filter(w => shareAllows(w.share, user)).map(strip);
  }
  // Drop ids of things the viewer can't see from the layout lists.
  const visible = new Set(['clock', 'weather', ...out.groups.map(g => g.id),
    ...WIDGET_KINDS.flatMap(k => out[k].map(w => w.id))]);
  out.widgetOrder   = (cfg.widgetOrder || []).filter(id => visible.has(id));
  out.widgetColumns = (cfg.widgetColumns || []).map(c => Array.isArray(c) ? c.filter(id => visible.has(id)) : []);
  out.colSpan = Object.fromEntries(Object.entries(cfg.colSpan || {}).filter(([id]) => visible.has(id)));
  return out;
}

/** Config as the requesting user may see it. */
function configFor(req) {
  const cfg = loadConfig();
  const u = requestUser(req);
  return u.admin ? cfg : viewerConfig(cfg, u);
}

// ─── Service status ───────────────────────────────────────────────────────────

/** linkId → 'up' | 'down' (in-memory only, resets on restart) */
const statusCache = new Map();
/** linkId → the highest-priority URL currently reachable (or the primary when
 *  none are, so opening a link always has a target). In-memory only. */
const activeUrlCache = new Map();

/** Normalize up to 5 non-empty alternative URLs. */
function sanitizeAltUrls(v) {
  if (!Array.isArray(v)) return [];
  return v.map(u => String(u || '').trim().slice(0, 2000)).filter(Boolean).slice(0, 5);
}

// Weather proxy cache
let weatherCache     = null;
let weatherCacheTime = 0;
const WEATHER_TTL    = 10 * 60 * 1000; // 10 minutes

const rssCache = new Map(); // url → { items, time }
const RSS_TTL  = 15 * 60 * 1000;

/**
 * Ping a URL via HEAD using node:http/https directly so we can set
 * rejectUnauthorized:false — self-signed certs are common in homelabs.
 * Never rejects; resolves to 'up' or 'down'.
 */
function checkLink(url) {
  return new Promise(resolve => {
    let settled = false;
    const done = result => { if (!settled) { settled = true; resolve(result); } };

    let parsed;
    try { parsed = new URL(url); } catch { return done('down'); }

    const isHttps = parsed.protocol === 'https:';
    const mod     = isHttps ? https : http;
    const port    = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);

    const req = mod.request({
      method:             'HEAD',
      hostname:           parsed.hostname,
      port,
      path:               parsed.pathname + parsed.search,
      timeout:            5000,
      rejectUnauthorized: false,
    }, res => {
      res.resume(); // drain socket
      done(res.statusCode < 500 ? 'up' : 'down');
    });

    req.on('timeout', () => { req.destroy(); done('down'); });
    req.on('error',   () => done('down'));
    req.end();
  });
}

async function refreshAllStatuses() {
  const cfg   = loadConfig();
  const links = cfg.groups.flatMap(g => g.links);
  await Promise.all(
    links.map(async link => {
      // Candidate URLs in priority order: primary first, then alternatives.
      const candidates = [link.url, ...(Array.isArray(link.altUrls) ? link.altUrls : [])]
        .filter(Boolean).slice(0, 6);
      if (link.ping === false) {
        statusCache.delete(link.id); // clear any stale status
        activeUrlCache.set(link.id, link.url); // no probing → always use primary
        return;
      }
      // Walk the list; the first reachable URL wins. A per-link pingUrl override
      // only substitutes for the primary's probe (its open target stays link.url).
      let active = null;
      for (let i = 0; i < candidates.length; i++) {
        const probeUrl = i === 0 ? (link.pingUrl || candidates[0]) : candidates[i];
        if (await checkLink(probeUrl) === 'up') { active = candidates[i]; break; }
      }
      statusCache.set(link.id, active ? 'up' : 'down');
      activeUrlCache.set(link.id, active || link.url); // fall back to primary when all down
    })
  );
}

// Self-rescheduling: reads pingInterval from config after each cycle so
// changes take effect on the next tick without a container restart.
async function schedulePingCycle() {
  await refreshAllStatuses();
  const cfg     = loadConfig();
  const seconds = cfg.pingInterval ?? 60;
  if (seconds > 0) setTimeout(schedulePingCycle, seconds * 1000);
}
setTimeout(schedulePingCycle, 2_000);

// ─── Health ───────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => res.json({ ok: true }));

app.get('/api/status', (req, res) => {
  // { linkId: { status: 'up'|'down'|null, activeUrl } }
  // Viewers only get the links they can see.
  const allowed = requestUser(req).admin ? null
    : new Set(configFor(req).groups.flatMap(g => g.links.map(l => l.id)));
  const out = {};
  for (const [id, activeUrl] of activeUrlCache) {
    if (allowed && !allowed.has(id)) continue;
    out[id] = { status: statusCache.get(id) ?? null, activeUrl };
  }
  res.json(out);
});

app.get('/api/auth', (req, res) => {
  const u = requestUser(req);
  // Known viewers and groups for the share picker: everyone who signed in, plus the
  // configured allow-lists (admins see everything anyway, so they are left out).
  const people = new Set([...identity.ALLOWED_USERS, ...Object.keys(seen)]);
  const viewers = [...people].filter(n => !identity.isAdmin({ name: n, groups: (seen[n] || {}).groups || [] })).sort();
  const groups = new Set([...identity.ALLOWED_GROUPS, ...Object.values(seen).flatMap(x => x.groups || [])]);
  for (const g of identity.ADMIN_GROUPS) groups.delete(g);
  const sharing = u.admin && SHARING_ENABLED;
  res.json({
    // The Sign-out menu item: our own sessions end at /logout; proxy users sign out at
    // their SSO portal, when AUTH_PROXY_LOGOUT_URL names it.
    enabled: !!u.via && u.via !== 'proxy',
    logoutUrl: !u.via ? null : u.via === 'proxy' ? (PROXY_LOGOUT_URL || null) : '/logout',
    proxy: u.via === 'proxy',
    via: u.via,
    user: u.name,
    groups: u.groups,
    role: u.admin ? 'admin' : 'viewer',
    sharing,
    users: sharing ? viewers : [],
    shareGroups: sharing ? [...groups].sort() : [],
  });
});

// Env-derived feature flags. Kept out of /api/config because that is user-editable
// and persisted to disk; these come from the environment on every start.
app.get('/api/features', (req, res) => {
  res.json({ splitLinks: SPLIT_LINKS });
});

// ─── Config ───────────────────────────────────────────────────────────────────

app.get('/api/config', (req, res) => {
  res.json(configFor(req));
});

app.put('/api/config', (req, res) => {
  const cfg = loadConfig();
  const { title, basePalette, darkMode, pingInterval, viewMode, showClock, showWeather, showFilters, clockAccent, weatherAccent, sharpCorners, gap, showCardTags, sidebarMode, customCss, weather, background, widgetOrder, colSpan, hiddenNotes, hiddenGroups } = req.body;
  if (title        !== undefined) cfg.title        = String(title).trim().slice(0, 100);
  if (basePalette  !== undefined) cfg.basePalette  = String(basePalette);
  if (darkMode     !== undefined) cfg.darkMode     = Boolean(darkMode);
  if (pingInterval !== undefined) cfg.pingInterval = Math.max(0, Number(pingInterval) || 0);
  if (viewMode     !== undefined) cfg.viewMode     = ['grid', 'list'].includes(viewMode) ? viewMode : 'grid';
  if (showClock    !== undefined) cfg.showClock    = Boolean(showClock);
  if (showWeather  !== undefined) cfg.showWeather  = Boolean(showWeather);
  if (showFilters  !== undefined) cfg.showFilters  = Boolean(showFilters);
  if (clockAccent   !== undefined) cfg.clockAccent   = String(clockAccent).trim().slice(0, 20);
  if (weatherAccent !== undefined) cfg.weatherAccent = String(weatherAccent).trim().slice(0, 20);
  if (sharpCorners !== undefined) cfg.sharpCorners = Boolean(sharpCorners);
  if (gap          !== undefined) cfg.gap          = Math.min(64, Math.max(0, Math.round(Number(gap) || 0)));
  if (showCardTags !== undefined) cfg.showCardTags = Boolean(showCardTags);
  if (sidebarMode  !== undefined) cfg.sidebarMode  = ['overlay', 'docked'].includes(sidebarMode) ? sidebarMode : 'overlay';
  if (customCss    !== undefined) cfg.customCss    = String(customCss).slice(0, 50000);
  if (weather !== undefined && weather !== null && typeof weather === 'object') {
    cfg.weather = {
      apiKey: String(weather.apiKey || '').trim().slice(0, 300),
      city:   String(weather.city   || '').trim().slice(0, 100),
      units:  ['metric', 'imperial'].includes(weather.units) ? weather.units : 'metric',
    };
    weatherCache = null; // invalidate on config change
  }
  if (background !== undefined && background !== null && typeof background === 'object') cfg.background = cleanBackground(background);
  if (Array.isArray(widgetOrder)) cfg.widgetOrder = widgetOrder;
  if (colSpan && typeof colSpan === 'object' && !Array.isArray(colSpan)) cfg.colSpan = colSpan;
  if (Array.isArray(hiddenNotes)) cfg.hiddenNotes = hiddenNotes.filter(id => typeof id === 'string');
  if (Array.isArray(hiddenGroups)) cfg.hiddenGroups = hiddenGroups.filter(id => typeof id === 'string');
  saveConfig(cfg);
  res.json(cfg);
});

app.get('/api/config/export', (req, res) => {
  const cfg = loadConfig();
  res.setHeader('Content-Disposition', 'attachment; filename="tailboard-config.json"');
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(cfg, null, 2));
});

/** A background setting as saved: a known type and a bounded value. */
function cleanBackground(b) {
  return {
    type:  ['none','gradient','image'].includes(b.type) ? b.type : 'none',
    value: String(b.value || '').trim().slice(0, 500),
  };
}

/** Items in the order given, then any the order left out, in their old order: a stale or
 *  partial list from the browser never deletes anything. */
function reordered(items, order) {
  const map = new Map(items.map(i => [i.id, i]));
  const first = [...new Set(order)].filter(id => map.has(id)).map(id => map.get(id));
  const placed = new Set(first.map(i => i.id));
  return [...first, ...items.filter(i => !placed.has(i.id))];
}

app.post('/api/config/import', (req, res) => {
  const body = req.body;
  if (!body || !Array.isArray(body.groups)) {
    return res.status(400).json({ error: 'invalid config: groups array required' });
  }
  const current = loadConfig();
  const merged = {
    ...current,
    title:        typeof body.title        === 'string'  ? body.title        : current.title,
    basePalette:  typeof body.basePalette  === 'string'  ? body.basePalette  : current.basePalette,
    darkMode:     typeof body.darkMode     === 'boolean' ? body.darkMode     : current.darkMode,
    pingInterval: typeof body.pingInterval === 'number'  ? body.pingInterval : current.pingInterval,
    viewMode:     typeof body.viewMode     === 'string'  ? body.viewMode     : current.viewMode,
    showClock:    typeof body.showClock    === 'boolean' ? body.showClock    : current.showClock,
    showWeather:  typeof body.showWeather  === 'boolean' ? body.showWeather  : current.showWeather,
    showFilters:  typeof body.showFilters  === 'boolean' ? body.showFilters  : current.showFilters,
    weather: (body.weather && typeof body.weather === 'object') ? {
      apiKey: String(body.weather.apiKey || '').trim().slice(0, 300),
      city:   String(body.weather.city   || '').trim().slice(0, 100),
      units:  ['metric', 'imperial'].includes(body.weather.units) ? body.weather.units : 'metric',
    } : current.weather,
    background: (body.background && typeof body.background === 'object') ? cleanBackground(body.background) : current.background,
    clockAccent:   typeof body.clockAccent   === 'string' ? body.clockAccent.trim().slice(0, 20)   : current.clockAccent,
    weatherAccent: typeof body.weatherAccent === 'string' ? body.weatherAccent.trim().slice(0, 20) : current.weatherAccent,
    hiddenNotes:  Array.isArray(body.hiddenNotes)  ? body.hiddenNotes.filter(id => typeof id === 'string')  : current.hiddenNotes,
    hiddenGroups: Array.isArray(body.hiddenGroups) ? body.hiddenGroups.filter(id => typeof id === 'string') : current.hiddenGroups,
    sharpCorners: typeof body.sharpCorners === 'boolean' ? body.sharpCorners : current.sharpCorners,
    gap:          typeof body.gap          === 'number'  ? Math.min(64, Math.max(0, Math.round(body.gap))) : current.gap,
    showCardTags: typeof body.showCardTags === 'boolean' ? body.showCardTags : current.showCardTags,
    sidebarMode:  ['overlay', 'docked'].includes(body.sidebarMode) ? body.sidebarMode : current.sidebarMode,
    customCss:   typeof body.customCss   === 'string'  ? body.customCss.slice(0, 50000) : current.customCss,
    notes:      Array.isArray(body.notes)      ? body.notes      : current.notes,
    feeds:      Array.isArray(body.feeds)      ? body.feeds      : current.feeds,
    iframes:    Array.isArray(body.iframes)    ? body.iframes    : current.iframes,
    countdowns: Array.isArray(body.countdowns) ? body.countdowns : current.countdowns,
    calendars:  Array.isArray(body.calendars)  ? body.calendars  : current.calendars,
    groups:       body.groups,
    widgetOrder:   Array.isArray(body.widgetOrder)   ? body.widgetOrder   : current.widgetOrder,
    widgetColumns: Array.isArray(body.widgetColumns) ? body.widgetColumns : current.widgetColumns,
    colSpan:     (body.colSpan && typeof body.colSpan === 'object' && !Array.isArray(body.colSpan)) ? body.colSpan : current.colSpan,
  };
  sanitizeConfigShares(merged);
  saveConfig(merged);
  res.json({ ok: true });
});

// ─── Icon proxy + cache ───────────────────────────────────────────────────────

app.get('/api/icon/:slug', async (req, res) => {
  const slug = req.params.slug.replace(/[^a-z0-9-]/g, '');
  if (!slug) return res.status(400).send('');

  const cached = path.join(ICONS_DIR, `${slug}.svg`);

  if (fs.existsSync(cached)) {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(cached);
  }

  try {
    const upstream = `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${slug}.svg`;
    const resp = await fetch(upstream, { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) throw new Error(`upstream ${resp.status}`);
    const svg = await resp.text();
    if (!svg.includes('<svg')) throw new Error('not an svg');
    fs.mkdirSync(ICONS_DIR, { recursive: true });
    fs.writeFileSync(cached, svg, 'utf8');
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(svg);
  } catch {
    res.status(404).send('');
  }
});

// ─── Favicon ──────────────────────────────────────────────────────────────────

const DEFAULT_FAVICON = path.join(__dirname, 'public', 'default-favicon.png');

app.get(['/favicon.ico', '/api/favicon'], (req, res) => {
  // No custom favicon uploaded → serve the bundled default instead of 404.
  if (!fs.existsSync(FAVICON_FILE)) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(DEFAULT_FAVICON);
  }
  let mime = 'image/x-icon';
  try { mime = fs.readFileSync(FAVICON_MIME, 'utf8').trim(); } catch {}
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(FAVICON_FILE);
});

app.post('/api/favicon', express.raw({ type: 'image/*', limit: '2mb' }), (req, res) => {
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'no image data' });
  const mime = (req.headers['content-type'] || 'image/x-icon').split(';')[0].trim();
  fs.mkdirSync(path.dirname(FAVICON_FILE), { recursive: true });
  fs.writeFileSync(FAVICON_FILE, req.body);
  fs.writeFileSync(FAVICON_MIME, mime, 'utf8');
  res.json({ ok: true });
});

app.delete('/api/favicon', (req, res) => {
  try { fs.unlinkSync(FAVICON_FILE); } catch {}
  try { fs.unlinkSync(FAVICON_MIME); } catch {}
  res.json({ ok: true });
});

// ─── Groups ───────────────────────────────────────────────────────────────────

app.post('/api/groups', (req, res) => {
  const cfg = loadConfig();
  const { name, accent, icon } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const group = {
    id: randomUUID(),
    name: String(name).trim().slice(0, 80),
    accent: String(accent || 'slate'),
    icon: String(icon || '').trim().slice(0, 80).replace(/[^a-z0-9-]/g, ''),
    collapsed: false,
    links: [],
  };
  applyShare(group, req.body, false);
  cfg.groups.push(group);
  cfg.widgetOrder = [...(cfg.widgetOrder || []), group.id];
  saveConfig(cfg);
  res.status(201).json(group);
});

// NOTE: /reorder must be registered before /:id to avoid Express matching "reorder" as an id param
app.put('/api/groups/reorder', (req, res) => {
  const cfg = loadConfig();
  const { order } = req.body;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be array' });
  cfg.groups = reordered(cfg.groups, order);
  saveConfig(cfg);
  res.json(cfg.groups);
});

app.put('/api/groups/:id', (req, res) => {
  const cfg = loadConfig();
  const group = findGroup(cfg, req.params.id);
  if (!group) return res.status(404).json({ error: 'group not found' });
  const { name, accent, collapsed, icon } = req.body;
  if (name !== undefined)      group.name      = String(name).trim().slice(0, 80);
  if (accent !== undefined)    group.accent    = String(accent);
  if (collapsed !== undefined) group.collapsed = Boolean(collapsed);
  if (icon !== undefined)      group.icon      = String(icon).trim().slice(0, 80).replace(/[^a-z0-9-]/g, '');
  applyShare(group, req.body, false);
  saveConfig(cfg);
  res.json(group);
});

app.delete('/api/groups/:id', (req, res) => {
  const cfg = loadConfig();
  const idx = cfg.groups.findIndex(g => g.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'group not found' });
  cfg.groups.splice(idx, 1);
  cfg.widgetOrder = (cfg.widgetOrder || []).filter(id => id !== req.params.id);
  if (cfg.colSpan) delete cfg.colSpan[req.params.id];
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── Links ────────────────────────────────────────────────────────────────────

app.post('/api/groups/:id/links', (req, res) => {
  const cfg = loadConfig();
  const group = findGroup(cfg, req.params.id);
  if (!group) return res.status(404).json({ error: 'group not found' });
  const { name, url, icon, description } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  if (!url) return res.status(400).json({ error: 'url required' });
  const link = {
    id: randomUUID(),
    name: String(name).trim().slice(0, 80),
    url: String(url).trim().slice(0, 2000),
    // Up to 5 failover URLs tried in order when the primary is unreachable.
    altUrls: sanitizeAltUrls(req.body.altUrls),
    // Optional; used instead of `url` on small screens when SPLIT_LINKS is on.
    mobileUrl: String(req.body.mobileUrl || '').trim().slice(0, 2000),
    icon: String(icon || '').trim().slice(0, 80).replace(/[^a-z0-9-]/g, ''),
    iconBg: String(req.body.iconBg || 'none').trim().slice(0, 30),
    customIcon: String(req.body.customIcon || '').trim().slice(0, 2097152),
    description: String(description || '').trim().slice(0, 200),
    ping:    req.body.ping !== false,
    pingUrl: String(req.body.pingUrl || '').trim().slice(0, 2000),
    pinned:  Boolean(req.body.pinned),
    hotkey:   String(req.body.hotkey || '').trim().slice(0,1).toLowerCase().replace(/[^a-z0-9]/g,''),
    tags:     Array.isArray(req.body.tags) ? req.body.tags.map(t => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 10) : [],
    openMode: ['tab','self','modal'].includes(req.body.openMode) ? req.body.openMode : 'tab',
  };
  applyShare(link, req.body, true);
  group.links.push(link);
  saveConfig(cfg);
  res.status(201).json(link);
});

// NOTE: /reorder must be registered before /:linkId
app.put('/api/groups/:gid/links/reorder', (req, res) => {
  const cfg = loadConfig();
  const group = findGroup(cfg, req.params.gid);
  if (!group) return res.status(404).json({ error: 'group not found' });
  const { order } = req.body;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be array' });
  group.links = reordered(group.links, order);
  saveConfig(cfg);
  res.json(group.links);
});

app.put('/api/groups/:gid/links/:lid', (req, res) => {
  const cfg = loadConfig();
  const group = findGroup(cfg, req.params.gid);
  if (!group) return res.status(404).json({ error: 'group not found' });
  const link = group.links.find(l => l.id === req.params.lid);
  if (!link) return res.status(404).json({ error: 'link not found' });
  const { name, url, icon, description } = req.body;
  if (name        !== undefined) link.name        = String(name).trim().slice(0, 80);
  if (url         !== undefined) link.url         = String(url).trim().slice(0, 2000);
  if (req.body.altUrls   !== undefined) link.altUrls   = sanitizeAltUrls(req.body.altUrls);
  if (req.body.mobileUrl !== undefined) link.mobileUrl = String(req.body.mobileUrl).trim().slice(0, 2000);
  if (icon        !== undefined) link.icon        = String(icon).trim().slice(0, 80).replace(/[^a-z0-9-]/g, '');
  if (req.body.iconBg     !== undefined) link.iconBg     = String(req.body.iconBg).trim().slice(0, 30);
  if (req.body.customIcon !== undefined) link.customIcon = String(req.body.customIcon).trim().slice(0, 2097152);
  if (description !== undefined) link.description = String(description).trim().slice(0, 200);
  if (req.body.ping       !== undefined) link.ping       = req.body.ping !== false;
  if (req.body.pingUrl    !== undefined) link.pingUrl    = String(req.body.pingUrl).trim().slice(0, 2000);
  if (req.body.pinned     !== undefined) link.pinned     = Boolean(req.body.pinned);
  if (req.body.hotkey     !== undefined) link.hotkey     = String(req.body.hotkey || '').trim().slice(0,1).toLowerCase().replace(/[^a-z0-9]/g,'');
  if (req.body.tags       !== undefined) link.tags       = Array.isArray(req.body.tags) ? req.body.tags.map(t => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 10) : [];
  if (req.body.openMode   !== undefined) link.openMode   = ['tab','self','modal'].includes(req.body.openMode) ? req.body.openMode : 'tab';
  applyShare(link, req.body, true);
  saveConfig(cfg);
  res.json(link);
});

app.delete('/api/groups/:gid/links/:lid', (req, res) => {
  const cfg = loadConfig();
  const group = findGroup(cfg, req.params.gid);
  if (!group) return res.status(404).json({ error: 'group not found' });
  const idx = group.links.findIndex(l => l.id === req.params.lid);
  if (idx === -1) return res.status(404).json({ error: 'link not found' });
  group.links.splice(idx, 1);
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── Move link between groups ─────────────────────────────────────────────────

// POST /api/links/move
// Body: { linkId, sourceGroupId, targetGroupId, targetLinkId?, position? }
// position: 'before' | 'after' (relative to targetLinkId); omit to append
app.post('/api/links/move', (req, res) => {
  const cfg = loadConfig();
  const { linkId, sourceGroupId, targetGroupId, targetLinkId, position } = req.body;
  if (!linkId || !sourceGroupId || !targetGroupId) {
    return res.status(400).json({ error: 'linkId, sourceGroupId, targetGroupId required' });
  }
  const src = findGroup(cfg, sourceGroupId);
  const tgt = findGroup(cfg, targetGroupId);
  if (!src || !tgt) return res.status(404).json({ error: 'group not found' });

  const linkIdx = src.links.findIndex(l => l.id === linkId);
  if (linkIdx === -1) return res.status(404).json({ error: 'link not found' });

  const [link] = src.links.splice(linkIdx, 1);

  if (targetLinkId) {
    const tgtIdx = tgt.links.findIndex(l => l.id === targetLinkId);
    if (tgtIdx !== -1) {
      tgt.links.splice(position === 'before' ? tgtIdx : tgtIdx + 1, 0, link);
    } else {
      tgt.links.push(link);
    }
  } else {
    tgt.links.push(link);
  }

  saveConfig(cfg);
  res.json(link);
});

// ─── Weather proxy ────────────────────────────────────────────────────────────

app.get('/api/weather', async (req, res) => {
  const cfg = loadConfig();
  const { apiKey, city, units } = cfg.weather || {};
  if (!apiKey || !city) return res.status(204).send('');

  if (weatherCache && Date.now() - weatherCacheTime < WEATHER_TTL)
    return res.json(weatherCache);

  try {
    const url = `https://api.openweathermap.org/data/2.5/weather`
              + `?q=${encodeURIComponent(city)}&appid=${apiKey}&units=${units || 'metric'}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) throw new Error(`OpenWeather ${resp.status}`);
    const d = await resp.json();
    weatherCache = {
      temp:        Math.round(d.main.temp),
      feels:       Math.round(d.main.feels_like),
      tempMin:     Math.round(d.main.temp_min),
      tempMax:     Math.round(d.main.temp_max),
      humidity:    d.main.humidity,
      pressure:    d.main.pressure,
      // m/s for metric, mph for imperial — OpenWeather switches with the units param
      wind:        Math.round((d.wind?.speed ?? 0) * 10) / 10,
      clouds:      d.clouds?.all ?? null,
      sunrise:     d.sys?.sunrise ?? null,
      sunset:      d.sys?.sunset ?? null,
      description: d.weather[0].description,
      icon:        d.weather[0].icon,
      city:        d.name,
      units:       units || 'metric',
    };
    weatherCacheTime = Date.now();
    res.json(weatherCache);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── RSS parser ───────────────────────────────────────────────────────────────

function parseRss(xml) {
  function cdata(s) { return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim(); }
  function tag(t, s)  { const m = s.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${t}>`)); return m ? cdata(m[1]) : ''; }
  function attr(t, a, s) { const m = s.match(new RegExp(`<${t}[^>]+${a}=["']([^"']+)["']`)); return m ? m[1] : ''; }
  const isAtom = /<feed[\s>]/.test(xml);
  const rx = isAtom ? /<entry>([\s\S]*?)<\/entry>/g : /<item>([\s\S]*?)<\/item>/g;
  const items = [];
  for (const [, chunk] of xml.matchAll(rx)) {
    const title = tag('title', chunk);
    const link  = isAtom ? (attr('link','href',chunk) || tag('link',chunk)) : (tag('link',chunk) || tag('guid',chunk));
    const date  = isAtom ? (tag('published',chunk) || tag('updated',chunk)) : tag('pubDate',chunk);
    if (title && link) items.push({ title, link: link.trim(), date });
  }
  return items;
}

// ─── PWA manifest ─────────────────────────────────────────────────────────────

const PALETTE_HEX = { stone:'#57534e', gray:'#4b5563', zinc:'#52525b', slate:'#475569',
  neutral:'#525252', red:'#dc2626', orange:'#f97316', amber:'#d97706', yellow:'#ca8a04',
  lime:'#65a30d', green:'#16a34a', emerald:'#059669', teal:'#0d9488', cyan:'#0891b2',
  sky:'#0284c7', blue:'#2563eb', indigo:'#4f46e5', violet:'#7c3aed', purple:'#9333ea',
  fuchsia:'#a21caf', pink:'#db2777', rose:'#e11d48' };

app.get('/manifest.json', (req, res) => {
  const cfg = loadConfig();
  res.json({
    name: cfg.title || 'Tailboard', short_name: cfg.title || 'Tailboard',
    start_url: '/', display: 'standalone',
    theme_color: PALETTE_HEX[cfg.basePalette] || '#57534e',
    background_color: cfg.darkMode ? '#0c0a09' : '#ffffff',
    icons: [{ src: '/api/favicon', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
  });
});

// ─── RSS proxy ────────────────────────────────────────────────────────────────

/** Viewers may only have the server fetch URLs of widgets shared with them. */
function viewerMayFetch(req, kind, url) {
  if (requestUser(req).admin) return true;
  return configFor(req)[kind].some(w => w.url === url);
}

app.get('/api/rss', async (req, res) => {
  const url = String(req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: 'url required' });
  if (!viewerMayFetch(req, 'feeds', url)) return res.status(403).json({ error: 'forbidden' });
  const cached = rssCache.get(url);
  if (cached && Date.now() - cached.time < RSS_TTL) return res.json(cached);
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Tailboard/1.0' } });
    if (!resp.ok) throw new Error(`upstream ${resp.status}`);
    const items = parseRss(await resp.text()).slice(0, 10);
    const result = { items, time: Date.now() };
    rssCache.set(url, result);
    res.json(result);
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// ─── iCal proxy ───────────────────────────────────────────────────────────────

const icalCache = new Map(); // url → { events, time }
const ICAL_TTL  = 15 * 60 * 1000;

function parseIcal(text) {
  const events = [];
  const blocks = text.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
  for (const block of blocks) {
    const prop = name => {
      const m = block.match(new RegExp(`${name}(?:;[^:\\r\\n]*)?:([^\\r\\n]+)`));
      return m ? m[1].trim() : '';
    };
    const unescape = s => s.replace(/\\n/g, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
    const parseDate = s => {
      const d = s.replace(/[TZ]/g, '');
      return new Date(`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}T${d.slice(8,10)||'00'}:${d.slice(10,12)||'00'}:00`);
    };
    const summary = unescape(prop('SUMMARY'));
    const dtstart = prop('DTSTART');
    if (!summary || !dtstart) continue;
    events.push({
      summary,
      date:        parseDate(dtstart).toISOString(),
      description: unescape(prop('DESCRIPTION')).slice(0, 200),
      location:    unescape(prop('LOCATION')).slice(0, 100),
    });
  }
  return events.sort((a, b) => new Date(a.date) - new Date(b.date));
}

app.get('/api/ical', async (req, res) => {
  const url = String(req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: 'url required' });
  if (!viewerMayFetch(req, 'calendars', url)) return res.status(403).json({ error: 'forbidden' });
  const cached = icalCache.get(url);
  if (cached && Date.now() - cached.time < ICAL_TTL) return res.json(cached);
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Tailboard/1.0' } });
    if (!resp.ok) throw new Error(`upstream ${resp.status}`);
    const events = parseIcal(await resp.text());
    const result = { events, time: Date.now() };
    icalCache.set(url, result);
    res.json(result);
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// ─── Countdowns CRUD ──────────────────────────────────────────────────────────

app.post('/api/countdowns', (req, res) => {
  const cfg = loadConfig();
  if (!req.body.targetDate) return res.status(400).json({ error: 'targetDate required' });
  const cd = {
    id:          randomUUID(),
    title:       String(req.body.title       || 'Countdown').trim().slice(0, 80),
    targetDate:  String(req.body.targetDate  || '').trim().slice(0, 30),
    description: String(req.body.description || '').trim().slice(0, 200),
    accent:      String(req.body.accent      || '').trim().slice(0, 20),
  };
  cfg.countdowns = cfg.countdowns || [];
  applyShare(cd, req.body, false);
  cfg.countdowns.push(cd);
  cfg.widgetOrder = [...(cfg.widgetOrder || []), cd.id];
  saveConfig(cfg);
  res.status(201).json(cd);
});

app.put('/api/countdowns/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.countdowns = cfg.countdowns || [];
  const cd = cfg.countdowns.find(c => c.id === req.params.id);
  if (!cd) return res.status(404).json({ error: 'countdown not found' });
  if (req.body.title       !== undefined) cd.title       = String(req.body.title).trim().slice(0, 80);
  if (req.body.targetDate  !== undefined) cd.targetDate  = String(req.body.targetDate).trim().slice(0, 30);
  if (req.body.description !== undefined) cd.description = String(req.body.description).trim().slice(0, 200);
  if (req.body.accent !== undefined) cd.accent = String(req.body.accent).trim().slice(0, 20);
  applyShare(cd, req.body, false);
  saveConfig(cfg);
  res.json(cd);
});

app.delete('/api/countdowns/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.countdowns = cfg.countdowns || [];
  const idx = cfg.countdowns.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'countdown not found' });
  cfg.countdowns.splice(idx, 1);
  cfg.widgetOrder = (cfg.widgetOrder || []).filter(id => id !== req.params.id);
  if (cfg.colSpan) delete cfg.colSpan[req.params.id];
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── Calendars CRUD ───────────────────────────────────────────────────────────

app.post('/api/calendars', (req, res) => {
  const cfg = loadConfig();
  if (!req.body.url) return res.status(400).json({ error: 'url required' });
  const cal = {
    id:       randomUUID(),
    title:    String(req.body.title || 'Calendar').trim().slice(0, 80),
    url:      String(req.body.url   || '').trim().slice(0, 2000),
    maxItems: Math.min(20, Math.max(1, Number(req.body.maxItems) || 10)),
    accent:   String(req.body.accent || '').trim().slice(0, 20),
  };
  cfg.calendars = cfg.calendars || [];
  applyShare(cal, req.body, false);
  cfg.calendars.push(cal);
  cfg.widgetOrder = [...(cfg.widgetOrder || []), cal.id];
  saveConfig(cfg);
  res.status(201).json(cal);
});

app.put('/api/calendars/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.calendars = cfg.calendars || [];
  const cal = cfg.calendars.find(c => c.id === req.params.id);
  if (!cal) return res.status(404).json({ error: 'calendar not found' });
  if (req.body.title    !== undefined) cal.title    = String(req.body.title).trim().slice(0, 80);
  if (req.body.url      !== undefined) { icalCache.delete(cal.url); cal.url = String(req.body.url).trim().slice(0, 2000); }
  if (req.body.maxItems !== undefined) cal.maxItems = Math.min(20, Math.max(1, Number(req.body.maxItems) || 10));
  if (req.body.accent !== undefined) cal.accent = String(req.body.accent).trim().slice(0, 20);
  applyShare(cal, req.body, false);
  saveConfig(cfg);
  res.json(cal);
});

app.delete('/api/calendars/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.calendars = cfg.calendars || [];
  const idx = cfg.calendars.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'calendar not found' });
  icalCache.delete(cfg.calendars[idx].url);
  cfg.calendars.splice(idx, 1);
  cfg.widgetOrder = (cfg.widgetOrder || []).filter(id => id !== req.params.id);
  if (cfg.colSpan) delete cfg.colSpan[req.params.id];
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── Notes CRUD ───────────────────────────────────────────────────────────────

app.post('/api/notes', (req, res) => {
  const cfg = loadConfig();
  const note = {
    id: randomUUID(),
    accent: String(req.body.accent || '').trim().slice(0, 20),
    title: String(req.body.title || 'Notes').trim().slice(0, 80),
    content: String(req.body.content || '').trim().slice(0, 10000),
  };
  cfg.notes = cfg.notes || [];
  applyShare(note, req.body, false);
  cfg.notes.push(note);
  cfg.widgetOrder = [...(cfg.widgetOrder || []), note.id];
  saveConfig(cfg);
  res.status(201).json(note);
});

app.put('/api/notes/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.notes = cfg.notes || [];
  const note = cfg.notes.find(n => n.id === req.params.id);
  if (!note) return res.status(404).json({ error: 'note not found' });
  if (req.body.title   !== undefined) note.title   = String(req.body.title).trim().slice(0, 80);
  if (req.body.content !== undefined) note.content = String(req.body.content).trim().slice(0, 10000);
  if (req.body.accent !== undefined) note.accent = String(req.body.accent).trim().slice(0, 20);
  applyShare(note, req.body, false);
  saveConfig(cfg);
  res.json(note);
});

app.delete('/api/notes/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.notes = cfg.notes || [];
  const idx = cfg.notes.findIndex(n => n.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'note not found' });
  cfg.notes.splice(idx, 1);
  cfg.widgetOrder = (cfg.widgetOrder || []).filter(id => id !== req.params.id);
  if (cfg.colSpan) delete cfg.colSpan[req.params.id];
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── Feeds CRUD ───────────────────────────────────────────────────────────────

app.post('/api/feeds', (req, res) => {
  const cfg = loadConfig();
  const feed = {
    id: randomUUID(),
    accent: String(req.body.accent || '').trim().slice(0, 20),
    title: String(req.body.title || 'Feed').trim().slice(0, 80),
    url: String(req.body.url || '').trim().slice(0, 2000),
    maxItems: Math.min(20, Math.max(1, Number(req.body.maxItems) || 5)),
  };
  if (!feed.url) return res.status(400).json({ error: 'url required' });
  cfg.feeds = cfg.feeds || [];
  applyShare(feed, req.body, false);
  cfg.feeds.push(feed);
  cfg.widgetOrder = [...(cfg.widgetOrder || []), feed.id];
  saveConfig(cfg);
  res.status(201).json(feed);
});

app.put('/api/feeds/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.feeds = cfg.feeds || [];
  const feed = cfg.feeds.find(f => f.id === req.params.id);
  if (!feed) return res.status(404).json({ error: 'feed not found' });
  if (req.body.title    !== undefined) feed.title    = String(req.body.title).trim().slice(0, 80);
  if (req.body.url      !== undefined) {
    rssCache.delete(feed.url);
    feed.url = String(req.body.url).trim().slice(0, 2000);
  }
  if (req.body.maxItems !== undefined) feed.maxItems = Math.min(20, Math.max(1, Number(req.body.maxItems) || 5));
  if (req.body.accent !== undefined) feed.accent = String(req.body.accent).trim().slice(0, 20);
  applyShare(feed, req.body, false);
  saveConfig(cfg);
  res.json(feed);
});

app.delete('/api/feeds/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.feeds = cfg.feeds || [];
  const idx = cfg.feeds.findIndex(f => f.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'feed not found' });
  rssCache.delete(cfg.feeds[idx].url);
  cfg.feeds.splice(idx, 1);
  cfg.widgetOrder = (cfg.widgetOrder || []).filter(id => id !== req.params.id);
  if (cfg.colSpan) delete cfg.colSpan[req.params.id];
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── iFrames CRUD ─────────────────────────────────────────────────────────────

app.post('/api/iframes', (req, res) => {
  const cfg = loadConfig();
  const iframe = {
    id: randomUUID(),
    accent: String(req.body.accent || '').trim().slice(0, 20),
    title: String(req.body.title || 'Embed').trim().slice(0, 80),
    url: String(req.body.url || '').trim().slice(0, 2000),
    height: Math.min(2000, Math.max(100, Number(req.body.height) || 300)),
  };
  if (!iframe.url) return res.status(400).json({ error: 'url required' });
  cfg.iframes = cfg.iframes || [];
  applyShare(iframe, req.body, false);
  cfg.iframes.push(iframe);
  cfg.widgetOrder = [...(cfg.widgetOrder || []), iframe.id];
  saveConfig(cfg);
  res.status(201).json(iframe);
});

app.put('/api/iframes/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.iframes = cfg.iframes || [];
  const iframe = cfg.iframes.find(i => i.id === req.params.id);
  if (!iframe) return res.status(404).json({ error: 'iframe not found' });
  if (req.body.title  !== undefined) iframe.title  = String(req.body.title).trim().slice(0, 80);
  if (req.body.url    !== undefined) iframe.url    = String(req.body.url).trim().slice(0, 2000);
  if (req.body.height !== undefined) iframe.height = Math.min(2000, Math.max(100, Number(req.body.height) || 300));
  if (req.body.accent !== undefined) iframe.accent = String(req.body.accent).trim().slice(0, 20);
  applyShare(iframe, req.body, false);
  saveConfig(cfg);
  res.json(iframe);
});

app.delete('/api/iframes/:id', (req, res) => {
  const cfg = loadConfig();
  cfg.iframes = cfg.iframes || [];
  const idx = cfg.iframes.findIndex(i => i.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'iframe not found' });
  cfg.iframes.splice(idx, 1);
  cfg.widgetOrder = (cfg.widgetOrder || []).filter(id => id !== req.params.id);
  if (cfg.colSpan) delete cfg.colSpan[req.params.id];
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── Widget order ─────────────────────────────────────────────────────────────

app.put('/api/widgetOrder', (req, res) => {
  const cfg = loadConfig();
  const { order, colSpan } = req.body;
  if (Array.isArray(order)) cfg.widgetOrder = order;
  if (colSpan && typeof colSpan === 'object' && !Array.isArray(colSpan)) {
    cfg.colSpan = { ...(cfg.colSpan || {}), ...colSpan };
  }
  saveConfig(cfg);
  res.json({ ok: true });
});

app.put('/api/widgetColumns', (req, res) => {
  const cfg = loadConfig();
  const { columns } = req.body;
  if (!Array.isArray(columns)) return res.status(400).json({ error: 'columns must be an array' });
  cfg.widgetColumns = columns;
  saveConfig(cfg);
  res.json({ ok: true });
});

// ─── SPA fallback ─────────────────────────────────────────────────────────────

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, '0.0.0.0', () => {
  console.log(`tailboard running on http://0.0.0.0:${PORT}`);
});

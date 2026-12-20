'use strict';
// Who someone is and what they may do, whichever way they signed in: the shared password
// (AUTH_USER/AUTH_PASS), a login proxy's headers, an LDAP directory such as LLDAP, or an
// OpenID Connect provider. Every way ends in the same { name, groups } identity, and the
// same rules say who gets in (AUTH_PROXY_USERS / AUTH_GROUPS) and who may edit
// (AUTH_ADMINS / AUTH_ADMIN_GROUPS).

const net = require('node:net');

const list = (v) => new Set(String(v || '').split(',').map(s => s.trim()).filter(Boolean));
const env = (k) => String(process.env[k] || '').trim();

// ─── Who gets in, who may edit ────────────────────────────────────────────────
const ALLOWED_USERS = list(process.env.AUTH_PROXY_USERS);
const ALLOWED_GROUPS = list(process.env.AUTH_GROUPS);
const ADMIN_USERS = list(process.env.AUTH_ADMINS);
const ADMIN_GROUPS = list(process.env.AUTH_ADMIN_GROUPS);
const ROLES = ADMIN_USERS.size > 0 || ADMIN_GROUPS.size > 0;

const inAny = (groups, set) => (groups || []).some(g => set.has(g));

/** Whether this identity may use Tailboard at all. Without any allow-list, everyone signed in may. */
function isAllowed(id) {
  if (!id || !id.name) return false;
  if (!ALLOWED_USERS.size && !ALLOWED_GROUPS.size) return true;
  return ALLOWED_USERS.has(id.name) || inAny(id.groups, ALLOWED_GROUPS);
}

/** Whether this identity may edit. Without AUTH_ADMINS / AUTH_ADMIN_GROUPS, everyone signed in may. */
function isAdmin(id) {
  if (!id) return false;
  if (id.password) return true; // the AUTH_USER/AUTH_PASS login is the owner's
  if (!ROLES) return true;
  return ADMIN_USERS.has(id.name) || inAny(id.groups, ADMIN_GROUPS);
}

// ─── A login proxy's headers ──────────────────────────────────────────────────
// Only believed from AUTH_TRUSTED_PROXIES; the proxy must strip copies sent by clients.
const PROXY_HEADER = env('AUTH_PROXY_HEADER').toLowerCase();
const GROUPS_HEADER = env('AUTH_GROUPS_HEADER').toLowerCase();
const trustedProxies = new net.BlockList();
let trustedProxyCount = 0;
for (const entry of list(process.env.AUTH_TRUSTED_PROXIES)) {
  const [addr, bits] = entry.split('/');
  if (!net.isIP(addr)) { console.warn(`AUTH_TRUSTED_PROXIES: ignoring "${entry}"`); continue; }
  const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
  trustedProxies.addSubnet(addr, bits ? Number(bits) : (type === 'ipv6' ? 128 : 32), type);
  trustedProxyCount++;
}
const PROXY = !!(PROXY_HEADER && trustedProxyCount);
if (PROXY_HEADER && !trustedProxyCount) console.warn('AUTH_PROXY_HEADER is set but AUTH_TRUSTED_PROXIES is empty; proxy auth stays off');

/** Groups in a header or claim: a list, or one string with commas. */
function groupList(v) {
  if (Array.isArray(v)) return v.filter(g => typeof g === 'string').map(g => g.trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map(g => g.trim()).filter(Boolean);
  return [];
}

/** The identity a trusted proxy names, or null. */
function fromProxy(req) {
  if (!PROXY) return null;
  let addr = req.socket.remoteAddress || '';
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (!net.isIP(addr) || !trustedProxies.check(addr, net.isIPv6(addr) ? 'ipv6' : 'ipv4')) return null;
  const name = String(req.headers[PROXY_HEADER] || '').trim();
  if (!name) return null;
  const id = { name, groups: GROUPS_HEADER ? groupList(String(req.headers[GROUPS_HEADER] || '')) : [], via: 'proxy' };
  return isAllowed(id) ? id : null;
}

// ─── LDAP (LLDAP, OpenLDAP, Active Directory...) ──────────────────────────────
const LDAP_URL = env('LDAP_URL');
const LDAP = {
  url: LDAP_URL,
  bindDn: env('LDAP_BIND_DN'),
  bindPassword: env('LDAP_BIND_PASSWORD'),
  baseDn: env('LDAP_BASE_DN'),
  userFilter: env('LDAP_USER_FILTER') || '(&(objectClass=person)(uid={username}))',
  usernameAttribute: env('LDAP_USERNAME_ATTRIBUTE') || 'uid',
  groupAttribute: env('LDAP_GROUP_ATTRIBUTE') || 'memberOf',
};
const LDAP_ON = !!(LDAP.url && LDAP.baseDn && LDAP.bindDn);
if (LDAP.url && !LDAP_ON) console.warn('LDAP_URL is set but LDAP_BASE_DN or LDAP_BIND_DN is missing; LDAP login stays off');

/** A value safe inside an LDAP filter (RFC 4515). */
function escapeFilter(v) {
  return String(v).replace(/[\\*()\0]/g, c => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

/** The group's name from a member-of DN such as cn=readers,ou=groups,dc=example,dc=com. */
function groupName(dn) {
  const first = String(dn).split(',')[0] || '';
  const eq = first.indexOf('=');
  return (eq > 0 ? first.slice(eq + 1) : first).trim();
}

/**
 * Checks a username and password against the directory: find the person with the
 * service account, then bind as them. Returns the identity, or null for a wrong
 * username or password (the same answer for both). Throws when the directory fails.
 */
async function ldapLogin(username, password, options = {}) {
  if (!LDAP_ON || !username || !password) return null;
  const { Client } = options.ldapts || require('ldapts');
  const make = () => new Client({ url: LDAP.url, timeout: 8000, connectTimeout: 5000 });
  const search = make();
  let entry;
  try {
    await search.bind(LDAP.bindDn, LDAP.bindPassword);
    const filter = LDAP.userFilter.replaceAll('{username}', escapeFilter(username));
    const { searchEntries } = await search.search(LDAP.baseDn, {
      scope: 'sub', filter, sizeLimit: 2, attributes: [LDAP.usernameAttribute, LDAP.groupAttribute],
    });
    if (searchEntries.length !== 1) return null;
    entry = searchEntries[0];
  } finally {
    await search.unbind().catch(() => {});
  }
  const user = make();
  try {
    await user.bind(entry.dn, password);
  } catch (e) {
    if (e && (e.code === 49 || /InvalidCredentials/.test(e.name || ''))) return null;
    throw e;
  } finally {
    await user.unbind().catch(() => {});
  }
  const raw = entry[LDAP.usernameAttribute];
  const name = String(Array.isArray(raw) ? raw[0] : raw || username);
  const memberOf = entry[LDAP.groupAttribute];
  const groups = (Array.isArray(memberOf) ? memberOf : memberOf ? [memberOf] : []).map(groupName).filter(Boolean);
  return { name, groups, via: 'ldap' };
}

// ─── OpenID Connect ───────────────────────────────────────────────────────────
const OIDC = {
  issuer: env('OIDC_ISSUER'),
  clientId: env('OIDC_CLIENT_ID'),
  clientSecret: env('OIDC_CLIENT_SECRET'),
  redirectUrl: env('OIDC_REDIRECT_URL'),
  scopes: env('OIDC_SCOPES') || 'openid profile email groups',
  usernameClaim: env('OIDC_USERNAME_CLAIM') || 'preferred_username',
  groupsClaim: env('OIDC_GROUPS_CLAIM') || 'groups',
  name: env('OIDC_NAME') || 'single sign-on',
};
const OIDC_ON = !!(OIDC.issuer && OIDC.clientId && OIDC.redirectUrl);
if (OIDC.issuer && !OIDC_ON) console.warn('OIDC_ISSUER is set but OIDC_CLIENT_ID or OIDC_REDIRECT_URL is missing; OIDC login stays off');

let oidcModule = null;
let oidcConfig = null;
async function oidc() {
  oidcModule = oidcModule || await import('openid-client');
  if (!oidcConfig) {
    const options = OIDC.issuer.startsWith('http://') ? { execute: [oidcModule.allowInsecureRequests] } : undefined;
    const auth = OIDC.clientSecret ? oidcModule.ClientSecretBasic(OIDC.clientSecret) : oidcModule.None();
    oidcConfig = await oidcModule.discovery(new URL(OIDC.issuer), OIDC.clientId, OIDC.clientSecret || undefined, auth, options);
  }
  return { client: oidcModule, config: oidcConfig };
}

/** Where to send the browser to sign in, and what to keep for the way back. */
async function oidcStart() {
  const { client, config } = await oidc();
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: OIDC.redirectUrl, scope: OIDC.scopes, state, nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  });
  return { url: url.href, flow: { state, nonce, verifier } };
}

/**
 * The end of a sign in: checks the answer against what was kept (state, nonce, PKCE),
 * the ID token's signature, issuer, audience and expiry, then reads the name and groups,
 * from userinfo when the token leaves them out. Returns the identity, or null when it may
 * not get in.
 */
async function oidcFinish(query, flow) {
  const { client, config } = await oidc();
  const current = new URL(OIDC.redirectUrl);
  current.search = new URLSearchParams(query).toString();
  const tokens = await client.authorizationCodeGrant(config, current, {
    pkceCodeVerifier: flow.verifier, expectedState: flow.state, expectedNonce: flow.nonce, idTokenExpected: true,
  });
  let claims = tokens.claims() || {};
  if ((claims[OIDC.usernameClaim] === undefined || claims[OIDC.groupsClaim] === undefined) && tokens.access_token) {
    const info = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
    claims = { ...info, ...claims };
  }
  const name = String(claims[OIDC.usernameClaim] || claims.email || claims.sub || '');
  const id = { name, groups: groupList(claims[OIDC.groupsClaim]), via: 'oidc' };
  return isAllowed(id) ? id : null;
}

if ((LDAP_ON || OIDC_ON) && !ALLOWED_USERS.size && !ALLOWED_GROUPS.size) {
  console.warn('LDAP or OIDC login is on without AUTH_GROUPS or AUTH_PROXY_USERS: everyone the directory or provider knows can sign in');
}

module.exports = {
  PROXY, LDAP_ON, OIDC_ON, OIDC_NAME: OIDC.name, ROLES,
  ALLOWED_USERS, ALLOWED_GROUPS, ADMIN_USERS, ADMIN_GROUPS,
  isAllowed, isAdmin, fromProxy, ldapLogin, oidcStart, oidcFinish,
  escapeFilter, groupName, groupList,
};

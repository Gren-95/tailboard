'use strict';
// The server behind a login proxy that sends groups: who gets in, who may edit, and
// sharing with groups.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 31000 + Math.floor(Math.random() * 1000);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailboard-'));
let server;

test.before(async () => {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_FILE: path.join(dir, 'config.json'), ICONS_DIR: path.join(dir, 'icons'),
      AUTH_PROXY_HEADER: 'Remote-User', AUTH_GROUPS_HEADER: 'Remote-Groups', AUTH_TRUSTED_PROXIES: '127.0.0.1,::1',
      AUTH_GROUPS: 'dash', AUTH_ADMIN_GROUPS: 'dash_admin', AUTH_PROXY_LOGOUT_URL: 'https://auth.example.com/logout' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return; } catch (_) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
test.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

/** A request as someone the proxy names, with their groups: as(user, groups, method, body)(path). */
const as = (user, groups, method = 'GET', body) => (p) => fetch(`http://127.0.0.1:${PORT}${p}`, {
  method, headers: { 'Remote-User': user, 'Remote-Groups': groups, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
});

test('groups from the proxy decide who gets in and who may edit', async () => {
  assert.strictEqual((await as('eve', 'other')('/api/auth')).status, 401, 'outside every allowed group');
  const viewer = await (await as('kim', 'dash')('/api/auth')).json();
  assert.strictEqual(viewer.role, 'viewer');
  assert.deepStrictEqual(viewer.groups, ['dash']);
  const admin = await (await as('owner', 'dash,dash_admin')('/api/auth')).json();
  assert.strictEqual(admin.role, 'admin');
  assert.strictEqual(admin.sharing, true);
  assert.strictEqual(admin.logoutUrl, 'https://auth.example.com/logout', 'proxy users sign out at the portal');
  assert.strictEqual((await as('kim', 'dash', 'POST', { name: 'x' })('/api/groups')).status, 403, 'viewers cannot change anything');
});

test('a group shared with a group shows to its members only', async () => {
  const admin = as('owner', 'dash,dash_admin', 'POST', { name: 'Family', share: { groups: ['family'] } });
  const made = await (await admin('/api/groups')).json();
  const seen = async (user, groups) => (await (await as(user, groups)('/api/config')).json()).groups.map(g => g.name);
  assert.ok((await seen('kim', 'dash,family')).includes('Family'));
  assert.ok(!(await seen('ann', 'dash')).includes('Family'));
  const auth = await (await as('owner', 'dash,dash_admin')('/api/auth')).json();
  assert.ok(auth.users.includes('kim') && auth.shareGroups.includes('family'), 'people and groups seen are offered in the share picker');
  assert.ok(made.id || made.groups, 'created');
});

test('reordering never deletes, and an import keeps what an export holds', async () => {
  const admin = (method, body) => as('owner', 'dash,dash_admin', method, body);
  const a = await (await admin('POST', { name: 'A' })('/api/groups')).json();
  const b = await (await admin('POST', { name: 'B' })('/api/groups')).json();
  const ids = (await (await admin()('/api/config')).json()).groups.map(g => g.id);
  const after = await (await admin('PUT', { order: [b.id] })('/api/groups/reorder')).json();
  assert.strictEqual(after[0].id, b.id, 'the listed group comes first');
  assert.deepStrictEqual(new Set(after.map(g => g.id)), new Set(ids), 'no group was removed');
  const exported = await (await admin()('/api/config/export')).json();
  exported.clockAccent = 'violet';
  exported.hiddenGroups = [a.id];
  exported.background = { type: 'image', value: 'x'.repeat(900), extra: 'dropped' };
  assert.strictEqual((await admin('POST', exported)('/api/config/import')).status, 200);
  const cfg = await (await admin()('/api/config')).json();
  assert.strictEqual(cfg.clockAccent, 'violet');
  assert.deepStrictEqual(cfg.hiddenGroups, [a.id]);
  assert.deepStrictEqual(Object.keys(cfg.background).sort(), ['type', 'value']);
  assert.strictEqual(cfg.background.value.length, 500, 'the background is checked as when saved');
});

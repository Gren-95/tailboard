'use strict';
// Who gets in and who may edit, whichever way they signed in (src/identity.js).
const test = require('node:test');
const assert = require('node:assert');

function load(env) {
  for (const k of ['AUTH_PROXY_USERS', 'AUTH_GROUPS', 'AUTH_ADMINS', 'AUTH_ADMIN_GROUPS']) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve('../src/identity')];
  return require('../src/identity');
}

test('without allow-lists everyone signed in gets in and may edit', () => {
  const id = load({});
  assert.ok(id.isAllowed({ name: 'kim', groups: [] }));
  assert.ok(id.isAdmin({ name: 'kim', groups: [] }));
  assert.ok(!id.isAllowed({ name: '', groups: [] }));
});

test('groups and names decide who gets in and who may edit', () => {
  const id = load({ AUTH_GROUPS: 'dash', AUTH_PROXY_USERS: 'guest', AUTH_ADMIN_GROUPS: 'dash_admin', AUTH_ADMINS: 'owner' });
  assert.ok(id.isAllowed({ name: 'kim', groups: ['dash'] }));
  assert.ok(id.isAllowed({ name: 'guest', groups: [] }));
  assert.ok(!id.isAllowed({ name: 'eve', groups: ['other'] }));
  assert.ok(id.isAdmin({ name: 'kim', groups: ['dash', 'dash_admin'] }));
  assert.ok(id.isAdmin({ name: 'owner', groups: [] }));
  assert.ok(!id.isAdmin({ name: 'kim', groups: ['dash'] }));
  assert.ok(id.isAdmin({ name: 'admin', groups: [], password: true }), 'the shared password is the owner');
});

test('LDAP filter values are escaped, member-of DNs give group names', () => {
  const id = load({});
  assert.strictEqual(id.escapeFilter('a*b(c)\\d'), 'a\\2ab\\28c\\29\\5cd');
  assert.strictEqual(id.escapeFilter('kim)(uid=*'), 'kim\\29\\28uid=\\2a');
  assert.strictEqual(id.groupName('cn=app_tailboard,ou=groups,dc=example,dc=com'), 'app_tailboard');
  assert.deepStrictEqual(id.groupList('a, b,,c'), ['a', 'b', 'c']);
  assert.deepStrictEqual(id.groupList(['a', 1, ' b ']), ['a', 'b']);
});

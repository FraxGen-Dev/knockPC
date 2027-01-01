import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createUsers, deviceName } from '../server/users.mjs';
import { createVault } from '../server/vault.mjs';

test('the account from the first version stays, people are kept, root is protected, reset clears', () => {
  const folder = mkdtempSync(`${tmpdir()}/사용자 `), path = `${folder}/config.json`;
  try {
    writeFileSync(path, JSON.stringify({ user: '대표', password: { salt: 'a', hash: 'b' }, totp: 'K', windowsUser: 'PC\\me' }));
    const users = createUsers(path);
    assert.deepEqual([users.root().user, users.root().totp, users.root().windowsUser], ['대표', 'K', 'PC\\me']);
    users.add({ user: 'Kim', password: {}, totp: 'L', access: 'anything' });
    assert.equal(createUsers(path).find('KIM').access, 'view', 'kept, and unknown rights mean watching only');
    assert.throws(() => users.add({ user: 'kim', password: {}, totp: 'M' }), { code: 'name-taken' });
    for (const act of [() => users.remove('대표'), () => users.setAccess('대표', 'view'), () => users.renew('대표', {})]) assert.throws(act, { code: 'root-fixed' });
    assert.throws(() => users.setRoot({ user: 'Kim' }), { code: 'name-taken' });
    users.setRoot({ user: '새 대표', password: {}, totp: 'N' });
    assert.deepEqual(users.list().map((u) => u.user), ['새 대표', 'Kim']);
    assert.ok(!/totp|hash/.test(JSON.stringify(users.list())));
    users.remove('kim');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).users.length, 1);
    users.reset();
    assert.ok(!existsSync(path) && !users.root());
  } finally { rmSync(folder, { recursive: true }); }
});
test('the account file says nothing without the key, and another key starts fresh', () => {
  const folder = mkdtempSync(`${tmpdir()}/잠금 `), path = `${folder}/config.json`, mine = createVault(`${folder}/a/b/key`);
  try {
    writeFileSync(path, JSON.stringify({ users: [{ user: 'boss', role: 'root', access: 'control', password: { hash: 'hhh' }, totp: 'SECRET' }] }));
    createUsers(path, mine).lockUp();
    const text = readFileSync(path, 'utf8');
    assert.ok(JSON.parse(text).sealed && !/"boss"|SECRET|"hhh"/.test(text));
    if (process.platform !== 'win32') assert.equal(statSync(`${folder}/a/b/key`).mode & 0o777, 0o600);
    assert.equal(createUsers(path, createVault(`${folder}/a/b/key`)).root().totp, 'SECRET', 'the same key, after a restart');
    createUsers(path, mine).add({ user: 'Kim', password: {}, totp: 'KEYOFKIM', access: 'view' });
    assert.ok(!readFileSync(path, 'utf8').includes('KEYOFKIM'));
    const other = createUsers(path, createVault(`${folder}/other/key`));
    assert.ok(other.foreign && !other.root() && !existsSync(path));
    assert.equal(readFileSync(`${folder}/config-from-another-pc.json`, 'utf8').includes('SECRET'), false);
  } finally { rmSync(folder, { recursive: true }); }
});
test('a device name holds only known words', () => {
  assert.equal(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605 Version/19.0 Safari/604'), 'iPhone · Safari');
  assert.equal(deviceName('Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537 Edg/140'), 'Windows · Edge');
  assert.equal(deviceName('<b>\n2027 로그인 성공'), '?');
});

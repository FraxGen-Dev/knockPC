import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAccount, parseSecret } from '../server/auth.mjs';

const ok = { user: ' 대표 ', password: 'a=b$& c 긴비밀번호', again: 'a=b$& c 긴비밀번호' };
test('a good account is cleaned, a weak one is explained', () => {
  assert.deepEqual(checkAccount(ok), { user: '대표', password: ok.password });
  for (const [bad, why] of [[{ user: ' ' }, { code: 'name-empty' }], [{ password: 'short', again: 'short' }, { code: 'pass-short' }], [{ password: 'aaaaaaaaaaaa', again: 'aaaaaaaaaaaa' }, { code: 'pass-same' }], [{ again: 'x' }, { code: 'pass-differ' }], [{ password: ['a'] }, { code: 'pass-short' }], [{ user: 'boss', password: 'BOSS-123456', again: 'BOSS-123456' }, { code: 'pass-name' }]]) assert.throws(() => checkAccount({ ...ok, ...bad }), why);
});
test('an existing authenticator key is read, odd ones are explained', () => {
  const key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(parseSecret('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), key);
  assert.equal(parseSecret(`otpauth://totp/x?secret=${key}`), key);
  assert.throws(() => parseSecret(`otpauth://totp/x?secret=${key}&digits=8`), { code: 'secret-kind' });
  assert.throws(() => parseSecret('otpauth-migration://offline?data=x'), { code: 'secret-export' });
  assert.throws(() => parseSecret('hello!'), { code: 'secret-bad' });
});

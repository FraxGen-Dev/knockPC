// What root may do. One of these for each signed-in root, and one for the first setup on the PC itself.
import { hashPassword, checkAccount, matchCode, newSecret, parseSecret } from './auth.mjs';
import { Told } from './told.mjs';

const drawQr = async (text) => (await import('qrcode')).default.toDataURL(text, { margin: 2, width: 280 });

export function createAdmin(app, { self = null } = {}) {
  let pending = null;
  return {
    status: () => app.adminStatus(self),
    /** An account is checked and gets an authenticator key. Nothing is stored before a code proves the key works. */
    async begin(form) {
      const kind = ['root', 'add', 'renew'].includes(form.kind) ? form.kind : 'add';
      const { user, password } = checkAccount(form);
      const there = app.users.find(user);
      if (kind === 'renew' ? !there || there.role === 'root' : there && !(kind === 'root' && there.role === 'root')) throw new Told(kind === 'renew' ? 'no-user' : 'name-taken');
      const own = typeof form.secret === 'string' && form.secret.trim();
      const totp = own ? parseSecret(own) : newSecret();
      pending = { kind, user, password: await hashPassword(password), totp, access: form.access, systemUser: app.systemUser };
      if (own) return { ok: true };
      const uri = `otpauth://totp/${encodeURIComponent(`KnockPC:${user}`)}?secret=${totp}&issuer=KnockPC&algorithm=SHA1&digits=6&period=30`;
      return { ok: true, qr: await drawQr(uri), secret: totp.match(/.{1,4}/g).join(' ') };
    },
    confirm({ code }) {
      if (!pending) throw new Told('start-over');
      if (!matchCode(pending.totp, String(code ?? ''))) throw new Told('wrong-code');
      app.register(pending);
      pending = null;
      return { ok: true };
    },
    access: ({ user, access }) => app.setAccess(String(user), access),
    remove: ({ user }) => app.removeUser(String(user)),
    kick: ({ id }) => app.kick(typeof id === 'string' ? (s) => s.id === id : (s) => s.id !== self),
    history: () => ({ events: app.history() }),
    unlock: () => app.unlock(),
    unblock: ({ from }) => app.unblock(String(from)),
    close: () => app.closeTunnel(),
    reset({ word }) {
      if (word !== 'RESET') throw new Told('type-reset');
      return app.reset();
    },
  };
}

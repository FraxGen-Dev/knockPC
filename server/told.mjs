// A mistake the person can fix. The page shows it in their language: see "err." in web/words.
export class Told extends Error {
  constructor(code, more = {}) { super(code); Object.assign(this, { code, more }); }
}
export const reply = (e) => (e instanceof Told ? { error: e.code, ...e.more } : { error: 'server' });

// The page on the PC itself: first setup, opening and closing the way in. Never tunnelled. Managing people is root's page, behind a sign-in.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { createAdmin } from './admin.mjs';
import { sameText } from './auth.mjs';
import { HEADERS, PUBLIC, readJson, webFile } from './gate.mjs';
import { Told, reply } from './told.mjs';

let drawn = {};
async function drawQr(text) {
  if (drawn.text !== text) drawn = { text, url: await (await import('qrcode')).default.toDataURL(text, { margin: 2, width: 280 }) };
  return drawn.url;
}

export async function createControl({ app, port = 0 }) {
  const key = randomBytes(24).toString('base64url');
  const pages = new Map([...PUBLIC, ['/', ['text/html; charset=utf-8', 'web/control.html']], ['/script', ['text/javascript; charset=utf-8', 'web/control.js']], ['/account', ['text/javascript; charset=utf-8', 'web/account.js']]]);
  const setup = createAdmin(app);
  const at = process.env.KNOCKPC_OWNER_LISTEN; // only inside a container (see Dockerfile), which has no other way to its 127.0.0.1
  if (at && !/^[\d.]+:\d{1,5}$/.test(at)) throw new Error('KNOCKPC_OWNER_LISTEN must look like 0.0.0.0:7777');
  let host = '';

  const actions = {
    async status() {
      const s = app.status();
      return { ...s, qr: s.publicUrl ? await drawQr(s.publicUrl) : null };
    },
    /** Only the first root is made here. */
    begin(form) {
      if (app.users.root()) throw new Told('already');
      return setup.begin({ ...form, kind: 'root' });
    },
    confirm: setup.confirm,
    reset: setup.reset, // the way back in when root's password is lost; whoever sits at this PC could delete the files anyway
    open: ({ hours }) => app.open(hours),
    hours: ({ hours }) => app.setHours(hours),
    close: () => app.closeTunnel(),
    quit: () => { setTimeout(() => app.quit(), 200); return { ok: true }; },
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, type, body) => res.writeHead(status, { ...HEADERS, 'Content-Type': type }).end(body);
    try {
      if (req.headers.host !== host) return send(404, 'text/plain', '');
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && pages.has(path)) { const [type, name] = pages.get(path); return send(200, type, webFile(name)); }
      const action = req.method === 'POST' && path.startsWith('/do/') ? path.slice(4) : '';
      if (!Object.hasOwn(actions, action)) return send(404, 'text/plain', '');
      if (req.headers.origin !== `http://${host}` || !sameText(String(req.headers['x-key'] ?? ''), key)) return send(403, 'text/plain', '');
      send(200, 'application/json', JSON.stringify(await actions[action](await readJson(req))));
    } catch (e) {
      if (!res.headersSent) send(400, 'application/json', JSON.stringify(reply(e)));
    }
  });
  await new Promise((ok, no) => server.once('error', no).listen(at ? Number(at.split(':')[1]) : port, at ? at.split(':')[0] : '127.0.0.1', ok));
  host = `127.0.0.1:${server.address().port}`;
  // The key sits after '#', so it is never sent in a request line.
  return { url: `http://${host}/#${key}`, close: () => { server.close(); server.closeAllConnections(); } };
}

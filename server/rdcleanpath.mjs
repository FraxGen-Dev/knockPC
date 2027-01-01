// The small handshake IronRDP's browser client speaks to its proxy (RDCleanPath, DER encoded).
import net from 'node:net';
import tls from 'node:tls';

const VERSION = Buffer.from([0x02, 0x02, 0x0d, 0x3e]); // INTEGER 3390

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  const head = n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from(head), body]);
}

/** Reads one element; null when more bytes are needed. */
function readTlv(buf, at = 0) {
  if (buf.length < at + 2) return null;
  let len = buf[at + 1];
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 2) throw new Error('bad length');
    if (buf.length < start + n) return null;
    len = buf.readUIntBE(start, n);
    start += n;
  }
  const end = start + len;
  return buf.length < end ? null : { tag: buf[at], body: buf.subarray(start, end), end };
}

/** Returns the client's X.224 request, or null when the message is incomplete. */
export function parseRequest(buf) {
  if (buf.length && buf[0] !== 0x30) throw new Error('not a request');
  const outer = readTlv(buf);
  if (!outer) return null;
  if (outer.end !== buf.length) throw new Error('trailing bytes');
  let x224 = null;
  let versionOk = false;
  for (let at = 0; at < outer.body.length;) {
    const field = readTlv(outer.body, at);
    if (!field) throw new Error('truncated field');
    if (field.tag === 0xa0) versionOk = field.body.equals(VERSION);
    if (field.tag === 0xa6) {
      const octets = readTlv(field.body);
      if (octets?.tag !== 0x04) throw new Error('bad x224 field');
      x224 = Buffer.from(octets.body);
    }
    at = field.end;
  }
  if (!versionOk || !x224) throw new Error('unsupported request');
  return x224;
}

export function buildResponse(addr, x224, certs) {
  return tlv(0x30,
    tlv(0xa0, VERSION),
    tlv(0xa6, tlv(0x04, x224)),
    tlv(0xa7, tlv(0x30, ...certs.map((c) => tlv(0x04, c)))),
    tlv(0xa9, tlv(0x0c, Buffer.from(addr))));
}

export function buildError(code) {
  return tlv(0x30, tlv(0xa0, VERSION), tlv(0xa1, tlv(0x30, tlv(0xa0, tlv(0x02, Buffer.from([code]))))));
}

/** Connects to Remote Desktop and finishes its opening exchange. */
export function openRdp({ host, port, x224, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const raw = net.connect({ host, port });
    let secure = null;
    let got = Buffer.alloc(0);
    const fail = (code, why) => {
      clearTimeout(timer);
      raw.destroy();
      secure?.destroy();
      reject(Object.assign(new Error(why), { code }));
    };
    const timer = setTimeout(() => fail(103, 'timeout'), timeoutMs);
    const onRawError = (e) => fail(103, e.message);
    const onRawClose = () => fail(103, 'closed early');
    raw.on('error', onRawError);
    raw.on('close', onRawClose);
    raw.on('connect', () => raw.write(x224));
    raw.on('data', function onData(chunk) {
      got = Buffer.concat([got, chunk]);
      if (got.length < 4) return;
      const size = got.readUInt16BE(2);
      if (got[0] !== 3 || size < 7 || size > 1024 || got.length > size) return fail(2, 'unexpected reply');
      if (got.length < size) return;
      raw.off('data', onData);
      raw.pause();
      // Byte 11 is 2 for an accepted negotiation; the protocol after it must not be plain RDP.
      if (size < 19 || got[11] !== 2 || got.readUInt32LE(15) === 0) return fail(2, 'security negotiation refused');
      raw.off('close', onRawClose);
      // Remote Desktop uses a self-signed certificate. The hop is loopback only, and the browser's
      // CredSSP login is bound to this certificate's key.
      secure = tls.connect({ socket: raw, rejectUnauthorized: false, minVersion: 'TLSv1.2' });
      secure.once('error', (e) => fail(105, e.message));
      secure.once('secureConnect', () => {
        clearTimeout(timer);
        raw.off('error', onRawError);
        raw.on('error', () => secure.destroy());
        secure.removeAllListeners('error');
        secure.on('error', () => secure.destroy());
        resolve({ socket: secure, x224: got, certs: [secure.getPeerCertificate().raw] });
      });
    });
  });
}

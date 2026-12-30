// Encrypted connection to a host. Mirrors src/crypto.rs and src/proto.rs.
// Uses only standard Web APIs, so it also runs in Node for the tests.

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export const b64 = (b) =>
  btoa(String.fromCharCode(...b)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
export const unb64 = (s) =>
  Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Reads a pairing link; returns null when it is not one. */
export function parseLink(text) {
  try {
    const url = new URL(text.trim());
    const params = new URLSearchParams(url.hash.slice(1));
    const d = unb64(params.get('p') ?? '');
    if (d.length !== 65 || d[0] !== 1) return null;
    return {
      // The page may live apart from the relay.
      origin: params.get('r') || url.origin,
      name: params.get('n') || 'host',
      host: b64(d.slice(1, 17)),
      device: b64(d.slice(17, 33)),
      secret: b64(d.slice(33)),
    };
  } catch {
    return null;
  }
}

/** Trades a typed code for its pairing link; see `code_keys` in crypto.rs. */
export async function fetchCode(origin, code) {
  const clean = code.toUpperCase().replace(/[-\s]/g, '').replaceAll('O', '0').replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(clean)) throw new Error('El código debe tener 16 letras o números');
  const ikm = await subtle.importKey('raw', enc.encode(clean), 'HKDF', false, ['deriveBits']);
  const derive = async (info, bytes) => new Uint8Array(await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('mantine code'), info: enc.encode(info) }, ikm, bytes * 8));
  const slot = await derive('slot', 16);
  const key = await subtle.importKey('raw', await derive('key', 32), 'AES-GCM', false, ['decrypt']);
  const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws/pair/${b64(slot)}`);
  ws.binaryType = 'arraybuffer';
  const blob = await new Promise((resolve, reject) => {
    ws.onmessage = (e) => resolve(e.data);
    ws.onclose = () => reject(new Error('El relay no responde'));
  });
  try {
    return dec.decode(await new Half(key).open(blob));
  } catch {
    throw new Error('El código no existe, ya se usó o caducó');
  }
}

const hmacKey = (psk, use) => subtle.importKey('raw', psk, { name: 'HMAC', hash: 'SHA-256' }, false, [use]);

class Half {
  constructor(key) {
    this.key = key;
    this.counter = 0n;
  }
  nonce() {
    const n = new Uint8Array(12);
    new DataView(n.buffer).setBigUint64(4, this.counter++);
    return n;
  }
  async seal(plain) {
    const iv = this.nonce();
    return subtle.encrypt({ name: 'AES-GCM', iv }, this.key, concat([0], plain));
  }
  async open(sealed) {
    const iv = this.nonce();
    const b = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv }, this.key, sealed));
    if (b[0] === 0) return b.subarray(1);
    const stream = new Blob([b.subarray(1)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
}

async function hello(cred) {
  const psk = unb64(cred.secret);
  const pair = await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
  const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const body = concat([1], unb64(cred.device), pub);
  const tag = await subtle.sign('HMAC', await hmacKey(psk, 'sign'), concat(enc.encode('mantine c1'), body));
  return { psk, pair, msg1: concat(body, new Uint8Array(tag)) };
}

async function finish({ psk, pair, msg1 }, msg2) {
  if (msg2.length !== 65 || msg2[0] !== 1) throw new Denied();
  const transcript = concat(msg1, msg2.subarray(0, 33));
  const signed = concat(enc.encode('mantine s1'), transcript);
  const ok = await subtle.verify('HMAC', await hmacKey(psk, 'verify'), msg2.subarray(33), signed);
  if (!ok) throw new Denied();
  const peer = await subtle.importKey('raw', msg2.subarray(1, 33), { name: 'X25519' }, false, []);
  const shared = await subtle.deriveBits({ name: 'X25519', public: peer }, pair.privateKey, 256);
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const half = async (label, use) => {
    const info = concat(enc.encode(label), transcript);
    const alg = { name: 'HKDF', hash: 'SHA-256', salt: psk, info };
    return new Half(await subtle.deriveKey(alg, ikm, { name: 'AES-GCM', length: 256 }, false, [use]));
  };
  return { tx: await half('mantine c2s', 'encrypt'), rx: await half('mantine s2c', 'decrypt') };
}

class Denied extends Error {}

/**
 * Stays connected until `close`. Handlers:
 *   status(state)  'connecting' | 'online' | 'offline' | 'denied' | 'refused',
 *                  the last one while the host does not allow browsers
 *   event(json), output(sid, end, bytes, isSnapshot), size(sid, cols, rows)
 *   rotate(secret) must store the new secret before returning
 *   latency(ms)
 */
export class Host {
  constructor(cred, on) {
    this.cred = cred;
    this.on = on;
    this.calls = new Map();
    this.nextId = 1;
    this.wait = 250;
    this.connect();
    this.timer = setInterval(() => this.ping(8000), 10000);
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.retry);
    this.drop();
  }

  /** For when the device wakes up: finds out at once if the link is dead. */
  wake() {
    if (this.closed) return;
    if (this.ready) this.ping(2500);
    else if (!this.ws || this.retry) {
      this.wait = 250;
      this.connect();
    }
  }

  async connect() {
    clearTimeout(this.retry);
    this.retry = null;
    this.on.status('connecting');
    const attempt = (this.attempt = {});
    const current = () => this.attempt === attempt && !this.closed;
    let hs;
    try {
      hs = await hello(this.cred);
    } catch (e) {
      console.error('mantine: this browser lacks X25519', e);
      return this.on.status('unsupported');
    }
    if (!current()) return;
    const url = `${this.cred.origin.replace(/^http/, 'ws')}/ws/c/${this.cred.host}`;
    const ws = (this.ws = new WebSocket(url));
    ws.binaryType = 'arraybuffer';
    const giveUp = setTimeout(() => current() && this.lost('offline'), 10000);
    let channel = null;
    let queue = Promise.resolve();
    ws.onopen = () => ws.send(hs.msg1);
    ws.onclose = (e) => {
      clearTimeout(giveUp);
      if (current()) this.lost(e.code === 4404 ? 'offline' : 'connecting');
    };
    ws.onmessage = ({ data }) => {
      if (!current()) return;
      // Frames decrypt in parallel but are delivered in order.
      const plain = channel ? channel.rx.open(data) : null;
      plain?.catch(() => {});
      queue = queue
        .then(async () => {
          if (plain) return current() && this.receive(await plain);
          if (channel) {
            // It came with the handshake; the connection may be gone by now.
            const late = await channel.rx.open(data);
            return current() && this.receive(late);
          }
          channel = await finish(hs, new Uint8Array(data));
          if (!current()) return;
          clearTimeout(giveUp);
          this.channel = channel;
          this.sending = Promise.resolve();
          this.ready = true;
          this.wait = 250;
          this.call('hello', { name: this.on.name, browser: true }).catch(() => {});
          this.on.status('online');
          this.ping(8000);
        })
        .catch((e) => {
          if (!current()) return;
          if (e instanceof Denied) {
            this.drop();
            this.on.status('denied');
          } else {
            console.error('mantine:', e);
            this.lost('connecting');
          }
        });
    };
  }

  drop() {
    this.attempt = null;
    this.ready = false;
    this.channel = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    clearTimeout(this.pong);
    this.pong = null;
    for (const c of this.calls.values()) c.reject(new Error('Se perdió la conexión'));
    this.calls.clear();
  }

  lost(status) {
    this.drop();
    if (this.closed) return;
    this.on.status(status);
    // Two retries would leave two connections, and answers in the wrong one.
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), this.wait * (0.75 + Math.random() / 2));
    this.wait = Math.min(this.wait * 2, 8000);
  }

  send(plain) {
    if (!this.ready) return false;
    const { ws, channel } = this;
    const sealed = channel.tx.seal(plain);
    this.sending = this.sending.then(async () => {
      const b = await sealed;
      if (ws.readyState === 1) ws.send(b);
    });
    return true;
  }

  call(op, args = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.send(concat([1], enc.encode(JSON.stringify({ ...args, id, op })))))
        return reject(new Error('Sin conexión'));
      this.calls.set(id, { resolve, reject });
    });
  }

  ping(limit) {
    if (!this.ready || this.pong) return;
    const t = performance.now();
    this.pong = setTimeout(() => this.lost('connecting'), limit);
    this.call('ping').then(
      () => {
        clearTimeout(this.pong);
        this.pong = null;
        this.on.latency?.(performance.now() - t);
      },
      () => {},
    );
  }

  input(sid, data) {
    const b = typeof data === 'string' ? enc.encode(data) : data;
    let ok = true;
    for (let i = 0; i < b.length; i += 32768) {
      const head = new Uint8Array(5);
      head[0] = 2;
      new DataView(head.buffer).setUint32(1, sid, true);
      ok = this.send(concat(head, b.subarray(i, i + 32768)));
    }
    return ok;
  }

  resize(sid, cols, rows) {
    const b = new DataView(new ArrayBuffer(9));
    b.setUint8(0, 3);
    b.setUint32(1, sid, true);
    b.setUint16(5, cols, true);
    b.setUint16(7, rows, true);
    this.send(new Uint8Array(b.buffer));
  }

  ack(sid, end) {
    const b = new DataView(new ArrayBuffer(13));
    b.setUint8(0, 4);
    b.setUint32(1, sid, true);
    b.setBigUint64(5, BigInt(end), true);
    this.send(new Uint8Array(b.buffer));
  }

  receive(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    switch (b[0]) {
      case 0x81: {
        const m = JSON.parse(dec.decode(b.subarray(1)));
        if (m.ev === 'rotate') {
          this.on.rotate(m.secret);
          this.cred.secret = m.secret;
          this.call('rotated').catch(() => {});
        } else if (m.ev === 'refused') {
          // It may be allowed at any time, so it keeps trying.
          this.wait = 8000;
          this.lost('refused');
        } else if (m.ev) this.on.event(m);
        else {
          const c = this.calls.get(m.id);
          this.calls.delete(m.id);
          if (m.err) c?.reject(new Error(m.err));
          else c?.resolve(m.ok);
        }
        break;
      }
      case 0x82:
      case 0x83:
        this.on.output(v.getUint32(1, true), Number(v.getBigUint64(5, true)), b.subarray(13), b[0] === 0x83);
        break;
      case 0x84:
        this.on.size(v.getUint32(1, true), v.getUint16(5, true), v.getUint16(7, true));
        break;
    }
  }
}

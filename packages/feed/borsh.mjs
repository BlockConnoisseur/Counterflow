// Decodes Anchor events from an IDL's type definitions (Borsh layout).
import { createHash } from 'node:crypto';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) { carry += digits[i] << 8; digits[i] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  return '1'.repeat(zeros) + digits.reverse().map(d => ALPHABET[d]).join('');
}

export const eventDiscriminator = name => createHash('sha256').update('event:' + name).digest().subarray(0, 8).toString('hex');

const MAX_STRING = 1024, MAX_VEC = 256;

export function makeDecoder(idl) {
  const types = new Map((idl.types ?? []).map(t => [t.name, t]));
  const events = new Map();
  for (const event of idl.events ?? []) {
    const key = event.discriminator ? Buffer.from(event.discriminator).toString('hex') : eventDiscriminator(event.name);
    events.set(key, event.name);
  }
  function read(type, view) {
    const b = view.buf; const at = view.at;
    const need = n => { if (view.at + n > b.length) throw new RangeError('short event'); view.at += n; };
    if (typeof type === 'string') switch (type) {
      case 'bool': need(1); return b[at] === 1;
      case 'u8': need(1); return b[at];
      case 'i8': need(1); return b.readInt8(at);
      case 'u16': need(2); return b.readUInt16LE(at);
      case 'u32': need(4); return b.readUInt32LE(at);
      case 'i32': need(4); return b.readInt32LE(at);
      case 'u64': need(8); return b.readBigUInt64LE(at);
      case 'i64': need(8); return b.readBigInt64LE(at);
      case 'u128': need(16); return b.readBigUInt64LE(at) | (b.readBigUInt64LE(at + 8) << 64n);
      case 'i128': { need(16); const v = b.readBigUInt64LE(at) | (b.readBigUInt64LE(at + 8) << 64n); return BigInt.asIntN(128, v); }
      case 'pubkey': case 'publicKey': need(32); return base58(b.subarray(at, at + 32));
      case 'string': { const n = read('u32', view); if (n > MAX_STRING) throw new RangeError('string too long'); const s = b.subarray(view.at, view.at + n).toString('utf8'); need(n); return s; }
      case 'bytes': { const n = read('u32', view); if (n > MAX_STRING) throw new RangeError('bytes too long'); const s = b.subarray(view.at, view.at + n); need(n); return Buffer.from(s); }
      default: throw new TypeError('unsupported type ' + type);
    }
    if (type.option) return read('u8', view) ? read(type.option, view) : null;
    if (type.vec) { const n = read('u32', view); if (n > MAX_VEC) throw new RangeError('vec too long'); return Array.from({ length: n }, () => read(type.vec, view)); }
    if (type.array) { const [inner, n] = type.array; return Array.from({ length: n }, () => read(inner, view)); }
    if (type.defined) {
      const def = types.get(typeof type.defined === 'string' ? type.defined : type.defined.name);
      if (!def) throw new TypeError('unknown type');
      if (def.type.kind === 'struct') return readStruct(def.type.fields, view);
      if (def.type.kind === 'enum') { const i = read('u8', view); const v = def.type.variants[i]; if (!v) throw new RangeError('bad enum'); return v.fields ? { [v.name]: readStruct(v.fields, view) } : v.name; }
    }
    throw new TypeError('unsupported type');
  }
  function readStruct(fields, view) {
    const out = {};
    for (const f of fields) out[f.name ?? Object.keys(out).length] = read(f.type ?? f, view);
    return out;
  }
  return function decode(bytes) {
    if (bytes.length < 8) return null;
    const name = events.get(bytes.subarray(0, 8).toString('hex'));
    if (!name) return null;
    const def = types.get(name);
    if (!def || def.type.kind !== 'struct') return null;
    try { return { name, data: readStruct(def.type.fields, { buf: bytes, at: 8 }) }; }
    catch { return null; }
  };
}

// Decodes every "Program data:" line emitted directly by `programId` (not by CPI children).
export function programDataLines(logs, programId) {
  const out = []; const stack = [];
  for (const line of logs ?? []) {
    const invoke = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (invoke) { stack.push(invoke[1]); continue; }
    if (/^Program \w+ (success|failed)/.test(line)) { stack.pop(); continue; }
    if (line.startsWith('Program data: ') && stack.at(-1) === programId) out.push(Buffer.from(line.slice(14), 'base64'));
  }
  return out;
}

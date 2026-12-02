// Минимальный распаковщик ZIP без внешних библиотек (использует встроенный DecompressionStream)

async function inflateRaw(data) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Браузер слишком старый: нет поддержки распаковки. Обновите браузер.');
  }
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function isZip(u8) {
  return u8.length > 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 3 || u8[2] === 5) ;
}

export async function openZip(buffer) {
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Повреждённый архив');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  const lower = new Map();
  const utf8 = new TextDecoder('utf-8');
  const cp866 = (() => { try { return new TextDecoder('ibm866'); } catch { return utf8; } })();
  for (let n = 0; n < count; n++) {
    if (off + 46 > u8.length || dv.getUint32(off, true) !== 0x02014b50) break;
    const flags = dv.getUint16(off + 8, true);
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commLen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const raw = u8.subarray(off + 46, off + 46 + nameLen);
    const name = (flags & 0x800) ? utf8.decode(raw) : (() => {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { return cp866.decode(raw); }
    })();
    const e = { name, method, csize, lho };
    entries.set(name, e);
    lower.set(name.toLowerCase(), e);
    off += 46 + nameLen + extraLen + commLen;
  }

  function find(name) {
    if (!name) return null;
    name = name.replace(/^\/+/, '');
    let e = entries.get(name) || lower.get(name.toLowerCase());
    if (!e) {
      try { const d = decodeURIComponent(name); e = entries.get(d) || lower.get(d.toLowerCase()); } catch {}
    }
    return e || null;
  }

  async function read(name) {
    const e = find(name);
    if (!e) return null;
    const lnl = dv.getUint16(e.lho + 26, true);
    const lel = dv.getUint16(e.lho + 28, true);
    const start = e.lho + 30 + lnl + lel;
    const data = u8.subarray(start, start + e.csize);
    if (e.method === 0) return data.slice();
    if (e.method === 8) return inflateRaw(data);
    throw new Error('Неподдерживаемое сжатие в архиве');
  }

  return {
    names: [...entries.keys()],
    has: (n) => !!find(n),
    read,
    async text(name) {
      const d = await read(name);
      return d ? decodeText(d) : null;
    },
  };
}

// Определение кодировки текста: BOM, объявление в XML/HTML, UTF-8, иначе windows-1251
export function decodeText(u8, hint) {
  if (u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) return new TextDecoder('utf-8').decode(u8.subarray(3));
  if (u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder('utf-16le').decode(u8.subarray(2));
  if (u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder('utf-16be').decode(u8.subarray(2));
  const head = new TextDecoder('latin1').decode(u8.subarray(0, 1024));
  const m = head.match(/encoding\s*=\s*["']([\w-]+)["']/i) || head.match(/charset\s*=\s*["']?([\w-]+)/i);
  const enc = hint || (m && m[1]);
  if (enc && !/utf-?8/i.test(enc)) {
    try { return new TextDecoder(enc.toLowerCase()).decode(u8); } catch {}
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch {}
  return new TextDecoder('windows-1251').decode(u8);
}

export function mimeFromName(name, u8) {
  if (u8 && u8.length > 4) {
    if (u8[0] === 0xff && u8[1] === 0xd8) return 'image/jpeg';
    if (u8[0] === 0x89 && u8[1] === 0x50) return 'image/png';
    if (u8[0] === 0x47 && u8[1] === 0x49) return 'image/gif';
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8[8] === 0x57) return 'image/webp';
    if (u8[0] === 0x42 && u8[1] === 0x4d) return 'image/bmp';
  }
  const ext = (name || '').split('.').pop().toLowerCase();
  return ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', bmp: 'image/bmp' })[ext] || 'application/octet-stream';
}

export function toDataURL(u8, mime) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return `data:${mime};base64,${btoa(s)}`;
}

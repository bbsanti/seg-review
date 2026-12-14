/* Read-only ZIP access for very large archives (Fabinator zips are 6-8 GB, mostly masks).
   Only the central directory is read up front; each entry is sliced out of the File on demand and inflated with
   DecompressionStream('deflate-raw'), so the archive is never loaded into memory. Handles ZIP64 (sizes and offsets
   past 4 GB), stored (0) and deflated (8) entries, UTF-8 and CP437 names.
   ZipRead.open(fileLike) -> {entries: [{name, method, csize, usize, offset, isDir, crc, ...raw central fields}],
                              read(entry) -> Promise<Blob>, cenOff}
   fileLike only needs .size and .slice(a, b) -> Blob (a File, or a test adapter). */
'use strict';
const ZipRead = (() => {
  const SIG_EOCD = 0x06054b50, SIG_Z64_LOC = 0x07064b50, SIG_Z64_EOCD = 0x06064b50;
  const SIG_CEN = 0x02014b50, SIG_LOC = 0x04034b50;

  async function bytes(file, a, b) {
    return new DataView(await file.slice(a, b).arrayBuffer());
  }
  const u64 = (dv, o) => Number(dv.getBigUint64(o, true));

  function decodeName(u8, utf8) {
    if (utf8) return new TextDecoder('utf-8').decode(u8);
    let ascii = true;
    for (const c of u8) if (c > 127) { ascii = false; break; }
    if (ascii) return String.fromCharCode(...u8);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); }   // many tools write UTF-8 without the flag
    catch (e) { return new TextDecoder('ibm866').decode(u8); }             // closest built-in to CP437
  }

  async function open(file) {
    const size = file.size;
    if (size < 22) throw new Error('Not a zip file (too small).');
    const tailLen = Math.min(size, 65557);
    const tail = await bytes(file, size - tailLen, size);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
    if (eocd < 0) throw new Error('Not a zip file (no end-of-central-directory record).');
    let count = tail.getUint16(eocd + 10, true);
    let cenSize = tail.getUint32(eocd + 12, true);
    let cenOff = tail.getUint32(eocd + 16, true);
    if (count === 0xffff || cenSize === 0xffffffff || cenOff === 0xffffffff) {
      const locAt = size - tailLen + eocd - 20;
      const loc = await bytes(file, locAt, locAt + 20);
      if (loc.getUint32(0, true) !== SIG_Z64_LOC) throw new Error('ZIP64 locator missing.');
      const z64At = u64(loc, 8);
      const z = await bytes(file, z64At, z64At + 56);
      if (z.getUint32(0, true) !== SIG_Z64_EOCD) throw new Error('ZIP64 end record missing.');
      count = u64(z, 32); cenSize = u64(z, 40); cenOff = u64(z, 48);
    }
    const cen = await bytes(file, cenOff, cenOff + cenSize);
    const entries = [];
    let p = 0;
    for (let k = 0; k < count; k++) {
      if (p + 46 > cen.byteLength || cen.getUint32(p, true) !== SIG_CEN) throw new Error('Corrupt central directory.');
      const flags = cen.getUint16(p + 8, true);
      const method = cen.getUint16(p + 10, true);
      let csize = cen.getUint32(p + 20, true);
      let usize = cen.getUint32(p + 24, true);
      const nLen = cen.getUint16(p + 28, true), xLen = cen.getUint16(p + 30, true), cLen = cen.getUint16(p + 32, true);
      let offset = cen.getUint32(p + 42, true);
      const nameBytes = new Uint8Array(cen.buffer, cen.byteOffset + p + 46, nLen).slice();
      const name = decodeName(nameBytes, (flags & 0x800) !== 0);
      let x = p + 46 + nLen;
      const xEnd = x + xLen;
      const keep = [];                                          // extras other than ZIP64, kept for a rewrite
      while (x + 4 <= xEnd) {                                   // ZIP64 extra: only the fields that overflowed, in order
        const id = cen.getUint16(x, true), len = cen.getUint16(x + 2, true);
        if (id !== 0x0001) keep.push(new Uint8Array(cen.buffer, cen.byteOffset + x, Math.min(4 + len, xEnd - x)).slice());
        if (id === 0x0001) {
          let q = x + 4;
          if (usize === 0xffffffff) { usize = u64(cen, q); q += 8; }
          if (csize === 0xffffffff) { csize = u64(cen, q); q += 8; }
          if (offset === 0xffffffff) { offset = u64(cen, q); q += 8; }
        }
        x += 4 + len;
      }
      const keepExtra = new Uint8Array(keep.reduce((n, k) => n + k.length, 0));
      keep.reduce((o, k) => (keepExtra.set(k, o), o + k.length), 0);
      entries.push({ name, method, csize, usize, offset, isDir: name.endsWith('/'), flags, nameBytes, keepExtra,
                     versionMadeBy: cen.getUint16(p + 4, true), versionNeeded: cen.getUint16(p + 6, true),
                     time: cen.getUint16(p + 12, true), date: cen.getUint16(p + 14, true), crc: cen.getUint32(p + 16, true),
                     intAttr: cen.getUint16(p + 36, true), extAttr: cen.getUint32(p + 38, true) });
      p = xEnd + cLen;
    }

    async function read(e) {
      const lh = await bytes(file, e.offset, e.offset + 30);
      if (lh.getUint32(0, true) !== SIG_LOC) throw new Error('Bad local header for ' + e.name);
      const start = e.offset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
      const raw = file.slice(start, start + e.csize);
      if (e.method === 0) return raw;
      if (e.method !== 8) throw new Error('Unsupported compression method ' + e.method + ' for ' + e.name);
      const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(stream).blob();
    }
    return { entries, read, cenOff, cenSize, count };
  }
  return { open };
})();
if (typeof window !== 'undefined') window.ZipRead = ZipRead;

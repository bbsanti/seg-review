/* Write a cleaned copy of a zip without some entries.
   Kept entries are copied byte for byte (local header + data + any data descriptor), never recompressed, so a multi-GB
   archive costs one sequential copy and almost no memory. A fresh central directory is written with the new offsets,
   with ZIP64 records wherever a size, offset or count needs them.
   Nothing else is edited: session_metadata.json (total_frames = length of the SOURCE video or folder) and image_index.json
   (frame number -> source image) describe the source, which still has every frame, so they stay true. A cleaned zip is
   therefore exactly the zip of the folder after a Delete in the desktop tool.
   ZipClean.plan(zip, drop: Set<entry>) -> {pieces, size, kept, dropped, droppedBytes}
   pieces: [{a, b}] byte ranges of the source file, then Uint8Array (central directory, end records); write in order. */
'use strict';
const ZipClean = (() => {
  const SIG_CEN = 0x02014b50, SIG_EOCD = 0x06054b50, SIG_Z64 = 0x06064b50, SIG_Z64_LOC = 0x07064b50;
  const M32 = 0xffffffff;
  const setU64 = (dv, o, v) => dv.setBigUint64(o, BigInt(v), true);

  function centralRecord(e, off) {
    const usize = e.usize, csize = e.csize;
    const z64 = [];
    if (usize >= M32) z64.push(usize);
    if (csize >= M32) z64.push(csize);
    if (off >= M32) z64.push(off);
    const zx = z64.length ? 4 + 8 * z64.length : 0;
    const keep = e.keepExtra;
    const rec = new Uint8Array(46 + e.nameBytes.length + zx + keep.length);
    const dv = new DataView(rec.buffer);
    dv.setUint32(0, SIG_CEN, true);
    dv.setUint16(4, e.versionMadeBy, true);
    dv.setUint16(6, z64.length ? Math.max(e.versionNeeded, 45) : e.versionNeeded, true);
    dv.setUint16(8, e.flags, true);
    dv.setUint16(10, e.method, true);
    dv.setUint16(12, e.time, true);
    dv.setUint16(14, e.date, true);
    dv.setUint32(16, e.crc, true);
    dv.setUint32(20, Math.min(csize, M32), true);
    dv.setUint32(24, Math.min(usize, M32), true);
    dv.setUint16(28, e.nameBytes.length, true);
    dv.setUint16(30, zx + keep.length, true);
    dv.setUint16(32, 0, true);                         // no comment
    dv.setUint16(34, 0, true);                         // disk 0
    dv.setUint16(36, e.intAttr, true);
    dv.setUint32(38, e.extAttr, true);
    dv.setUint32(42, Math.min(off, M32), true);
    rec.set(e.nameBytes, 46);
    let p = 46 + e.nameBytes.length;
    if (zx) {
      dv.setUint16(p, 1, true); dv.setUint16(p + 2, 8 * z64.length, true);
      z64.forEach((v, i) => setU64(dv, p + 4 + 8 * i, v));
      p += zx;
    }
    rec.set(keep, p);
    return rec;
  }

  function endRecords(count, cdSize, cdOff, z64At) {
    const need = count >= 0xffff || cdSize >= M32 || cdOff >= M32;
    const out = new Uint8Array((need ? 56 + 20 : 0) + 22);
    const dv = new DataView(out.buffer);
    let p = 0;
    if (need) {
      dv.setUint32(0, SIG_Z64, true); setU64(dv, 4, 44); dv.setUint16(12, 45, true); dv.setUint16(14, 45, true);
      dv.setUint32(16, 0, true); dv.setUint32(20, 0, true);
      setU64(dv, 24, count); setU64(dv, 32, count); setU64(dv, 40, cdSize); setU64(dv, 48, cdOff);
      dv.setUint32(56, SIG_Z64_LOC, true); dv.setUint32(60, 0, true); setU64(dv, 64, z64At); dv.setUint32(72, 1, true);
      p = 76;
    }
    dv.setUint32(p, SIG_EOCD, true);
    dv.setUint16(p + 8, Math.min(count, 0xffff), true);
    dv.setUint16(p + 10, Math.min(count, 0xffff), true);
    dv.setUint32(p + 12, Math.min(cdSize, M32), true);
    dv.setUint32(p + 16, Math.min(cdOff, M32), true);
    return out;
  }

  function plan(zip, drop) {
    const all = zip.entries.slice().sort((x, y) => x.offset - y.offset);
    const span = new Map();
    all.forEach((e, i) => {
      const end = i + 1 < all.length ? all[i + 1].offset : zip.cenOff;
      if (end < e.offset + 30 + e.csize) throw new Error('Unexpected zip layout near ' + e.name + '; nothing was written.');
      span.set(e, [e.offset, end]);
    });
    const kept = zip.entries.filter(e => !drop.has(e));
    const pieces = [], newOff = new Map();
    let pos = 0, droppedBytes = 0;
    for (const e of all) {
      const [a, b] = span.get(e);
      if (drop.has(e)) { droppedBytes += b - a; continue; }
      newOff.set(e, pos);
      const last = pieces[pieces.length - 1];
      if (last && last.b === a) last.b = b;    // merge neighbouring ranges
      else pieces.push({ a, b });
      pos += b - a;
    }
    const cdOff = pos;
    const recs = kept.map(e => centralRecord(e, newOff.get(e)));
    const cdSize = recs.reduce((s, r) => s + r.length, 0);
    const cd = new Uint8Array(cdSize);
    let q = 0;
    for (const r of recs) { cd.set(r, q); q += r.length; }
    pieces.push(cd); pos += cdSize;
    const end = endRecords(kept.length, cdSize, cdOff, pos);
    pieces.push(end); pos += end.length;
    return { pieces, size: pos, kept: kept.length, dropped: zip.entries.length - kept.length, droppedBytes };
  }

  return { plan };
})();
if (typeof window !== 'undefined') window.ZipClean = ZipClean;

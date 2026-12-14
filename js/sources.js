/* Where frames come from, and how they are grouped into sessions.

   A source is a tree of {kind:'dir', name, path, dirs: Map, files: Map, parent, handle?} and
   {kind:'file', name, path, parent, file?, entry?} nodes, plus getBlob(fileNode). Three kinds:
     dir  - a folder opened with the File System Access API (Chrome/Edge). The only writable one (Delete).
     list - a folder chosen with <input webkitdirectory> (any browser). Read-only.
     zip  - a .zip file (a Fabinator export). Read-only; entries are read on demand.

   Two layouts are recognised, anywhere in the tree:
     Fabinator session   <session>/imgs/frame_N.png + visualizations/viz_N.jpg (+ masks/, tracking/, ...),
                         assets matched by the trailing number of the file name.
     Review Tool folder  N.bmp next to segmneted_N.bmp (or segmneted_N_1_<model>_<size>.bmp), any image type.
   Folders whose name starts with "_" or "." are skipped (e.g. _DELETED_FRAMES, _old_model_backup). */
'use strict';
const Sources = (() => {
  const IMG = '(?:png|jpe?g|bmp|tiff?|webp)';
  const IMG_RE = new RegExp('\\.' + IMG + '$', 'i');
  const ORIG_RE = new RegExp('^(\\d+)\\.' + IMG + '$', 'i');
  const SEG_PRE_RE = new RegExp('^segm(?:ne|en)ted[_-](\\d+)(?:[_-][^/]*)?\\.' + IMG + '$', 'i');
  const SEG_SUF_RE = new RegExp('^(\\d+)[_-]segm(?:ne|en)ted(?:[_-][^/]*)?\\.' + IMG + '$', 'i');
  const NUM_RE = /(\d+)$/;
  const TRASH = '_DELETED_FRAMES';
  const MAX_DEPTH = 6;
  const MAX_ENTRIES = 400000;
  const VIZ_DIRS = ['visualizations', 'visualization', 'viz', 'overlay', 'overlays'];

  const skipName = n => n.startsWith('.') || n.startsWith('_') || n === 'System Volume Information' || n === '$RECYCLE.BIN';
  const trailingNum = name => { const m = NUM_RE.exec(name.replace(/\.[^.]*$/, '')); return m ? parseInt(m[1], 10) : null; };
  const segNum = name => { const m = SEG_PRE_RE.exec(name) || SEG_SUF_RE.exec(name); return m ? parseInt(m[1], 10) : null; };
  const origNum = name => { const m = ORIG_RE.exec(name); return m ? parseInt(m[1], 10) : null; };
  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });

  function newDir(name, path, parent) { return { kind: 'dir', name, path, parent, dirs: new Map(), files: new Map() }; }
  function addFile(dir, name, extra) {
    const f = Object.assign({ kind: 'file', name, path: dir.path ? dir.path + '/' + name : name, parent: dir }, extra);
    dir.files.set(name, f);
    return f;
  }
  function childDir(dir, name) {
    let d = dir.dirs.get(name);
    if (!d) { d = newDir(name, dir.path ? dir.path + '/' + name : name, dir); dir.dirs.set(name, d); }
    return d;
  }

  /* ---------- File System Access folder ---------- */
  async function fromHandle(handle, onProgress) {
    const root = newDir(handle.name, '', null);
    root.handle = handle;
    let entries = 0, dirs = 0, truncated = false;
    async function walk(node, depth) {
      dirs++;
      const subs = [];
      for await (const [name, h] of node.handle.entries()) {
        if (++entries > MAX_ENTRIES) { truncated = true; break; }
        if (h.kind === 'file') addFile(node, name, {});
        else if (!skipName(name)) { const d = childDir(node, name); d.handle = h; subs.push(d); }
      }
      if (onProgress && dirs % 20 === 0) onProgress(dirs, entries);
      if (depth < MAX_DEPTH && !truncated) for (const d of subs.sort((a, b) => byName(a.name, b.name))) await walk(d, depth + 1);
    }
    await walk(root, 0);
    return {
      type: 'dir', label: handle.name, root, truncated, canWrite: true,
      async getBlob(f) { return (await f.parent.handle.getFileHandle(f.name)).getFile(); },
    };
  }

  /* ---------- <input webkitdirectory> ---------- */
  function fromFileList(fileList) {
    const files = Array.from(fileList);
    const rootName = files.length ? files[0].webkitRelativePath.split('/')[0] : 'folder';
    const root = newDir(rootName, '', null);
    for (const file of files) {
      const parts = file.webkitRelativePath.split('/').slice(1);
      if (!parts.length || parts.slice(0, -1).some(skipName) || parts.length - 1 > MAX_DEPTH + 1) continue;
      let d = root;
      for (const p of parts.slice(0, -1)) d = childDir(d, p);
      addFile(d, parts[parts.length - 1], { file });
    }
    return { type: 'list', label: rootName, root, truncated: false, canWrite: false, async getBlob(f) { return f.file; } };
  }

  /* ---------- .zip ---------- */
  async function fromZip(file) {
    const z = await ZipRead.open(file);
    const label = file.name || 'archive.zip';
    const root = newDir(label, '', null);
    for (const e of z.entries) {
      const parts = e.name.split('/').filter(Boolean);
      if (!parts.length || parts.slice(0, -1).some(skipName) || parts[0] === '__MACOSX') continue;
      let d = root;
      if (e.isDir) { for (const p of parts) if (!skipName(p)) d = childDir(d, p); continue; }
      for (const p of parts.slice(0, -1)) d = childDir(d, p);
      addFile(d, parts[parts.length - 1], { entry: e });
    }
    return { type: 'zip', label, root, truncated: false, canWrite: false, entries: z.entries.length, zip: z, file,
             async getBlob(f) { return z.read(f.entry); } };
  }

  /* ---------- sessions and frames ---------- */
  function fabSession(dir) {
    const imgs = dir.dirs.get('imgs');
    const index = new Map();                       // sub -> Map(num -> [file])
    for (const [name, sub] of dir.dirs) {
      if (name === 'imgs') continue;
      const m = new Map();
      for (const f of sub.files.values()) {
        const n = trailingNum(f.name);
        if (n !== null) { if (!m.has(n)) m.set(n, []); m.get(n).push(f); }
      }
      index.set(name, m);
    }
    const vizSub = VIZ_DIRS.find(v => index.has(v));
    const s = { kind: 'fab', dir, path: dir.path, issuesFile: dir.files.get('issues.json') || null, frames: [], subs: [...index.keys()].sort() };
    const imgFiles = [...imgs.files.values()].filter(f => IMG_RE.test(f.name)).sort((a, b) => byName(a.name, b.name));
    for (const f of imgFiles) {
      const num = trailingNum(f.name);
      if (num === null) continue;
      const others = {};
      for (const [sub, m] of index) if (m.has(num)) others[sub] = m.get(num);
      const viz = vizSub ? (others[vizSub] || []).find(v => IMG_RE.test(v.name)) || null : null;
      s.frames.push({ session: s, num, img: f, viz, others });
    }
    s.frames.sort((a, b) => a.num - b.num);
    return s.frames.length ? s : null;
  }

  function rtSession(dir) {
    const origs = new Map(), segs = new Map();
    for (const f of dir.files.values()) {
      let n = segNum(f.name);
      if (n !== null) { if (!segs.has(n)) segs.set(n, []); segs.get(n).push(f); continue; }
      n = origNum(f.name);
      if (n !== null && !origs.has(n)) origs.set(n, f);
    }
    if (![...segs.keys()].some(n => origs.has(n))) return null;
    const s = { kind: 'rt', dir, path: dir.path, issuesFile: dir.files.get('issues.json') || null, frames: [], subs: [],
                orphanSegs: [...segs.keys()].filter(n => !origs.has(n)).length };
    for (const num of [...origs.keys()].sort((a, b) => a - b)) {
      const sv = (segs.get(num) || []).sort((a, b) => a.name.length - b.name.length || byName(a.name, b.name));
      s.frames.push({ session: s, num, img: origs.get(num), viz: sv[0] || null, others: { '': [origs.get(num), ...sv] } });
    }
    return s;
  }

  function scan(source) {
    const sessions = [];
    (function visit(dir, depth) {
      if (dir.dirs.has('imgs')) { const s = fabSession(dir); if (s) { sessions.push(s); return; } }
      const rt = rtSession(dir);
      if (rt) sessions.push(rt);
      if (depth < MAX_DEPTH) for (const d of [...dir.dirs.values()].sort((a, b) => byName(a.name, b.name))) visit(d, depth + 1);
    })(source.root, 0);
    // short, unique tags for the frame list
    const base = s => {
      const parts = (s.path ? s.path.split('/') : []);
      let last = parts.length ? parts[parts.length - 1] : source.label.replace(/\.zip$/i, '');
      let pre = '';
      if (/^fab_/i.test(last) && parts.length > 1) { last = parts[parts.length - 2]; pre = 'fab '; }   // fab_<model> export subfolder
      const team = /[A-Z]{2,5}@[A-Z]{2,5}/.exec(last);
      if (team && last !== team[0]) {                       // '2026.10.27_NBA_DET@NYK_MSG_1stQuarter' -> 'DET@NYK 1stQuarter'
        const tail = last.slice(team.index + team[0].length).split(/[_ ]/).filter(Boolean).pop() || '';
        return pre + team[0] + (tail && !/^(PGM|Clean|CleanPGM|WeakFrames)$/i.test(tail) ? ' ' + tail : '');
      }
      if (s.kind === 'fab' && last.includes('_') && !team) {
        const t = last.slice(last.lastIndexOf('_') + 1);
        if (!/^\d+$/.test(t)) return pre + t;
      }
      return pre + last;
    };
    const cand = sessions.map(base);
    sessions.forEach((s, i) => {
      let t = cand[i];
      if (cand.filter(c => c === t).length > 1) t = (s.path.split('/').slice(-2).join('/') || source.label);
      s.name = s.path || source.label;
      s.tag = t.length > 22 ? t.slice(0, 21) + '…' : t;
    });
    return sessions;
  }

  /* ---------- delete support (dir sources only) ---------- */
  async function frameFiles(fr) {
    // every file of this frame, listed fresh from disk: [{dirHandle, name, sub}]
    const s = fr.session, out = [];
    if (s.kind === 'fab') {
      for await (const [name, h] of s.dir.handle.entries()) {
        if (h.kind !== 'directory' || skipName(name)) continue;
        for await (const [fn, fh] of h.entries()) if (fh.kind === 'file' && trailingNum(fn) === fr.num) out.push({ dirHandle: h, name: fn, sub: name });
      }
    } else {
      for await (const [fn, fh] of s.dir.handle.entries()) {
        if (fh.kind === 'file' && (segNum(fn) === fr.num || origNum(fn) === fr.num)) out.push({ dirHandle: s.dir.handle, name: fn, sub: '' });
      }
    }
    return out;
  }

  async function moveFile(fromDir, toDir, name) {
    const fh = await fromDir.getFileHandle(name);
    if (typeof fh.move === 'function') {
      try { await fh.move(toDir); return 'move'; } catch (e) { /* fall back to copy + remove */ }
    }
    const file = await fh.getFile();
    const nh = await toDir.getFileHandle(name, { create: true });
    const w = await nh.createWritable();
    await w.write(file);
    await w.close();
    await fromDir.removeEntry(name);
    return 'copy';
  }

  async function trashDir(rootHandle, session, sub) {
    let d = await rootHandle.getDirectoryHandle(TRASH, { create: true });
    for (const p of (session.path ? session.path.split('/') : []).concat(sub ? [sub] : [])) d = await d.getDirectoryHandle(p, { create: true });
    return d;
  }

  /* ---------- cleaned zip (zip sources) ---------- */
  function frameEntries(fr) {
    // the zip entries of one frame, matched exactly like a folder delete: Fabinator = every subfolder of the session,
    // Review Tool = N.<ext> and its segmneted_N overlays
    const s = fr.session, out = [];
    if (s.kind === 'fab') {
      for (const sub of s.dir.dirs.values()) for (const f of sub.files.values()) if (f.entry && trailingNum(f.name) === fr.num) out.push(f.entry);
    } else {
      for (const f of s.dir.files.values()) if (f.entry && (segNum(f.name) === fr.num || origNum(f.name) === fr.num)) out.push(f.entry);
    }
    return out;
  }

  function cleanPlan(src, frames) {
    const drop = new Set();
    for (const f of frames) for (const e of frameEntries(f)) drop.add(e);
    return { plan: ZipClean.plan(src.zip, drop), files: drop.size };
  }

  return { fromHandle, fromFileList, fromZip, scan, frameFiles, moveFile, trashDir, frameEntries, cleanPlan,
           trailingNum, segNum, origNum, TRASH };
})();
if (typeof window !== 'undefined') window.Sources = Sources;

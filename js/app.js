/* Segmentation Review (browser edition of seg_review.py): overlay each original frame on its segmentation
   visualization with an opacity slider, zoom/pan, step through frames, see issue boxes, and cull bad frames. */
'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const CAN_PICK = typeof window.showDirectoryPicker === 'function';
  const CACHE_MAX = 8;
  const ZOOM_MAX = 8;
  const ISSUE_COL = { GAP: '#ffe600', LIMB: '#00e5ff', MISS: '#ff3cff' };
  const ISSUE_PAD = 8, ISSUE_MIN = 26;

  const st = {
    src: null, sessions: [], frames: [], view: [], idx: 0,
    zoom: null, cx: 0.5, cy: 0.5, drag: null,
    opacity: +(localStorage.getItem('sr-opacity') ?? 50), hl: localStorage.getItem('sr-hl') !== '0',
    cache: new Map(), issues: new Map(), undo: [], issI: -1, token: 0, msg: '', busy: false,
    marks: new Set(), marksKey: null, markUndo: [],
  };
  const cv = $('cv'), ctx = cv.getContext('2d');

  /* ---------------- recent folders (handles kept in IndexedDB) ---------------- */
  const DB = {
    open() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('seg-review', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('recent');
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
    },
    async get() {
      try {
        const db = await this.open();
        return await new Promise(res => { const q = db.transaction('recent').objectStore('recent').get('list'); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); });
      } catch (e) { return []; }
    },
    async put(list) {
      try { const db = await this.open(); db.transaction('recent', 'readwrite').objectStore('recent').put(list, 'list'); } catch (e) { /* private mode */ }
    },
  };
  async function rememberFolder(handle) {
    const list = await DB.get();
    const out = [{ handle, name: handle.name, when: Date.now() }];
    for (const r of list) if (out.length < 6 && !(await r.handle.isSameEntry(handle).catch(() => false))) out.push(r);
    await DB.put(out);
    showRecent();
  }
  async function showRecent() {
    const box = $('recent');
    if (!CAN_PICK) { box.hidden = true; return; }
    const list = await DB.get();
    box.hidden = !list.length;
    const ul = $('recentList');
    ul.textContent = '';
    for (const r of list) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'link'; b.textContent = r.name;
      b.title = 'Reopen this folder (last opened ' + new Date(r.when).toLocaleString() + ')';
      b.onclick = async () => {
        try {
          if ((await r.handle.queryPermission({ mode: 'read' })) !== 'granted' &&
              (await r.handle.requestPermission({ mode: 'read' })) !== 'granted') return;
          await openDirHandle(r.handle);
        } catch (e) { flash('Could not reopen ' + r.name + ': ' + e.message); }
      };
      const li = document.createElement('li'); li.appendChild(b); ul.appendChild(li);
    }
  }

  /* ---------------- opening ---------------- */
  async function openDirHandle(handle) {
    setBusy('Scanning ' + handle.name + '…');
    try {
      const src = await Sources.fromHandle(handle, (d, n) => setBusy('Scanning ' + handle.name + '… ' + d + ' folders, ' + n + ' files'));
      await load(src);
      rememberFolder(handle);
    } catch (e) { setBusy(''); flash('Could not open the folder: ' + e.message); }
  }
  async function openZipFile(file, handle) {
    setBusy('Reading ' + file.name + '…');
    try { const src = await Sources.fromZip(file); src.fileHandle = handle || null; await load(src); }
    catch (e) { setBusy(''); flash('Could not open ' + file.name + ': ' + e.message); }
  }
  async function pickFolder() {
    if (!CAN_PICK) { $('dirInput').click(); return; }
    let h;
    try { h = await window.showDirectoryPicker({ id: 'seg-review', mode: 'read' }); }
    catch (e) { return; }                                        // cancelled
    await openDirHandle(h);
  }
  async function pickZip() {
    if (typeof window.showOpenFilePicker === 'function') {
      let hs;
      try { hs = await window.showOpenFilePicker({ id: 'seg-review-zip', types: [{ description: 'Zip archive', accept: { 'application/zip': ['.zip'] } }] }); }
      catch (e) { return; }
      await openZipFile(await hs[0].getFile(), hs[0]);
    } else $('zipInput').click();
  }

  async function load(src) {
    const sessions = Sources.scan(src);
    for (const b of st.cache.values()) closePair(b);
    Object.assign(st, { src, sessions, frames: sessions.flatMap(s => s.frames), idx: 0, zoom: null, cx: 0.5, cy: 0.5, undo: [], issI: -1 });
    st.cache.clear();
    st.issues = new Map();
    for (const s of sessions) {
      if (!s.issuesFile) continue;
      try {
        const d = JSON.parse(await (await src.getBlob(s.issuesFile)).text());
        for (const [k, v] of Object.entries(d.frames || {})) st.issues.set(s.path + '|' + parseInt(k, 10), Object.assign({}, v, { image_size: d.image_size }));
      } catch (e) { /* ignore a bad issues.json */ }
    }
    const sel = $('sessionSel');
    sel.textContent = '';
    sel.appendChild(new Option('All sessions (' + st.frames.length + ' frames)', ''));
    sessions.forEach((s, i) => sel.appendChild(new Option((s.kind === 'fab' ? 'Fabinator: ' : 'Review Tool: ') + s.name + ' (' + s.frames.length + ')', String(i))));
    const isZip = src.type === 'zip';
    st.marks = new Set(); st.markUndo = []; st.marksKey = null;
    let restored = 0;
    if (isZip) {
      st.marksKey = 'sr-marks:' + src.file.name + ':' + src.file.size + ':' + (src.file.lastModified || 0);
      const valid = new Set(st.frames.map(markKey));
      try { for (const k of JSON.parse(localStorage.getItem(st.marksKey) || '[]')) if (valid.has(k)) st.marks.add(k); } catch (e) { /* none */ }
      restored = st.marks.size;
      sel.appendChild(new Option('', 'marked'));
    }
    sel.disabled = sessions.length < 2 && !isZip;
    document.title = 'Segmentation Review: ' + src.label;
    $('srcName').textContent = src.label + (isZip ? ' (zip)' : src.canWrite ? '' : ' (read-only)');
    $('del').disabled = !(src.canWrite || isZip); $('undo').disabled = true;
    $('del').textContent = isZip ? '✗ Mark for removal' : '🗑 Delete frame (all assets)';
    $('del').title = isZip ? 'Mark this frame for removal (Delete key; again to unmark, Ctrl+Z undoes). "Save cleaned zip" then writes a copy without the marked frames; the zip you opened is never changed.' :
      src.canWrite ? 'Move every file of this frame to _DELETED_FRAMES (Delete key). Ctrl+Z undoes.' :
      'Delete needs Chrome or Edge and a folder opened with "Open folder" (folders opened in other browsers are read-only).';
    $('saveZip').hidden = !isZip;
    refreshMarks();
    setBusy('');
    applyFilter();
    if (!st.frames.length) {
      flash('No frames found in ' + src.label + '. Expected <session>/imgs/ + visualizations/ (Fabinator) or N.bmp + segmneted_N.bmp (Review Tool).' + (src.truncated ? ' The folder is very large; open a smaller one.' : ''));
    } else {
      const fab = sessions.filter(s => s.kind === 'fab').length, rt = sessions.length - fab;
      flash('Opened ' + src.label + ': ' + st.frames.length + ' frame' + (st.frames.length === 1 ? '' : 's') + ' in ' + (fab ? fab + ' Fabinator session' + (fab > 1 ? 's' : '') : '') +
            (fab && rt ? ' and ' : '') + (rt ? rt + ' Review Tool folder' + (rt > 1 ? 's' : '') : '') + '.' + (src.truncated ? ' (Listing stopped early: very large folder.)' : '') +
            (restored ? ' Restored ' + restored + ' frame' + (restored > 1 ? 's' : '') + ' marked for removal last time.' : ''));
    }
  }

  function applyFilter(keepFrame) {
    const v = $('sessionSel').value;
    const cur = keepFrame || st.view[st.idx];
    st.view = v === '' ? st.frames.slice() : v === 'marked' ? st.frames.filter(f => st.marks.has(markKey(f))) : st.frames.filter(f => f.session === st.sessions[+v]);
    fillList();
    const i = cur ? st.view.indexOf(cur) : -1;
    show(i >= 0 ? i : 0);
  }

  /* ---------------- list ---------------- */
  function label(f) {
    const it = st.issues.get(f.session.path + '|' + f.num);
    return { tag: f.session.tag, num: String(f.num).padStart(6, '0'), rank: it && it.rank != null ? '#' + it.rank : '', noviz: !f.viz };
  }
  function fillList() {
    const ul = $('list');
    ul.textContent = '';
    const frag = document.createDocumentFragment();
    st.view.forEach((f, i) => {
      const L = label(f), li = document.createElement('li');
      li.dataset.i = i;
      li.innerHTML = '<span class="tag"></span><span class="num"></span><span class="rank"></span>' + (L.noviz ? '<span class="noviz">no viz</span>' : '') + '<span class="mk">✗</span>';
      if (st.marks.has(markKey(f))) li.classList.add('marked');
      li.children[0].textContent = L.tag; li.children[1].textContent = L.num; li.children[2].textContent = L.rank;
      li.title = f.session.name + ' / ' + f.img.name + (f.viz ? ' + ' + f.viz.name : ' (no visualization)');
      frag.appendChild(li);
    });
    ul.appendChild(frag);
    $('count').textContent = st.view.length ? st.view.length + ' frames' : '';
  }
  function markList() {
    const ul = $('list');
    const old = ul.querySelector('li.cur');
    if (old) old.classList.remove('cur');
    const li = ul.children[st.idx];
    if (li) { li.classList.add('cur'); li.scrollIntoView({ block: 'nearest' }); }
  }

  /* ---------------- images ---------------- */
  function closePair(p) { if (p && p.img) p.img.close(); if (p && p.viz) p.viz.close(); }
  async function decode(fileNode) {
    const blob = await st.src.getBlob(fileNode);
    return await createImageBitmap(blob);
  }
  function getPair(f) {
    const key = f.session.path + '|' + f.img.name;
    let p = st.cache.get(key);
    if (p) { st.cache.delete(key); st.cache.set(key, p); return p.ready; }
    p = { img: null, viz: null };
    p.ready = (async () => {
      const [img, viz] = await Promise.all([decode(f.img), f.viz ? decode(f.viz).catch(() => null) : null]);
      p.img = img; p.viz = viz;
      return p;
    })();
    p.ready.catch(() => st.cache.delete(key));
    st.cache.set(key, p);
    while (st.cache.size > CACHE_MAX) {
      const [k, old] = st.cache.entries().next().value;
      st.cache.delete(k);
      old.ready.then(closePair, () => {});
    }
    return p.ready;
  }
  function prefetch() {
    for (const d of [1, -1, 2]) { const f = st.view[st.idx + d]; if (f) getPair(f).catch(() => {}); }
  }

  /* ---------------- navigation ---------------- */
  function show(i) {
    if (!st.view.length) { st.idx = 0; markList(); draw(); return; }
    st.idx = Math.max(0, Math.min(i, st.view.length - 1));
    st.issI = -1;
    markList();
    draw();
    prefetch();
  }
  const step = d => show(st.idx + d);

  /* ---------------- opacity ---------------- */
  function setOpacity(v) {
    st.opacity = Math.max(0, Math.min(100, Math.round(v)));
    $('op').value = st.opacity;
    $('opVal').textContent = st.opacity + '%';
    localStorage.setItem('sr-opacity', st.opacity);
    draw();
  }
  const flip = () => setOpacity(st.opacity >= 50 ? 0 : 100);

  /* ---------------- drawing ---------------- */
  function canvasSize() {
    const r = $('stage').getBoundingClientRect();
    return { cw: Math.max(1, r.width), ch: Math.max(1, r.height) };
  }
  let lastGeom = null;                       // for mouse maths: {w, h, z, ox, oy, x0, y0}
  async function draw() {
    const token = ++st.token;
    const { cw, ch } = canvasSize();
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) { cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr); }
    $('empty').hidden = !!st.view.length;
    const f = st.view[st.idx];
    if (!f) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height); lastGeom = null; status(); return; }
    let p;
    try { p = await getPair(f); }
    catch (e) { if (token === st.token) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height); status('Could not load ' + f.img.name + ': ' + e.message); } return; }
    if (token !== st.token) return;
    const { img, viz } = p, w = img.width, h = img.height;
    const fit = Math.min(cw / w, ch / h);
    const z = st.zoom || fit;
    const sw = Math.min(w, cw / z), sh = Math.min(h, ch / z);
    st.cx = Math.min(Math.max(st.cx, sw / 2 / w), 1 - sw / 2 / w);
    st.cy = Math.min(Math.max(st.cy, sh / 2 / h), 1 - sh / 2 / h);
    const x0 = st.cx * w - sw / 2, y0 = st.cy * h - sh / 2;
    const ow = sw * z, oh = sh * z, ox = (cw - ow) / 2, oy = (ch - oh) / 2;
    lastGeom = { w, h, z, fit, ox, oy, x0, y0 };

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = z < 2;          // sharp pixels when zoomed in, like the desktop tool
    ctx.imageSmoothingQuality = 'high';
    const a = st.opacity / 100;
    if (viz && a < 1) {
      const kx = viz.width / w, ky = viz.height / h;
      ctx.globalAlpha = 1;
      ctx.drawImage(viz, x0 * kx, y0 * ky, sw * kx, sh * ky, ox, oy, ow, oh);
      if (a > 0) { ctx.globalAlpha = a; ctx.drawImage(img, x0, y0, sw, sh, ox, oy, ow, oh); }
    } else {
      ctx.globalAlpha = 1;
      ctx.drawImage(img, x0, y0, sw, sh, ox, oy, ow, oh);
    }
    ctx.globalAlpha = 1;
    if (st.hl) drawIssues(f, w, h, z, ox, oy, x0, y0, cw, ch);
    status();
  }

  function issueBoxes(f, w, h) {
    const it = st.issues.get(f.session.path + '|' + f.num);
    if (!it) return [];
    const [iw, ih] = it.image_size || [w, h];
    const sx = w / (iw || w), sy = h / (ih || h);
    return (it.issues || []).filter(i => Array.isArray(i.box) && i.box.length === 4)
      .map(i => ({ x0: i.box[0] * sx, y0: i.box[1] * sy, x1: i.box[2] * sx, y1: i.box[3] * sy, type: i.type || '' }));
  }
  function drawIssues(f, w, h, z, ox, oy, x0, y0, cw, ch) {
    issueBoxes(f, w, h).forEach((b, k) => {
      let a = ox + (b.x0 - ISSUE_PAD - x0) * z, t = oy + (b.y0 - ISSUE_PAD - y0) * z;
      let c = ox + (b.x1 + ISSUE_PAD - x0) * z, d = oy + (b.y1 + ISSUE_PAD - y0) * z;
      if (c - a < ISSUE_MIN) { const m = (a + c) / 2; a = m - ISSUE_MIN / 2; c = m + ISSUE_MIN / 2; }
      if (d - t < ISSUE_MIN) { const m = (t + d) / 2; t = m - ISSUE_MIN / 2; d = m + ISSUE_MIN / 2; }
      if (c < 0 || a > cw || d < 0 || t > ch) return;
      const col = ISSUE_COL[b.type] || '#ffffff';
      ctx.lineWidth = 4; ctx.strokeStyle = '#000'; ctx.strokeRect(a, t, c - a, d - t);
      ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.strokeRect(a, t, c - a, d - t);
      ctx.font = 'bold 14px Segoe UI, system-ui, sans-serif'; ctx.fillStyle = col; ctx.textBaseline = 'bottom';
      ctx.fillText(String(k + 1), a + 2, t - 3);
    });
  }

  function status(err) {
    const f = st.view[st.idx];
    let txt;
    if (err) txt = err;
    else if (!f) txt = st.src ? st.src.label + ': no frames' : 'Open a folder or a Fabinator zip to start.';
    else {
      const s = f.session;
      const kind = s.kind === 'fab' ? 'Fabinator' : 'Review Tool';
      const assets = s.kind === 'fab'
        ? '[imgs:1' + Object.keys(f.others).sort().map(k => ', ' + k + ':' + f.others[k].length).join('') + ']'
        : '[' + f.img.name + (f.viz ? ' + ' + f.viz.name : '') + ']';
      const it = st.issues.get(s.path + '|' + f.num);
      let itxt = '';
      if (it) itxt = '   |   ' + (it.rank != null ? 'rank ' + it.rank + '  ' : '') +
        (it.issues || []).map((i, k) => (k + 1) + ':' + (i.type || '?')).join(', ') + '   ' + (it.note || '');
      txt = (st.idx + 1) + '/' + st.view.length + '   ' + kind + ': ' + s.name + '   frame ' + String(f.num).padStart(6, '0') +
        '   ' + assets + '   opacity ' + st.opacity + '%   zoom ' + (st.zoom ? Math.round(st.zoom * 100) + '%' : 'fit') +
        (f.viz ? '' : '   ⚠ NO VISUALIZATION') + (st.marks.has(markKey(f)) ? '   ✗ MARKED FOR REMOVAL' : '') + itxt;
    }
    $('markBadge').hidden = !(f && st.marks.has(markKey(f)));
    $('statusText').textContent = txt;
    $('statusMsg').textContent = st.msg;
  }
  let msgTimer = 0;
  function flash(m) { st.msg = m; status(); clearTimeout(msgTimer); msgTimer = setTimeout(() => { st.msg = ''; status(); }, 12000); }
  function setBusy(m) { st.busy = !!m; $('busy').textContent = m; $('busy').hidden = !m; }

  /* ---------------- zoom / pan ---------------- */
  function fitView() { st.zoom = null; st.cx = st.cy = 0.5; draw(); }
  function zoomAt(px, py, factor) {
    const g = lastGeom;
    if (!g) return;
    const { cw, ch } = canvasSize();
    const z = st.zoom || g.fit;
    const nz = Math.max(g.fit, Math.min(z * factor, ZOOM_MAX));
    const ix = st.cx * g.w + (px - cw / 2) / z, iy = st.cy * g.h + (py - ch / 2) / z;   // image pixel under the cursor
    st.cx = (ix - (px - cw / 2) / nz) / g.w;
    st.cy = (iy - (py - ch / 2) / nz) / g.h;
    st.zoom = nz <= g.fit * 1.001 ? null : nz;
    if (!st.zoom) st.cx = st.cy = 0.5;
    draw();
  }
  $('stage').addEventListener('wheel', e => {
    if (!st.view.length) return;
    e.preventDefault();
    const r = cv.getBoundingClientRect();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.min(2, Math.max(0.5, Math.pow(1.25, -dy / 100))));
  }, { passive: false });
  cv.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !lastGeom) return;
    cv.setPointerCapture(e.pointerId);
    st.drag = { x: e.clientX, y: e.clientY, cx: st.cx, cy: st.cy };
    cv.classList.add('grabbing');
  });
  cv.addEventListener('pointermove', e => {
    if (!st.drag || !st.zoom || !lastGeom) return;
    st.cx = st.drag.cx - (e.clientX - st.drag.x) / (st.zoom * lastGeom.w);
    st.cy = st.drag.cy - (e.clientY - st.drag.y) / (st.zoom * lastGeom.h);
    draw();
  });
  const endDrag = () => { st.drag = null; cv.classList.remove('grabbing'); };
  cv.addEventListener('pointerup', endDrag);
  cv.addEventListener('pointercancel', endDrag);
  cv.addEventListener('dblclick', fitView);

  /* ---------------- issues ---------------- */
  function toggleHl() { st.hl = !st.hl; $('hl').checked = st.hl; localStorage.setItem('sr-hl', st.hl ? '1' : '0'); draw(); }
  async function nextIssue() {
    const f = st.view[st.idx];
    if (!f) return;
    const p = await getPair(f).catch(() => null);
    if (!p) return;
    const w = p.img.width, h = p.img.height, boxes = issueBoxes(f, w, h);
    if (!boxes.length) { flash('No issues listed for this frame.'); return; }
    st.issI = (st.issI + 1) % boxes.length;
    const b = boxes[st.issI];
    const { cw, ch } = canvasSize();
    const bw = Math.max(b.x1 - b.x0, 24), bh = Math.max(b.y1 - b.y0, 24);
    const fit = Math.min(cw / w, ch / h);
    const z = Math.max(fit, Math.min(cw / (bw * 5), ch / (bh * 5), 6));
    st.zoom = z <= fit * 1.001 ? null : z;
    st.cx = (b.x0 + b.x1) / 2 / w; st.cy = (b.y0 + b.y1) / 2 / h;
    if (!st.hl) toggleHl(); else draw();
  }

  /* ---------------- delete / undo ---------------- */
  async function ensureWrite() {
    const h = st.src && st.src.root.handle;
    if (!h || !st.src.canWrite) return false;
    if ((await h.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
    return (await h.requestPermission({ mode: 'readwrite' })) === 'granted';
  }
  /* ---------------- zip: mark frames, then save a cleaned copy ---------------- */
  const markKey = f => f.session.path + '|' + f.num;
  const gb = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : Math.max(0.1, n / 1e6).toFixed(1) + ' MB';
  function refreshMarks() {
    const n = st.marks.size;
    $('saveZip').textContent = '💾 Save cleaned zip… (' + n + ')';
    $('saveZip').disabled = !n;
    $('saveZip').title = n ? 'Write a copy of the zip without the ' + n + ' marked frame' + (n > 1 ? 's' : '') + ' (every file of each frame). The zip you opened is not changed.' : 'Mark frames with Delete first.';
    const o = $('sessionSel').querySelector('option[value="marked"]');
    if (o) o.textContent = 'Marked for removal (' + n + ')';
    if (st.marksKey) { try { if (n) localStorage.setItem(st.marksKey, JSON.stringify([...st.marks])); else localStorage.removeItem(st.marksKey); } catch (e) { /* full */ } }
  }
  function setMark(f, on) {
    const k = markKey(f);
    if (on) st.marks.add(k); else st.marks.delete(k);
    const i = st.view.indexOf(f), li = $('list').children[i];
    if (li) li.classList.toggle('marked', on);
    refreshMarks();
  }
  function toggleMark() {
    const f = st.view[st.idx];
    if (!f) return;
    const was = st.marks.has(markKey(f));
    setMark(f, !was);
    st.markUndo.push({ f, was });
    $('undo').disabled = false;
    if (!was && st.idx < st.view.length - 1) show(st.idx + 1); else draw();
    flash(was ? 'Unmarked frame ' + String(f.num).padStart(6, '0') + '.' :
      'Marked frame ' + String(f.num).padStart(6, '0') + ' for removal (' + st.marks.size + ' marked). "Save cleaned zip" writes a copy without them.');
  }
  function undoMark() {
    const u = st.markUndo.pop();
    if (!u) { flash('Nothing to undo.'); return; }
    setMark(u.f, u.was);
    $('undo').disabled = !st.markUndo.length;
    const i = st.view.indexOf(u.f);
    if (i >= 0) show(i); else draw();
    flash((u.was ? 'Marked frame ' : 'Unmarked frame ') + String(u.f.num).padStart(6, '0') + ' again.');
  }
  async function saveCleaned() {
    if (!st.src || st.src.type !== 'zip' || !st.marks.size || st.busy) return;
    const name = st.src.label.replace(/\.zip$/i, '') + '_cleaned.zip';
    let handle = null;
    if (typeof window.showSaveFilePicker === 'function') {
      try { handle = await window.showSaveFilePicker({ id: 'seg-review-save', suggestedName: name, types: [{ description: 'Zip archive', accept: { 'application/zip': ['.zip'] } }] }); }
      catch (e) { return; }                                  // cancelled
    }
    await writeCleaned(handle, name);
  }
  async function writeCleaned(handle, name) {
    const frames = st.frames.filter(f => st.marks.has(markKey(f)));
    let r;
    try { r = Sources.cleanPlan(st.src, frames); } catch (e) { flash(e.message); return; }
    const plan = r.plan, file = st.src.file;
    const what = frames.length + ' frame' + (frames.length > 1 ? 's' : '') + ' removed (' + r.files + ' files, ' + gb(plan.droppedBytes) + '), ' + plan.kept + ' files kept';
    if (!handle) {                                           // other browsers: a download built from slices of the original
      const url = URL.createObjectURL(new Blob(plan.pieces.map(p => p instanceof Uint8Array ? p : file.slice(p.a, p.b)), { type: 'application/zip' }));
      const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30 * 60 * 1000);
      flash('Downloading ' + name + ' (' + gb(plan.size) + '): ' + what + '. The original zip is unchanged.');
      return plan;
    }
    if (st.src.fileHandle && await handle.isSameEntry(st.src.fileHandle).catch(() => false)) {
      flash('That is the zip you opened. Pick another name: the original is never overwritten.'); return;
    }
    setBusy('Saving ' + handle.name + '…');
    let w = null;
    try {
      w = await handle.createWritable();
      const CH = 32 << 20;
      let done = 0, t = 0;
      for (const p of plan.pieces) {
        if (p instanceof Uint8Array) { await w.write(p); done += p.length; continue; }
        for (let a = p.a; a < p.b; a += CH) {
          const b = Math.min(p.b, a + CH);
          await w.write(file.slice(a, b));
          done += b - a;
          if (Date.now() - t > 300) { t = Date.now(); setBusy('Saving ' + handle.name + '… ' + Math.floor(done / plan.size * 100) + '%  (' + gb(done) + ' of ' + gb(plan.size) + ')'); }
        }
      }
      await w.close();
    } catch (e) {
      if (w) { try { await w.abort(); } catch (e2) { /* already closed */ } }
      setBusy(''); flash('Save failed, nothing was saved: ' + e.message); return;
    }
    setBusy('Checking ' + handle.name + '…');
    try {                                                    // read the saved zip back: size, every name, every entry header
      const out = await handle.getFile();
      if (out.size !== plan.size) throw new Error('size is ' + out.size + ', expected ' + plan.size);
      const z = await ZipRead.open(out);
      const drop = new Set(frames.flatMap(f => Sources.frameEntries(f)));
      const want = st.src.zip.entries.filter(e => !drop.has(e)).map(e => e.name);
      if (z.entries.length !== want.length || z.entries.some((e, i) => e.name !== want[i])) throw new Error('the file list does not match');
      for (const e of z.entries) {
        const dv = new DataView(await out.slice(e.offset, e.offset + 4).arrayBuffer());
        if (dv.byteLength < 4 || dv.getUint32(0, true) !== 0x04034b50) throw new Error('entry ' + e.name + ' is not where the index says');
      }
    } catch (e) {
      setBusy(''); flash('Saved ' + handle.name + ' but the check FAILED (' + e.message + '). Do not use that file.'); return;
    }
    setBusy('');
    flash('Saved ' + handle.name + ' (' + gb(plan.size) + '): ' + what + '. Checked: it reads back correctly. The original zip is unchanged.');
    return plan;
  }

  async function deleteCurrent() {
    const f = st.view[st.idx];
    if (!f || st.busy) return;
    if (st.src.type === 'zip') { toggleMark(); return; }
    if (!st.src.canWrite) { flash($('del').title); return; }
    if (!(await ensureWrite())) { flash('Delete needs permission to edit the folder; nothing was deleted.'); return; }
    setBusy('Deleting frame ' + f.num + '…');
    const moved = [];
    try {
      const files = await Sources.frameFiles(f);
      for (const x of files) {
        const to = await Sources.trashDir(st.src.root.handle, f.session, x.sub);
        await Sources.moveFile(x.dirHandle, to, x.name);
        moved.push({ from: x.dirHandle, to, name: x.name, sub: x.sub });
      }
    } catch (e) {
      for (const m of moved.reverse()) { try { await Sources.moveFile(m.to, m.from, m.name); } catch (e2) { /* keep going */ } }
      setBusy('');
      flash('Delete failed, nothing was deleted for frame ' + f.num + ': ' + e.message);
      return;
    }
    setBusy('');
    const key = f.session.path + '|' + f.img.name, p = st.cache.get(key);
    if (p) { st.cache.delete(key); p.ready.then(closePair, () => {}); }
    st.undo.push({ f, fi: st.frames.indexOf(f), vi: st.idx, moved });
    st.frames.splice(st.frames.indexOf(f), 1);
    f.session.frames.splice(f.session.frames.indexOf(f), 1);
    const pos = st.idx;
    st.view.splice(pos, 1);
    fillList();
    $('undo').disabled = false;
    show(Math.min(pos, st.view.length - 1));
    flash('Deleted frame ' + String(f.num).padStart(6, '0') + ' (' + moved.length + ' files: ' + moved.map(m => (m.sub ? m.sub + '/' : '') + m.name).join(', ') +
          ') → ' + st.src.label + '/' + Sources.TRASH + (f.session.path ? '' : ' (inside this folder: empty it before zipping)') + '.  Ctrl+Z to undo.');
  }
  async function undo() {
    if (st.src && st.src.type === 'zip') { undoMark(); return; }
    const u = st.undo.pop();
    if (!u) { flash('Nothing to undo.'); return; }
    if (!(await ensureWrite())) { st.undo.push(u); flash('Undo needs permission to edit the folder.'); return; }
    setBusy('Restoring frame ' + u.f.num + '…');
    const failed = [];
    for (const m of u.moved) { try { await Sources.moveFile(m.to, m.from, m.name); } catch (e) { failed.push(m.name + ': ' + e.message); } }
    setBusy('');
    st.frames.splice(Math.min(u.fi, st.frames.length), 0, u.f);
    const sf = u.f.session.frames;
    let k = sf.findIndex(x => x.num > u.f.num); if (k < 0) k = sf.length; sf.splice(k, 0, u.f);
    $('undo').disabled = !st.undo.length;
    applyFilter(u.f);
    flash(failed.length ? 'Undo incomplete: ' + failed.join('; ') : 'Restored frame ' + String(u.f.num).padStart(6, '0') + ' (' + u.moved.length + ' files).');
  }

  /* ---------------- wiring ---------------- */
  $('openDir').onclick = pickFolder; $('openDir2').onclick = pickFolder;
  $('openZip').onclick = pickZip; $('openZip2').onclick = pickZip;
  $('dirInput').onchange = async e => { if (e.target.files.length) { setBusy('Listing…'); await load(Sources.fromFileList(e.target.files)); } e.target.value = ''; };
  $('zipInput').onchange = async e => { if (e.target.files[0]) await openZipFile(e.target.files[0]); e.target.value = ''; };
  $('prev').onclick = () => step(-1); $('next').onclick = () => step(1);
  $('op').oninput = e => setOpacity(+e.target.value);
  $('vizOnly').onclick = () => setOpacity(0); $('half').onclick = () => setOpacity(50); $('origOnly').onclick = () => setOpacity(100);
  $('hl').checked = st.hl; $('hl').onchange = toggleHl;
  $('zoomIssue').onclick = nextIssue;
  $('fit').onclick = fitView;
  $('del').onclick = deleteCurrent; $('undo').onclick = undo; $('saveZip').onclick = saveCleaned;
  $('sessionSel').onchange = e => { applyFilter(); e.target.blur(); };      // so ← / → step frames again
  $('list').onclick = e => { const li = e.target.closest('li'); if (li) show(+li.dataset.i); };
  $('helpBtn').onclick = () => $('help').showModal();
  $('helpClose').onclick = () => $('help').close();
  new ResizeObserver(() => draw()).observe($('stage'));

  window.addEventListener('keydown', e => {
    if (e.target.tagName === 'SELECT' || (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox')) return;
    if ($('help').open) return;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'Z')) { e.preventDefault(); undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const acts = {
      ArrowLeft: () => step(-1), ArrowRight: () => step(1), ArrowUp: () => setOpacity(st.opacity + 10), ArrowDown: () => setOpacity(st.opacity - 10),
      ' ': flip, Delete: () => { if (!e.repeat) deleteCurrent(); }, f: fitView, F: fitView, h: toggleHl, H: toggleHl, z: nextIssue, Z: nextIssue,
      Home: () => show(0), End: () => show(st.view.length - 1), PageUp: () => step(-10), PageDown: () => step(10), '?': () => $('help').showModal(),
    };
    if (acts[k]) { e.preventDefault(); acts[k](); }
  });

  // drag a folder (Chrome/Edge) or a zip (any browser) onto the page
  window.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dropping'); });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
  window.addEventListener('drop', async e => {
    e.preventDefault();
    document.body.classList.remove('dropping');
    const item = e.dataTransfer.items && e.dataTransfer.items[0];
    if (item && typeof item.getAsFileSystemHandle === 'function') {
      const h = await item.getAsFileSystemHandle();
      if (h && h.kind === 'directory') { await openDirHandle(h); return; }
      if (h && h.kind === 'file') { const f = await h.getFile(); if (/\.zip$/i.test(f.name)) { await openZipFile(f, h); return; } }
    }
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f && /\.zip$/i.test(f.name)) await openZipFile(f);
    else flash('Drop a folder (Chrome/Edge) or a Fabinator .zip.');
  });

  if (!CAN_PICK) $('browserNote').hidden = false;
  setOpacity(st.opacity);
  showRecent();
  status();

  // seams for tests
  window.SegReview = { load, state: st, draw, show, setOpacity, zoomAt, fitView, deleteCurrent, undo, openZipFile, openDirHandle, writeCleaned };
})();

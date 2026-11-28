/*
 * gui/app.js — UI for the backend-free career-ops GUI (gui/index.html).
 *
 * Access model: the browser's File System Access API. The user picks the
 * career-ops folder once; the page can read and write only inside it, and
 * only after the browser's own permission prompt. Browsers without that API
 * (Firefox, Safari) get a read-only view through a folder upload.
 *
 * Every write is guarded: the file is re-read right before writing and the
 * write is refused when it changed since it was shown (an agent may have
 * edited it meanwhile). Edited user files are first copied to
 * data/gui-backups/. Status changes go through CareerOpsCore.applyStatusChange,
 * the set-status.mjs mirror, and are logged to data/status-log.tsv.
 */
(function () {
  'use strict';
  var C = window.CareerOpsCore;
  var $ = function (sel, el) { return (el || document).querySelector(sel); };
  var esc = C.escapeHtml;

  // ── file access ───────────────────────────────────────────────────────────
  var FS = {
    mode: null, // 'fsa' (read/write) | 'upload' (read-only)
    dir: null,
    files: null,
    name: '',
    get canWrite() { return this.mode === 'fsa'; },

    segments: function (path) {
      var parts = String(path).split('/').filter(Boolean);
      if (parts.some(function (p) { return p === '..' || p === '.'; })) throw new Error('Path escapes the project: ' + path);
      return parts;
    },
    dirHandle: async function (parts, create) {
      var h = this.dir;
      for (var i = 0; i < parts.length; i++) h = await h.getDirectoryHandle(parts[i], { create: !!create });
      return h;
    },
    file: async function (path) {
      if (this.mode === 'upload') return this.files.get(path) || null;
      var parts = this.segments(path);
      try {
        var d = await this.dirHandle(parts.slice(0, -1));
        var fh = await d.getFileHandle(parts[parts.length - 1]);
        return await fh.getFile();
      } catch (e) {
        if (e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) return null;
        throw e;
      }
    },
    read: async function (path) {
      var f = await this.file(path);
      return f ? await f.text() : null;
    },
    list: async function (path) {
      if (this.mode === 'upload') {
        var prefix = path ? path.replace(/\/$/, '') + '/' : '';
        var seen = new Map();
        this.files.forEach(function (file, p) {
          if (!p.startsWith(prefix)) return;
          var rest = p.slice(prefix.length).split('/');
          var kind = rest.length > 1 ? 'directory' : 'file';
          if (!seen.has(rest[0])) seen.set(rest[0], { name: rest[0], kind: kind, file: kind === 'file' ? file : null });
        });
        return sortEntries(Array.from(seen.values()));
      }
      var out = [];
      try {
        var d = await this.dirHandle(this.segments(path));
        for await (var entry of d.values()) out.push({ name: entry.name, kind: entry.kind, handle: entry });
      } catch (e) {
        if (e && e.name === 'NotFoundError') return [];
        throw e;
      }
      for (var i = 0; i < out.length; i++) {
        if (out[i].kind === 'file') { try { out[i].file = await out[i].handle.getFile(); } catch (e) { /* unreadable */ } }
      }
      return sortEntries(out);
    },
    /** Append without rewriting: a concurrent CLI append is never lost. */
    append: async function (path, text) {
      if (!this.canWrite) throw new Error('This browser opened the folder read-only.');
      var parts = this.segments(path);
      var d = await this.dirHandle(parts.slice(0, -1), true);
      var fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
      var file = await fh.getFile();
      var needsNewline = file.size > 0 && (await file.slice(file.size - 1).text()) !== '\n';
      var w = await fh.createWritable({ keepExistingData: true });
      await w.seek(file.size);
      await w.write((needsNewline ? '\n' : '') + text);
      await w.close();
    },
    write: async function (path, text) {
      if (!this.canWrite) throw new Error('This browser opened the folder read-only.');
      var parts = this.segments(path);
      var d = await this.dirHandle(parts.slice(0, -1), true);
      var fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
      // createWritable writes to a swap file and replaces the original on close.
      var w = await fh.createWritable();
      await w.write(text);
      await w.close();
    },
  };

  function sortEntries(list) {
    return list.sort(function (a, b) {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  /** Write `text` to `path` only if the file still equals `expected`. */
  async function guardedWrite(path, text, expected, opts) {
    opts = opts || {};
    var current = await FS.read(path);
    if (current !== expected) {
      var err = new Error(path + ' changed on disk since it was loaded (an agent or another window edited it). Reload, review, and try again.');
      err.code = 'conflict';
      throw err;
    }
    if (opts.backup && current != null) await FS.write(C.backupPath(path), current);
    await FS.write(path, text);
  }

  // ── persistence of the folder handle (IndexedDB; optional) ───────────────
  var IDB = {
    open: function () {
      return new Promise(function (resolve, reject) {
        var req = indexedDB.open('career-ops-gui', 1);
        req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    },
    get: async function (key) {
      try {
        var db = await this.open();
        return await new Promise(function (resolve) {
          var r = db.transaction('kv').objectStore('kv').get(key);
          r.onsuccess = function () { resolve(r.result); };
          r.onerror = function () { resolve(undefined); };
        });
      } catch (e) { return undefined; }
    },
    set: async function (key, value) {
      try {
        var db = await this.open();
        db.transaction('kv', 'readwrite').objectStore('kv').put(value, key);
      } catch (e) { /* remembering the folder is a convenience only */ }
    },
  };

  // ── app state ─────────────────────────────────────────────────────────────
  var S = {
    view: 'jobs',
    states: [],
    aliases: C.DEFAULT_ALIASES,
    trackerText: null,
    tracker: { rows: [], colmap: null },
    pipelineText: null,
    pipeline: { pending: [], processed: [] },
    filters: { q: '', status: '', minScore: '', hideClosed: true, sort: 'num', dir: -1 },
    editor: { path: null, loaded: null },
    filesPath: '',
    selected: null,
  };
  try { Object.assign(S.filters, JSON.parse(localStorage.getItem('co-gui-filters') || '{}')); } catch (e) { /* default filters */ }
  function saveFilters() { try { localStorage.setItem('co-gui-filters', JSON.stringify(S.filters)); } catch (e) { /* ignore */ } }

  var CLOSED = ['Rejected', 'Discarded', 'SKIP'];
  var TRACKER = 'data/applications.md';
  var PIPELINE = 'data/pipeline.md';
  var LEDGER = 'data/status-log.tsv';

  // ── toasts ────────────────────────────────────────────────────────────────
  function toast(msg, kind) {
    var t = document.createElement('div');
    t.className = 'toast ' + (kind || 'ok');
    t.textContent = msg;
    $('#toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, kind === 'error' ? 9000 : 3500);
  }

  // ── connect ───────────────────────────────────────────────────────────────
  async function connectFsa(handle) {
    FS.mode = 'fsa';
    FS.dir = handle;
    FS.name = handle.name;
    await IDB.set('dir', handle);
    await loadAll();
  }

  async function pickFolder() {
    if (!window.showDirectoryPicker) { $('#upload-input').click(); return; }
    try {
      var handle = await window.showDirectoryPicker({ id: 'career-ops', mode: 'readwrite' });
      await connectFsa(handle);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      toast('Could not open the folder: ' + e.message, 'error');
    }
  }

  async function reconnect() {
    var handle = await IDB.get('dir');
    if (!handle) return pickFolder();
    try {
      var perm = await handle.requestPermission({ mode: 'readwrite' });
      if (perm === 'granted') return connectFsa(handle);
    } catch (e) { /* fall through to picker */ }
    return pickFolder();
  }

  function onUpload(ev) {
    var list = Array.from(ev.target.files || []);
    if (!list.length) return;
    FS.mode = 'upload';
    FS.files = new Map();
    list.forEach(function (f) {
      var rel = (f.webkitRelativePath || f.name).split('/').slice(1).join('/');
      if (!rel || /(^|\/)(node_modules|\.git)\//.test(rel)) return;
      FS.files.set(rel, f);
    });
    FS.name = (list[0].webkitRelativePath || '').split('/')[0] || 'folder';
    loadAll();
  }

  async function loadAll() {
    try {
      var marker = await FS.read('.career-ops-data');
      var looksLikeGui = !(await FS.file('cv.md')) && !(await FS.file(TRACKER)) && (await FS.file('index.html')) && (await FS.file('core.js'));
      var aliasText = await FS.read('tracker-aliases.json');
      if (aliasText) { try { S.aliases = JSON.parse(aliasText); } catch (e) { S.aliases = C.DEFAULT_ALIASES; } }
      S.states = C.parseStates(await FS.read('templates/states.yml'));
      await reloadTracker();
      await reloadPipeline();
      $('#welcome').hidden = true;
      $('#app').hidden = false;
      $('#folder-name').textContent = FS.name;
      $('#mode-badge').textContent = FS.canWrite ? 'read / write' : 'read-only';
      $('#mode-badge').className = 'badge ' + (FS.canWrite ? 'rw' : 'ro');
      var warn = [];
      if (looksLikeGui) warn.push('This looks like the gui/ folder. Pick the career-ops project folder (its parent) instead.');
      if (marker && marker.trim()) warn.push('This checkout keeps its data elsewhere (.career-ops-data → ' + marker.trim() + '). Pick that folder to see your tracker and profile.');
      if (!S.states.length) warn.push('templates/states.yml is missing or unreadable, so status changes are disabled. Pick the project folder that contains templates/.');
      if (!FS.canWrite) warn.push('Read-only mode: this browser cannot write to folders. Use Chrome or Edge to edit, or copy the CLI command shown on each change.');
      $('#banner').hidden = !warn.length;
      $('#banner').innerHTML = warn.map(function (w) { return '<div>' + esc(w) + '</div>'; }).join('');
      render();
    } catch (e) {
      toast('Could not read the folder: ' + e.message, 'error');
    }
  }

  async function reloadTracker() {
    S.trackerText = await FS.read(TRACKER);
    S.tracker = S.trackerText == null ? { rows: [], colmap: null } : C.parseTracker(S.trackerText, S.aliases);
  }

  async function reloadPipeline() {
    S.pipelineText = await FS.read(PIPELINE);
    S.pipeline = C.parsePipeline(S.pipelineText || '');
  }

  // ── render ────────────────────────────────────────────────────────────────
  function render() {
    document.querySelectorAll('[data-view]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-view') === S.view); });
    $('#count-jobs').textContent = S.tracker.rows.length;
    $('#count-suggested').textContent = S.pipeline.pending.length;
    var main = $('#main');
    if (S.view === 'jobs') renderJobs(main);
    else if (S.view === 'suggested') renderSuggested(main);
    else if (S.view === 'profile') renderProfile(main);
    else if (S.view === 'files') renderFiles(main);
  }

  function statusPill(status) {
    var label = C.resolveState(status, S.states) || status || '—';
    return '<span class="pill s-' + esc(label.toLowerCase().replace(/[^a-z]/g, '')) + '">' + esc(label) + '</span>';
  }

  function scoreBadge(row) {
    if (row.scoreValue == null) return '<span class="muted">' + esc(row.score || '—') + '</span>';
    var cls = row.scoreValue >= 4 ? 'hi' : row.scoreValue >= 3.5 ? 'mid' : 'lo';
    return '<span class="score ' + cls + '">' + row.scoreValue.toFixed(1) + '</span>';
  }

  // Jobs ------------------------------------------------------------------
  function filteredRows() {
    var f = S.filters;
    var q = f.q.trim().toLowerCase();
    var min = parseFloat(f.minScore);
    var rows = S.tracker.rows.filter(function (r) {
      var label = C.resolveState(r.status, S.states) || r.status;
      if (f.status && label !== f.status) return false;
      if (!f.status && f.hideClosed && CLOSED.indexOf(label) !== -1) return false;
      if (!isNaN(min) && (r.scoreValue == null || r.scoreValue < min)) return false;
      if (q && (r.company + ' ' + r.role + ' ' + r.notes).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    var key = f.sort;
    rows.sort(function (a, b) {
      var va = key === 'score' ? (a.scoreValue == null ? -1 : a.scoreValue) : key === 'num' ? a.num : String(a[key] || '').toLowerCase();
      var vb = key === 'score' ? (b.scoreValue == null ? -1 : b.scoreValue) : key === 'num' ? b.num : String(b[key] || '').toLowerCase();
      return (va < vb ? -1 : va > vb ? 1 : 0) * f.dir;
    });
    return rows;
  }

  function renderJobs(main) {
    if (S.trackerText == null) {
      main.innerHTML = '<div class="empty"><h2>No tracker yet</h2><p><code>data/applications.md</code> does not exist in this folder. Evaluate a posting with career-ops first, or pick the right folder.</p></div>';
      return;
    }
    var f = S.filters;
    var counts = {};
    S.tracker.rows.forEach(function (r) { var l = C.resolveState(r.status, S.states) || r.status; counts[l] = (counts[l] || 0) + 1; });
    var rows = filteredRows();
    var head = function (key, label) {
      var arrow = f.sort === key ? (f.dir > 0 ? ' ▲' : ' ▼') : '';
      return '<th><button class="th" data-sort="' + key + '">' + label + arrow + '</button></th>';
    };
    main.innerHTML =
      '<div class="toolbar">' +
        '<input id="f-q" type="search" placeholder="Search company, role, notes" value="' + esc(f.q) + '">' +
        '<select id="f-status"><option value="">All statuses</option>' + S.states.map(function (s) {
          return '<option' + (f.status === s.label ? ' selected' : '') + ' value="' + esc(s.label) + '">' + esc(s.label) + (counts[s.label] ? ' (' + counts[s.label] + ')' : '') + '</option>';
        }).join('') + '</select>' +
        '<label class="inline">Min score <input id="f-min" type="number" min="0" max="5" step="0.1" value="' + esc(f.minScore) + '"></label>' +
        '<label class="inline"><input id="f-hide" type="checkbox"' + (f.hideClosed ? ' checked' : '') + '> Hide rejected / discarded / skipped</label>' +
        '<span class="muted grow">' + rows.length + ' of ' + S.tracker.rows.length + '</span>' +
      '</div>' +
      '<div class="table-wrap"><table class="jobs"><thead><tr>' +
        head('num', '#') + head('date', 'Date') + head('company', 'Company') + head('role', 'Role') + head('score', 'Score') + head('status', 'Status') +
        '<th>PDF</th><th>Links</th></tr></thead><tbody>' +
        (rows.length ? rows.map(function (r) {
          return '<tr data-num="' + r.num + '" data-line="' + r.lineIdx + '" tabindex="0">' +
            '<td class="muted">' + r.num + '</td><td class="nowrap">' + esc(r.date) + '</td>' +
            '<td><strong>' + esc(r.company) + '</strong></td><td>' + esc(r.role) + '</td>' +
            '<td>' + scoreBadge(r) + '</td><td>' + statusPill(r.status) + '</td><td>' + esc(r.pdf) + '</td>' +
            '<td class="nowrap">' + (r.url ? '<a href="' + esc(r.url) + '" target="_blank" rel="noopener noreferrer" class="stop">posting ↗</a>' : '') + '</td></tr>';
        }).join('') : '<tr><td colspan="8" class="empty-row">No jobs match these filters.</td></tr>') +
      '</tbody></table></div>';

    $('#f-q').addEventListener('input', function (e) { f.q = e.target.value; saveFilters(); rerenderJobsKeepFocus('#f-q'); });
    $('#f-status').addEventListener('change', function (e) { f.status = e.target.value; saveFilters(); render(); });
    $('#f-min').addEventListener('input', function (e) { f.minScore = e.target.value; saveFilters(); rerenderJobsKeepFocus('#f-min'); });
    $('#f-hide').addEventListener('change', function (e) { f.hideClosed = e.target.checked; saveFilters(); render(); });
    main.querySelectorAll('[data-sort]').forEach(function (b) {
      b.addEventListener('click', function () {
        var k = b.getAttribute('data-sort');
        if (f.sort === k) f.dir = -f.dir; else { f.sort = k; f.dir = k === 'company' || k === 'role' ? 1 : -1; }
        saveFilters(); render();
      });
    });
    main.querySelectorAll('tr[data-num]').forEach(function (tr) {
      var open = function (e) {
        if (e.target.closest('.stop')) return;
        var row = S.tracker.rows.find(function (r) { return r.lineIdx === +tr.getAttribute('data-line'); });
        if (row) openJob(row);
      };
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', function (e) { if (e.key === 'Enter') open(e); });
    });
  }

  function rerenderJobsKeepFocus(sel) {
    var el = $(sel);
    var pos = el && el.selectionStart;
    render();
    var again = $(sel);
    if (again) { again.focus(); try { if (pos != null) again.setSelectionRange(pos, pos); } catch (e) { /* number input */ } }
  }

  async function openJob(row, hintHtml) {
    S.selected = row;
    var drawer = $('#drawer');
    drawer.hidden = false;
    var canChange = FS.canWrite && S.states.length;
    var current = C.resolveState(row.status, S.states);
    $('#drawer-body').innerHTML =
      '<div class="drawer-head"><div><div class="muted">#' + row.num + ' · ' + esc(row.date) + '</div>' +
      '<h2>' + esc(row.company) + '</h2><div class="role">' + esc(row.role) + '</div></div>' +
      '<button class="icon" id="drawer-close" aria-label="Close">✕</button></div>' +
      '<div class="meta">' + scoreBadge(row) + ' ' + statusPill(row.status) +
        (row.url ? ' <a href="' + esc(row.url) + '" target="_blank" rel="noopener noreferrer">Posting ↗</a>' : '') +
        (row.reportPath ? ' <a href="#" data-path="' + esc(row.reportPath) + '">Report file</a>' : '') +
      '</div>' +
      '<form id="status-form" class="card">' +
        '<h3>Update status</h3>' +
        '<div class="row"><select id="st-select"' + (canChange ? '' : ' disabled') + '>' + S.states.map(function (s) {
          return '<option value="' + esc(s.label) + '"' + (s.label === current ? ' selected' : '') + ' title="' + esc(s.description) + '">' + esc(s.label) + '</option>';
        }).join('') + '</select>' +
        '<input id="st-note" type="text" placeholder="Optional note, e.g. applied via referral"' + (canChange ? '' : ' disabled') + '>' +
        '<button type="submit" class="primary"' + (canChange ? '' : ' disabled') + '>Save</button></div>' +
        '<div class="hint" id="st-hint">' + (canChange ? 'Writes only this row\'s Status/Notes in data/applications.md and logs the change in data/status-log.tsv.' :
          'Editing is unavailable here. Run in a terminal: <code class="copy">' + esc(C.cliCommand(row.num, current || 'Applied')) + '</code>') + '</div>' +
      '</form>' +
      (row.notes ? '<div class="card"><h3>Notes</h3><ul class="notes">' + row.notes.split('; ').map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul></div>' : '') +
      '<div class="card"><h3>Files for this job</h3><div id="job-files" class="muted">Looking…</div></div>' +
      '<div class="card report"><h3>Evaluation report</h3><div id="job-report" class="md muted">' + (row.reportPath ? 'Loading…' : 'No report linked.') + '</div></div>';

    if (hintHtml) $('#st-hint').innerHTML = hintHtml;
    $('#drawer-close').addEventListener('click', closeDrawer);
    $('#status-form').addEventListener('submit', function (e) { e.preventDefault(); saveStatus(row); });
    bindPathLinks(drawer);
    bindCopy(drawer);

    if (row.reportPath) {
      var md = await FS.read(row.reportPath);
      var el = $('#job-report');
      if (S.selected !== row || !el) return;
      if (md == null) { el.textContent = 'Report file not found: ' + row.reportPath; }
      else { el.classList.remove('muted'); el.innerHTML = C.renderMarkdown(md, { basePath: row.reportPath }); bindPathLinks(el); }
    }
    listJobFiles(row);
  }

  async function listJobFiles(row) {
    var num = String(row.num).padStart(3, '0');
    var reportNum = (row.reportLabel || '').match(/\d+/);
    var keys = [num];
    if (reportNum) keys.push(reportNum[0].padStart(3, '0'));
    var slug = row.company.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    var hits = [];
    for (var dir of ['output', 'jds', 'interview-prep']) {
      var entries = await FS.list(dir);
      entries.forEach(function (e) {
        if (e.kind !== 'file') return;
        var n = e.name.toLowerCase();
        var byNum = keys.some(function (k) { return new RegExp('(^|[^0-9])' + k + '([^0-9]|$)').test(n); });
        if (byNum || (slug && n.indexOf(slug) !== -1)) hits.push(dir + '/' + e.name);
      });
    }
    var el = $('#job-files');
    if (!el || S.selected !== row) return;
    el.classList.toggle('muted', !hits.length);
    el.innerHTML = hits.length ? '<ul class="files-list">' + hits.map(function (p) { return '<li><a href="#" data-path="' + esc(p) + '">' + esc(p) + '</a></li>'; }).join('') + '</ul>'
      : 'No CV, JD or prep files matched this job.';
    bindPathLinks(el);
  }

  function closeDrawer() { $('#drawer').hidden = true; S.selected = null; }

  async function saveStatus(row) {
    var status = $('#st-select').value;
    var note = $('#st-note').value;
    var hint = $('#st-hint');
    if (S.savingStatus) return;
    S.savingStatus = true;
    var btn = $('#status-form button[type=submit]');
    if (btn) btn.disabled = true;
    try {
      var before = await FS.read(TRACKER);
      var result = C.applyStatusChange(before, { num: row.num, expectedLine: row.raw, status: status, note: note, states: S.states, aliases: S.aliases });
      if (!result.changed) { toast('Nothing to change: #' + row.num + ' is already ' + result.to + '.'); return; }
      await guardedWrite(TRACKER, result.text, before);
      if (result.statusChanged) {
        try {
          await FS.append(LEDGER, C.ledgerLine({ num: row.num, date: C.localToday(), from: result.from, to: result.to }));
        } catch (ledgerErr) {
          // Same contract as set-status: a change the ledger does not know cannot be undone, so roll back.
          try {
            await guardedWrite(TRACKER, before, result.text);
          } catch (rollbackErr) {
            throw new Error('Could not write data/status-log.tsv (' + ledgerErr.message + ') and could not put #' + row.num + ' back (' + rollbackErr.message + '). The tracker shows ' + result.to + ' with no ledger entry: fix it with the CLI.');
          }
          throw new Error('Could not write data/status-log.tsv, so #' + row.num + ' stays ' + result.from + ' (' + ledgerErr.message + ')');
        }
      }
      await reloadTracker();
      toast('#' + row.num + ' ' + row.company + ': ' + (result.statusChanged ? result.from + ' → ' + result.to : 'note added'));
      var fresh = S.tracker.rows.find(function (r) { return r.num === row.num; });
      render();
      if (fresh) await openJob(fresh, result.statusChanged && result.to === 'Applied'
        ? 'Saved. The CLI also schedules a follow-up reminder on Applied; to get it, run: <code class="copy">' + esc('node set-status.mjs --row ' + row.num + ' Applied --repair-followup') + '</code>'
        : '');
    } catch (e) {
      toast(e.message, 'error');
      if (e.command && hint) hint.innerHTML = esc(e.message) + '<br>Run in a terminal: <code class="copy">' + esc(e.command) + '</code>';
      bindCopy(hint);
      if (e.code === 'conflict' || e.code === 'row-changed') { await reloadTracker(); render(); }
    } finally {
      S.savingStatus = false;
      var b = $('#status-form button[type=submit]');
      if (b && FS.canWrite) b.disabled = false;
    }
  }

  // Suggested (pipeline) ---------------------------------------------------
  function renderSuggested(main) {
    var p = S.pipeline;
    main.innerHTML =
      '<div class="toolbar"><form id="add-url" class="row grow"><input id="add-url-input" type="url" placeholder="Paste a job URL to queue it for evaluation" required' + (FS.canWrite ? '' : ' disabled') + '>' +
      '<button class="primary"' + (FS.canWrite ? '' : ' disabled') + '>Add to pipeline</button></form></div>' +
      '<p class="hint">Suggested jobs are the <strong>Pending</strong> items in <code>data/pipeline.md</code>, written by scans. Evaluate them with <code class="copy">/career-ops pipeline</code> in your AI CLI; evaluated jobs appear under <em>Jobs</em>.</p>' +
      (p.pending.length ? '<div class="cards">' + p.pending.map(pipelineCard).join('') + '</div>' : '<div class="empty"><p>No pending suggestions. Run <code>/career-ops scan</code> to find new postings.</p></div>') +
      '<details class="processed"><summary>Processed (' + p.processed.length + ')</summary><ul class="plain">' + p.processed.map(function (it) {
        return '<li><span class="muted">' + esc(it.reportNum || '') + '</span> ' + (it.url ? '<a href="' + esc(it.url) + '" target="_blank" rel="noopener noreferrer">' + esc(it.company || it.url) + '</a>' : '') +
          ' ' + esc([it.role].concat(it.extra).filter(Boolean).join(' · ')) + '</li>';
      }).join('') + '</ul></details>';
    $('#add-url').addEventListener('submit', async function (e) {
      e.preventDefault();
      var url = $('#add-url-input').value;
      try {
        var before = await FS.read(PIPELINE);
        var next = C.addPipelineUrl(before || '# Pipeline — Pending URLs\n', url);
        if (next == null) { toast('That URL is already in the pipeline.'); return; }
        await guardedWrite(PIPELINE, next, before);
        await reloadPipeline();
        toast('Queued. Run /career-ops pipeline to evaluate it.');
        render();
      } catch (err) { toast(err.message, 'error'); if (err.code === 'conflict') { await reloadPipeline(); render(); } }
    });
    bindCopy(main);
  }

  function pipelineCard(it) {
    var host = '';
    try { host = new URL(it.url).hostname.replace(/^www\./, ''); } catch (e) { host = ''; }
    var warn = it.mark === '!' || /unreadable|unavailable/i.test(it.note);
    return '<div class="job-card' + (warn ? ' warn' : '') + '">' +
      '<div class="jc-top"><strong>' + esc(it.company || host || 'Unknown company') + '</strong>' + (it.posted ? '<span class="muted">posted ' + esc(it.posted) + '</span>' : '') + '</div>' +
      '<div class="jc-role">' + esc(it.role || it.url) + '</div>' +
      (it.location ? '<div class="muted">📍 ' + esc(it.location) + '</div>' : '') +
      (it.note ? '<div class="jc-note">' + esc(it.note) + '</div>' : '') +
      '<div class="jc-actions">' + (it.url && /^https?:/.test(it.url) ? '<a href="' + esc(it.url) + '" target="_blank" rel="noopener noreferrer">Open posting ↗</a>' : esc(it.url)) +
      (host ? '<span class="muted">' + esc(host) + '</span>' : '') + '</div></div>';
  }

  // Profile ----------------------------------------------------------------
  async function renderProfile(main) {
    var draftEl = $('#pf-text');
    if (draftEl && S.editor.path) S.editor.draft = draftEl.value;
    main.innerHTML = '<div class="split"><nav id="pf-list" class="side"></nav><section id="pf-edit" class="editor"></section></div>';
    var list = $('#pf-list');
    var exists = await Promise.all(C.EDITABLE_FILES.map(function (f) { return FS.file(f.path).then(function (x) { return !!x; }); }));
    list.innerHTML = C.EDITABLE_FILES.map(function (f, i) {
      return '<button class="side-item' + (S.editor.path === f.path ? ' active' : '') + '" data-file="' + esc(f.path) + '">' + esc(f.label) +
        (exists[i] ? '' : ' <span class="muted">(missing)</span>') + '<small>' + esc(f.note) + '</small></button>';
    }).join('');
    list.querySelectorAll('[data-file]').forEach(function (b) {
      b.addEventListener('click', function () { openEditor(b.getAttribute('data-file')); });
    });
    if (S.editor.path) openEditor(S.editor.path, true);
    else $('#pf-edit').innerHTML = '<div class="empty"><p>Pick a file to edit. Each save is checked against the file on disk and the previous version is kept in <code>data/gui-backups/</code>.</p></div>';
  }

  function isDirty() {
    var ta = $('#pf-text');
    return !!(ta && S.editor.path && ta.value !== (S.editor.loaded == null ? '' : S.editor.loaded));
  }

  var editorSeq = 0;

  async function openEditor(path, keepText) {
    if (!keepText && isDirty() && S.editor.path !== path && !window.confirm('Discard unsaved changes to ' + S.editor.path + '?')) return;
    var meta = C.EDITABLE_FILES.find(function (f) { return f.path === path; });
    var seq = ++editorSeq;
    var text = await FS.read(path);
    if (seq !== editorSeq) return; // a later click opened another file meanwhile
    var draft = keepText && S.editor.path === path ? ($('#pf-text') ? $('#pf-text').value : S.editor.draft) : null;
    S.editor = { path: path, loaded: text, kind: meta.kind, draft: null };
    document.querySelectorAll('#pf-list [data-file]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-file') === path); });
    var pane = $('#pf-edit');
    pane.innerHTML =
      '<div class="ed-head"><div><h2>' + esc(meta.label) + '</h2><div class="muted">' + esc(path) + ' · ' + esc(meta.note) + '</div></div>' +
      '<div class="row">' + (meta.kind === 'markdown' ? '<button id="pf-preview" type="button">Preview</button>' : '') +
      '<button id="pf-revert" type="button">Revert</button><button id="pf-save" class="primary" type="button"' + (FS.canWrite ? '' : ' disabled') + '>Save</button></div></div>' +
      (text == null ? '<div class="hint">This file does not exist yet. Saving creates it.</div>' : '') +
      '<div id="pf-status" class="hint"></div>' +
      '<textarea id="pf-text" spellcheck="false"></textarea><div id="pf-md" class="md card" hidden></div>';
    var ta = $('#pf-text');
    ta.value = draft != null ? draft : (text || '');
    ta.addEventListener('input', validateEditor);
    ta.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); saveEditor(); }
      if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); var s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); validateEditor(); }
    });
    $('#pf-save').addEventListener('click', saveEditor);
    $('#pf-revert').addEventListener('click', function () { if (!isDirty() || window.confirm('Throw away your edits?')) openEditor(path); });
    var pv = $('#pf-preview');
    if (pv) pv.addEventListener('click', function () {
      var md = $('#pf-md');
      md.hidden = !md.hidden;
      ta.hidden = !md.hidden;
      pv.textContent = md.hidden ? 'Preview' : 'Edit';
      if (!md.hidden) { md.innerHTML = C.renderMarkdown(ta.value, { basePath: path }); bindPathLinks(md); }
    });
    validateEditor();
  }

  function validateText(kind, text) {
    if (kind === 'json') { try { JSON.parse(text); return null; } catch (e) { return 'Invalid JSON: ' + e.message; } }
    if (kind === 'yaml') {
      if (/^\t| \t/m.test(text)) return 'YAML does not allow tab indentation.';
      if (window.jsyaml) { try { window.jsyaml.load(text); return null; } catch (e) { return 'Invalid YAML: ' + e.message.split('\n')[0]; } }
    }
    return null;
  }

  function validateEditor() {
    var ta = $('#pf-text');
    if (!ta) return;
    var problem = validateText(S.editor.kind, ta.value);
    var st = $('#pf-status');
    st.className = 'hint' + (problem ? ' bad' : '');
    st.textContent = problem || (isDirty() ? 'Unsaved changes. Ctrl/⌘+S saves.' : (S.editor.kind === 'yaml' && !window.jsyaml ? 'Saved. (YAML is only lightly checked: run npm install for full validation.)' : 'Saved.'));
  }

  async function saveEditor() {
    var ta = $('#pf-text');
    var path = S.editor.path;
    if (!ta || !path) return;
    var problem = validateText(S.editor.kind, ta.value);
    if (problem) { toast(problem + ' Not saved.', 'error'); return; }
    if (!isDirty()) { toast('No changes to save.'); return; }
    try {
      var hadFile = S.editor.loaded != null;
      await guardedWrite(path, ta.value, S.editor.loaded, { backup: true });
      S.editor.loaded = ta.value;
      validateEditor();
      toast((hadFile ? 'Saved ' : 'Created ') + path + (hadFile ? ' (previous version in data/gui-backups/)' : ''));
    } catch (e) {
      toast(e.message, 'error');
      if (e.code === 'conflict') $('#pf-status').innerHTML = '<span class="bad">' + esc(e.message) + '</span> Your edits are still in the box: copy them, press Revert to load the disk version, then re-apply.';
    }
  }

  // Files ------------------------------------------------------------------
  var ROOT_DIRS = ['reports', 'output', 'jds', 'interview-prep', 'data', 'documents', 'batch/tracker-additions'];

  async function renderFiles(main) {
    var path = S.filesPath;
    main.innerHTML = '<div class="split"><nav id="fl-list" class="side"></nav><section id="fl-view" class="viewer"><div class="empty"><p>Pick a file to preview it.</p></div></section></div>';
    var list = $('#fl-list');
    var crumbs = '<div class="crumbs"><button data-dir="">project</button>' + (path ? path.split('/').map(function (p, i, a) {
      return ' / <button data-dir="' + esc(a.slice(0, i + 1).join('/')) + '">' + esc(p) + '</button>';
    }).join('') : '') + '</div>';
    var entries;
    if (!path) {
      entries = [];
      for (var d of ROOT_DIRS) { var items = await FS.list(d); if (items.length) entries.push({ name: d, kind: 'directory', count: items.length }); }
    } else {
      entries = await FS.list(path);
    }
    list.innerHTML = crumbs + (entries.length ? entries.map(function (e) {
      var full = path ? path + '/' + e.name : e.name;
      var size = e.file ? ' <small>' + fmtSize(e.file.size) + ' · ' + new Date(e.file.lastModified).toLocaleDateString() + '</small>' : '';
      return e.kind === 'directory'
        ? '<button class="side-item dir" data-dir="' + esc(full) + '">📁 ' + esc(e.name) + (e.count ? ' <span class="muted">' + e.count + '</span>' : '') + '</button>'
        : '<button class="side-item" data-path="' + esc(full) + '">' + fileIcon(e.name) + ' ' + esc(e.name) + size + '</button>';
    }).join('') : '<p class="muted pad">Empty.</p>');
    list.querySelectorAll('[data-dir]').forEach(function (b) { b.addEventListener('click', function () { S.filesPath = b.getAttribute('data-dir'); renderFiles(main); }); });
    bindPathLinks(list);
  }

  function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  function fileIcon(name) { var x = ext(name); return x === 'pdf' ? '📕' : x === 'md' ? '📝' : x === 'html' ? '🌐' : /png|jpe?g|gif|webp|svg/.test(x) ? '🖼' : '📄'; }
  function ext(name) { var m = String(name).toLowerCase().match(/\.([a-z0-9]+)$/); return m ? m[1] : ''; }

  var MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', html: 'text/html', txt: 'text/plain' };

  /** Open any project file: md/text inline, PDF in a new tab, HTML in a script-less sandbox. */
  async function openPath(path) {
    var file = await FS.file(path);
    if (!file) { toast('File not found: ' + path, 'error'); return; }
    var x = ext(path);
    if (x === 'pdf') {
      var url = URL.createObjectURL(new Blob([await file.arrayBuffer()], { type: 'application/pdf' }));
      window.open(url, '_blank', 'noopener');
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      return;
    }
    if (S.view !== 'files') {
      S.view = 'files';
      S.filesPath = path.split('/').slice(0, -1).join('/');
      closeDrawer();
      render();
      await new Promise(function (r) { setTimeout(r, 0); });
    }
    var pane = $('#fl-view');
    if (!pane) return;
    var head = '<div class="ed-head"><div><h2>' + esc(path.split('/').pop()) + '</h2><div class="muted">' + esc(path) + ' · ' + fmtSize(file.size) + '</div></div>' +
      '<div class="row"><button id="fl-dl" type="button">Download</button></div></div>';
    if (/^(png|jpe?g|gif|webp)$/.test(x)) {
      var iurl = URL.createObjectURL(file);
      pane.innerHTML = head + '<img class="preview-img" alt="" src="' + iurl + '">';
    } else if (x === 'html') {
      pane.innerHTML = head + '<p class="hint">Shown in a sandbox with scripts disabled.</p><iframe class="preview-frame" sandbox="" referrerpolicy="no-referrer"></iframe>';
      $('.preview-frame', pane).srcdoc = await file.text();
    } else if (file.size > 3 * 1048576) {
      pane.innerHTML = head + '<p class="hint">Too large to preview. Use Download.</p>';
    } else if (x === 'md') {
      pane.innerHTML = head + '<div class="md card">' + C.renderMarkdown(await file.text(), { basePath: path }) + '</div>';
    } else if (/^(txt|tsv|csv|yml|yaml|json|tex|log|mjs|js|sh)$/.test(x) || !x) {
      pane.innerHTML = head + '<pre class="card raw">' + esc(await file.text()) + '</pre>';
    } else {
      pane.innerHTML = head + '<p class="hint">No preview for .' + esc(x) + ' files.</p>';
    }
    bindPathLinks(pane);
    $('#fl-dl').addEventListener('click', function () {
      var u = URL.createObjectURL(file);
      var a = document.createElement('a');
      a.href = u; a.download = path.split('/').pop(); a.click();
      setTimeout(function () { URL.revokeObjectURL(u); }, 10000);
    });
  }

  // ── shared bindings ───────────────────────────────────────────────────────
  function bindPathLinks(el) {
    el.querySelectorAll('[data-path]').forEach(function (a) {
      if (a.__bound) return;
      a.__bound = true;
      a.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); openPath(a.getAttribute('data-path')); });
    });
  }

  function bindCopy(el) {
    if (!el) return;
    el.querySelectorAll('code.copy').forEach(function (c) {
      if (c.__bound) return;
      c.__bound = true;
      c.title = 'Click to copy';
      c.addEventListener('click', function () {
        if (navigator.clipboard) navigator.clipboard.writeText(c.textContent).then(function () { toast('Copied'); }, function () { /* clipboard denied */ });
      });
    });
  }

  // ── boot ──────────────────────────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', async function () {
    $('#pick').addEventListener('click', pickFolder);
    $('#reconnect').addEventListener('click', reconnect);
    $('#upload-input').addEventListener('change', onUpload);
    var leaveOk = function () { return !isDirty() || window.confirm('Discard unsaved changes to ' + S.editor.path + '?'); };
    $('#reload').addEventListener('click', async function () { if (!leaveOk()) return; S.editor.draft = null; if ($('#pf-text')) $('#pf-text').remove(); await loadAll(); if (S.selected) { var r = S.tracker.rows.find(function (x) { return x.num === S.selected.num; }); if (r) openJob(r); else closeDrawer(); } toast('Reloaded from disk'); });
    $('#switch').addEventListener('click', function () { if (!leaveOk()) return; S.editor = { path: null, loaded: null }; pickFolder(); });
    document.querySelectorAll('[data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (S.view === 'profile' && isDirty() && !window.confirm('Leave with unsaved changes to ' + S.editor.path + '?')) return;
        S.view = b.getAttribute('data-view');
        closeDrawer();
        render();
      });
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('#drawer').hidden) closeDrawer(); });
    window.addEventListener('beforeunload', function (e) { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });
    // Re-read when the tab regains focus: agents write these files while the GUI is open.
    document.addEventListener('visibilitychange', async function () {
      if (document.visibilityState !== 'visible' || !FS.mode || isDirty()) return;
      var t = await FS.read(TRACKER); var p = await FS.read(PIPELINE);
      if (t !== S.trackerText || p !== S.pipelineText) {
        await reloadTracker(); await reloadPipeline();
        if (S.view === 'jobs' || S.view === 'suggested') render();
        toast('Files changed on disk: view refreshed.', 'info');
      }
    });

    if (!window.showDirectoryPicker) {
      $('#pick').textContent = 'Open project folder (read-only)';
      $('#fsa-note').hidden = false;
    }
    var saved = window.showDirectoryPicker ? await IDB.get('dir') : null;
    if (saved) {
      $('#reconnect').hidden = false;
      $('#reconnect').textContent = 'Reopen “' + saved.name + '”';
      try { if ((await saved.queryPermission({ mode: 'readwrite' })) === 'granted') await connectFsa(saved); } catch (e) { /* needs a click */ }
    }
  });
})();

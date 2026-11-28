/*
 * gui/core.js — pure logic for the backend-free career-ops GUI.
 *
 * A classic script (not an ES module) on purpose: Chrome refuses
 * `<script type="module">` from file:// URLs, and gui/index.html must open by
 * double-click with no server. Node tests load it with `vm` (tests/gui-core.test.mjs).
 *
 * The tracker write mirrors set-status.mjs for the cases it accepts: only the
 * Status and Notes cells of one row change, every other byte round-trips, the
 * note is appended "; "-delimited and idempotently, and the transition goes
 * to data/status-log.tsv with source "web". Anything set-status handles with
 * extra rules (a dated or unrecognized current status, duplicate row numbers,
 * legacy TSV rows) is refused here with the CLI command to run instead, so
 * the two writers can never disagree silently. tests/gui-core.test.mjs holds
 * the parity check against the real script.
 */
(function (root) {
  'use strict';

  var CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;
  var REQUIRED_HEADER_FIELDS = ['num', 'company', 'role', 'score', 'status'];
  var DEFAULT_ALIASES = {
    '#': 'num', num: 'num', date: 'date', company: 'company', role: 'role', score: 'score',
    status: 'status', pdf: 'pdf', report: 'report', notes: 'notes', url: 'url', location: 'location', via: 'via',
  };

  function GuiError(code, message, extra) {
    var err = new Error(message);
    err.code = code;
    if (extra) for (var k in extra) err[k] = extra[k];
    return err;
  }

  // ── states.yml ────────────────────────────────────────────────────────────
  // A deliberately small reader for templates/states.yml's fixed shape
  // (`- id:` / `label:` / `aliases: [..]`). A shape it cannot read returns [],
  // and the UI then refuses status writes rather than guessing.
  function parseStates(text) {
    var states = [];
    var cur = null;
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var m = line.match(/^\s*-\s+id:\s*(.+?)\s*$/);
      if (m) { cur = { id: unquote(m[1]), label: '', aliases: [], description: '' }; states.push(cur); return; }
      if (!cur) return;
      if ((m = line.match(/^\s+label:\s*(.+?)\s*$/))) cur.label = unquote(m[1]);
      else if ((m = line.match(/^\s+description:\s*(.+?)\s*$/))) cur.description = unquote(m[1]);
      else if ((m = line.match(/^\s+aliases:\s*\[(.*)\]\s*$/))) {
        cur.aliases = m[1].split(',').map(function (s) { return unquote(s.trim()); }).filter(Boolean);
      }
    });
    return states.filter(function (s) { return s.id && s.label; });
  }

  function unquote(s) {
    s = String(s).trim();
    if ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")) return s.slice(1, -1);
    return s;
  }

  /** Canonical label for a status cell, or null. Exact match only: no bold, no dates. */
  function resolveState(input, states) {
    var key = String(input == null ? '' : input).trim().toLowerCase();
    if (!key) return null;
    for (var i = 0; i < states.length; i++) {
      var s = states[i];
      if (s.label.toLowerCase() === key || s.id.toLowerCase() === key) return s.label;
      for (var j = 0; j < s.aliases.length; j++) if (s.aliases[j].toLowerCase() === key) return s.label;
    }
    return null;
  }

  // ── applications.md ───────────────────────────────────────────────────────
  function detectColumns(lines, aliases) {
    aliases = aliases || DEFAULT_ALIASES;
    for (var i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('|')) continue;
      var cells = lines[i].split('|').map(function (s) { return s.trim().toLowerCase(); });
      var map = {};
      cells.forEach(function (c, idx) { if (aliases[c] != null) map[aliases[c]] = idx; });
      if (REQUIRED_HEADER_FIELDS.every(function (k) { return map[k] != null; })) return map;
    }
    return null;
  }

  /** `[label](href)` → {label, href}; a bare http(s) URL → itself. */
  function cellLink(value) {
    var v = String(value || '').trim();
    var m = v.match(/^\[([^\]]*)\]\(([^)\s]+)\)/);
    if (m) return { label: m[1], href: m[2] };
    if (/^https?:\/\//i.test(v)) return { label: v, href: v };
    return { label: v, href: '' };
  }

  /** Resolve a link written in a file at `fromPath` to a project-relative path. */
  function resolveRelative(fromPath, href) {
    if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href[0] === '#') return null;
    var clean = href.split('#')[0].split('?')[0];
    try { clean = decodeURIComponent(clean); } catch (e) { /* keep raw */ }
    var base = clean[0] === '/' ? [] : String(fromPath || '').split('/').slice(0, -1);
    var parts = base.concat(clean.split('/'));
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') { if (!out.length) return null; out.pop(); continue; }
      out.push(p);
    }
    return out.join('/') || null;
  }

  function parseTracker(text, aliases) {
    var lines = String(text || '').split('\n');
    var colmap = detectColumns(lines, aliases);
    var rows = [];
    if (!colmap) return { lines: lines, colmap: null, rows: rows };
    var width = Math.max.apply(null, Object.keys(colmap).map(function (k) { return colmap[k]; }));
    lines.forEach(function (line, lineIdx) {
      if (!line.startsWith('|')) return;
      var parts = line.split('|').map(function (s) { return s.trim(); });
      if (parts.length < width + (line.trimEnd().endsWith('|') ? 2 : 1)) return;
      var num = parseInt(parts[colmap.num], 10);
      if (isNaN(num)) return;
      var at = function (k) { return colmap[k] != null ? (parts[colmap[k]] || '') : ''; };
      var report = cellLink(at('report'));
      var url = cellLink(at('url'));
      var score = parseFloat(at('score'));
      rows.push({
        lineIdx: lineIdx, raw: line, num: num,
        date: at('date'), company: at('company'), role: at('role'),
        score: at('score'), scoreValue: isNaN(score) ? null : score,
        status: at('status'), pdf: at('pdf'), notes: at('notes'),
        reportLabel: report.label, reportPath: resolveRelative('data/applications.md', report.href),
        url: /^https?:\/\//i.test(url.href) ? url.href : '', urlLabel: url.label,
      });
    });
    return { lines: lines, colmap: colmap, rows: rows };
  }

  function cell(v) {
    return String(v == null ? '' : v)
      .replace(/[\r\n]+/g, ' ')
      .replace(CONTROL_CHARS, '')
      .replace(/\s*\|\s*/g, ' / ')
      .trim();
  }

  function hasNoteEntry(notes, entry) {
    var kept = String(notes == null ? '' : notes).trim();
    return kept === entry || kept.startsWith(entry + '; ') || kept.endsWith('; ' + entry) || kept.indexOf('; ' + entry + '; ') !== -1;
  }

  function replaceCellValue(parts, index, value) {
    var original = parts[index] == null ? '' : parts[index];
    var trimmed = original.trim();
    if (trimmed) {
      var start = original.indexOf(trimmed);
      parts[index] = original.slice(0, start) + value + original.slice(start + trimmed.length);
    } else if (original.length >= 2) {
      var half = Math.floor(original.length / 2);
      parts[index] = original.slice(0, half) + value + original.slice(half);
    } else {
      parts[index] = ' ' + value + ' ';
    }
  }

  /** Port of tracker-parse.mjs splitTrackerCells: cells in line.split('|') index space. */
  function splitTrackerCells(line) {
    if (!(line.indexOf('\t') !== -1 && line.split('|').length <= 3)) return line.split('|');
    var opening = line.indexOf('|');
    if (opening < 0) return line.split('|');
    var closing = line.trimEnd().endsWith('|') ? line.lastIndexOf('|') : -1;
    var body = line.slice(opening + 1, closing > opening ? closing : undefined);
    return [line.slice(0, opening)].concat(body.split('\t'), closing > opening ? [line.slice(closing + 1)] : []);
  }

  function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

  /** The set-status.mjs command equivalent to a GUI change, for the refusal paths. */
  function cliCommand(num, status, note) {
    return 'node set-status.mjs --row ' + num + ' ' + status + (note ? ' --note ' + shellQuote(note) : '');
  }

  /**
   * Rewrite one row's Status (and optionally append a note).
   * `expectedLine` is the row as the user saw it; a changed row is refused.
   * Returns {text, changed, statusChanged, noteChanged, from, to, num}.
   */
  function applyStatusChange(text, opts) {
    var states = opts.states || [];
    if (!states.length) throw GuiError('no-states', 'templates/states.yml could not be read, so no status can be validated.');
    var to = resolveState(opts.status, states);
    if (!to) throw GuiError('invalid-state', '"' + opts.status + '" is not a canonical state.');
    var parsed = parseTracker(text, opts.aliases);
    if (!parsed.colmap) throw GuiError('no-header', 'applications.md has no recognizable header row.');
    var matches = parsed.rows.filter(function (r) { return r.num === opts.num; });
    var note = opts.note ? cell(opts.note) : '';
    if (matches.length !== 1) {
      throw GuiError(matches.length ? 'ambiguous-row' : 'row-not-found',
        matches.length ? 'Tracker has ' + matches.length + ' rows numbered #' + opts.num + '. Use the CLI to pick one.' : 'Row #' + opts.num + ' is no longer in the tracker.',
        { command: cliCommand(opts.num, to, note) });
    }
    // set-status also reads indented and legacy tab rows (allowTabs/allowIndentation).
    // The GUI does not write them; if one shares this number, the CLI would see an
    // ambiguity the GUI cannot, so hand the change over to the CLI.
    var hidden = parsed.lines.some(function (line, idx) {
      if (idx === matches[0].lineIdx || !line.trimStart().startsWith('|')) return false;
      if (line.startsWith('|') && !(line.indexOf('\t') !== -1 && line.split('|').length <= 3)) return false;
      var cells = splitTrackerCells(line.trimStart());
      return parseInt((cells[parsed.colmap.num] || '').trim(), 10) === opts.num;
    });
    if (hidden) {
      throw GuiError('legacy-row', 'Row #' + opts.num + ' also appears as an indented or tab-separated row. The CLI resolves that safely.', { command: cliCommand(opts.num, to, note) });
    }
    var row = matches[0];
    if (opts.expectedLine != null && row.raw !== opts.expectedLine) {
      throw GuiError('row-changed', 'Row #' + opts.num + ' changed on disk since you opened it. Reload and review it again.');
    }
    var from = resolveState(row.status, states);
    if (!from) {
      // A dated, bold or unknown status needs set-status's move-to-notes rules.
      throw GuiError('noncanonical-current', 'Row #' + opts.num + ' has a non-canonical status "' + row.status + '". The CLI normalizes it safely.', { command: cliCommand(opts.num, to, note) });
    }
    if (parsed.colmap.notes == null && note) throw GuiError('no-notes-column', 'Tracker has no Notes column.');

    var parts = row.raw.split('|');
    var maxIdx = Math.max(parsed.colmap.status, parsed.colmap.notes == null ? 0 : parsed.colmap.notes);
    while (parts.length <= maxIdx) parts.push('');
    var statusChanged = parts[parsed.colmap.status].trim() !== to;
    if (statusChanged) replaceCellValue(parts, parsed.colmap.status, to);
    var noteChanged = false;
    if (note) {
      var existing = (parts[parsed.colmap.notes] || '').trim();
      if (!hasNoteEntry(existing, note)) {
        replaceCellValue(parts, parsed.colmap.notes, existing && existing !== '—' && existing !== '-' ? existing + '; ' + note : note);
        noteChanged = true;
      }
    }
    var lines = parsed.lines.slice();
    lines[row.lineIdx] = parts.join('|');
    return {
      text: lines.join('\n'), changed: statusChanged || noteChanged,
      statusChanged: statusChanged, noteChanged: noteChanged,
      from: from, to: to, num: row.num, newLine: lines[row.lineIdx],
    };
  }

  function localToday(now) {
    now = now || new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate());
  }

  /** One status-log.tsv row, the format lib/status-hooks.mjs appends. */
  function ledgerLine(entry) {
    return [entry.num, entry.date, entry.from || '-', entry.to || '-', 'web', entry.note || ''].join('\t') + '\n';
  }

  // ── pipeline.md ───────────────────────────────────────────────────────────
  function parsePipeline(text) {
    var section = '';
    var out = { pending: [], processed: [] };
    String(text || '').split('\n').forEach(function (line, lineIdx) {
      var h = line.match(/^##\s+(.+?)\s*$/);
      if (h) { section = h[1].toLowerCase(); return; }
      var m = line.match(/^\s*-\s+\[([ xX!])\]\s+(.*)$/);
      if (!m) return;
      var body = m[2].trim();
      var struck = /^~~/.test(body);
      body = body.replace(/^~~/, '').replace(/~~(?=\s|$)/, '');
      var fields = body.split(/\s+\|\s+/).map(function (s) { return s.trim(); });
      var item = { lineIdx: lineIdx, raw: line, mark: m[1], fields: fields, url: '', company: '', role: '', location: '', posted: '', note: '', extra: [] };
      var rest = fields.slice();
      if (/^#/.test(rest[0] || '')) item.reportNum = rest.shift();
      var first = (rest[0] || '').match(/^((?:https?:\/\/|local:)\S+)\s*(.*)$/);
      if (first) {
        rest.shift();
        item.url = first[1];
        // `- [!] {url} — JD unavailable; …`: the text after the URL is a note.
        if (first[2]) item.note = first[2].replace(/^[—–-]\s*/, '');
      }
      if (struck) item.struck = true;
      rest.forEach(function (f) {
        var kv = f.match(/^(posted|note):\s*(.*)$/i);
        if (kv) item[kv[1].toLowerCase()] = kv[2];
        else if (/^skipped\b/i.test(f) || /~~\s*[—–-]/.test(f)) item.note = (item.note ? item.note + '; ' : '') + f.replace(/^~~\s*[—–-]\s*/, '');
        else if (!item.company) item.company = f;
        else if (!item.role) item.role = f;
        else if (!item.location && !/\d\.\d\/5|PDF/.test(f)) item.location = f;
        else item.extra.push(f);
      });
      item.company = item.company.replace(/\\(.)/g, '$1');
      item.role = item.role.replace(/\\(.)/g, '$1');
      if (section.indexOf('pending') === 0 || (m[1] !== 'x' && m[1] !== 'X' && section.indexOf('processed') !== 0)) out.pending.push(item);
      else out.processed.push(item);
    });
    return out;
  }

  /** Append `- [ ] url` to the end of the Pending section; null when already listed. */
  function addPipelineUrl(text, url) {
    url = String(url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(url)) throw GuiError('bad-url', 'Enter one http(s) URL.');
    var src = String(text || '');
    var norm = function (u) { return u.replace(/\/+$/, ''); };
    var listed = src.split('\n').some(function (l) {
      if (!/^\s*-\s+\[.\]\s+/.test(l)) return false;
      var urls = l.match(/https?:\/\/[^\s|~)]+/g) || [];
      return urls.some(function (u) { return norm(u) === norm(url); });
    });
    if (listed) return null;
    var lines = src.split('\n');
    var start = lines.findIndex(function (l) { return /^##\s+pending/i.test(l); });
    var entry = '- [ ] ' + url;
    if (start === -1) return src.replace(/\s*$/, '') + '\n\n## Pending\n' + entry + '\n';
    var end = lines.findIndex(function (l, i) { return i > start && /^##\s/.test(l); });
    if (end === -1) end = lines.length;
    var insertAt = end;
    while (insertAt - 1 > start && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, entry);
    return lines.join('\n');
  }

  // ── reports ───────────────────────────────────────────────────────────────
  function parseReportHeader(md) {
    var fields = {};
    var title = '';
    String(md || '').split('\n').slice(0, 40).forEach(function (line) {
      var t = line.match(/^#\s+(.+)$/);
      if (t && !title) title = t[1].trim();
      var m = line.match(/^\*\*([^*]+):\*\*\s*(.*)$/);
      if (m && fields[m[1].trim()] == null) fields[m[1].trim()] = m[2].trim();
    });
    return { title: title, fields: fields };
  }

  // ── markdown → HTML (escape first; untrusted JD text lives in reports) ────
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function renderInline(text, ctx) {
    var codes = [];
    // \u0000/\u0001 mark placeholders below; input must never forge one.
    var s = String(text).replace(/[\u0000\u0001]/g, '').replace(/`([^`]+)`/g, function (_, c) { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
    var links = [];
    s = s.replace(/\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, function (_, label, href) {
      links.push({ label: label, href: href }); return '\u0001' + (links.length - 1) + '\u0001';
    });
    s = esc(s)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)\u0000\u0001]+)/g, function (_, pre, url) { return pre + linkHtml(url, url, ctx); });
    s = s.replace(/\u0001(\d+)\u0001/g, function (_, i) { var l = links[+i]; return linkHtml(renderInlinePlain(l.label), l.href, ctx, true); });
    return s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return '<code>' + esc(codes[+i]) + '</code>'; });
  }

  function renderInlinePlain(label) {
    return esc(label).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }

  function linkHtml(labelHtml, href, ctx, labelIsHtml) {
    var label = labelIsHtml ? labelHtml : labelHtml; // already escaped by caller
    href = String(href).replace(/&amp;/g, '&');
    if (/^https?:\/\//i.test(href)) return '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    if (/^mailto:/i.test(href)) return '<a href="' + esc(href) + '">' + label + '</a>';
    var path = resolveRelative(ctx && ctx.basePath, href);
    if (path) return '<a href="#" data-path="' + esc(path) + '">' + label + '</a>';
    return label;
  }

  function splitRow(line) {
    var t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return t.split(/(?<!\\)\|/).map(function (c) { return c.trim().replace(/\\\|/g, '|'); });
  }

  function renderMarkdown(md, ctx) {
    var lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    var html = [];
    var i = 0;
    var para = [];
    function flush() { if (para.length) { html.push('<p>' + renderInline(para.join(' '), ctx) + '</p>'); para = []; } }
    while (i < lines.length) {
      var line = lines[i];
      var fence = line.match(/^\s*(```|~~~)/);
      if (fence) {
        flush();
        var buf = [];
        i++;
        while (i < lines.length && lines[i].trim().indexOf(fence[1]) !== 0) buf.push(lines[i++]);
        i++;
        html.push('<pre><code>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }
      var h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) { flush(); html.push('<h' + h[1].length + '>' + renderInline(h[2], ctx) + '</h' + h[1].length + '>'); i++; continue; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { flush(); html.push('<hr>'); i++; continue; }
      if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush();
        var head = splitRow(line);
        i += 2;
        var body = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) body.push(splitRow(lines[i++]));
        html.push('<div class="table-wrap"><table><thead><tr>' + head.map(function (c) { return '<th>' + renderInline(c, ctx) + '</th>'; }).join('') +
          '</tr></thead><tbody>' + body.map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + renderInline(c, ctx) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>');
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        var q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        html.push('<blockquote>' + renderMarkdown(q.join('\n'), ctx) + '</blockquote>');
        continue;
      }
      var li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (li) {
        flush();
        var ordered = /\d/.test(li[2]);
        var items = [];
        while (i < lines.length) {
          var m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          if (m) { items.push({ depth: m[1].length >= 2 ? 1 : 0, text: m[3] }); i++; continue; }
          if (/^\s{2,}\S/.test(lines[i]) && items.length) { items[items.length - 1].text += ' ' + lines[i].trim(); i++; continue; }
          break;
        }
        html.push((ordered ? '<ol>' : '<ul>') + items.map(function (it) {
          var t = it.text;
          var box = t.match(/^\[([ xX!])\]\s+(.*)$/);
          var pre = '';
          if (box) { pre = '<span class="check">' + (box[1] === ' ' ? '☐' : box[1] === '!' ? '⚠' : '☑') + '</span> '; t = box[2]; }
          return '<li' + (it.depth ? ' class="nested"' : '') + '>' + pre + renderInline(t, ctx) + '</li>';
        }).join('') + (ordered ? '</ol>' : '</ul>'));
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      // Report headers are one `**Field:** value` per line: keep each on its own line.
      if (/^\*\*[^*]+:\*\*/.test(line.trim())) {
        flush();
        html.push('<p class="field">' + renderInline(line.trim(), ctx) + '</p>');
        i++;
        continue;
      }
      para.push(line.trim());
      i++;
    }
    flush();
    return html.join('\n');
  }

  // ── editable user-layer files ─────────────────────────────────────────────
  var EDITABLE_FILES = [
    { path: 'config/profile.yml', label: 'Profile (profile.yml)', kind: 'yaml', note: 'Identity, targets, compensation, location policy.' },
    { path: 'cv.md', label: 'CV (cv.md)', kind: 'markdown', note: 'The canonical CV every tailored CV is built from.' },
    { path: 'modes/_profile.md', label: 'Archetypes & narrative (_profile.md)', kind: 'markdown', note: 'Targeting and scoring personalization. Changes every score.' },
    { path: 'modes/_custom.md', label: 'House rules (_custom.md)', kind: 'markdown', note: 'Procedural and style rules for every mode.' },
    { path: 'portals.yml', label: 'Portals (portals.yml)', kind: 'yaml', note: 'Companies and boards the scanner checks.' },
    { path: 'article-digest.md', label: 'Proof points (article-digest.md)', kind: 'markdown', note: 'Optional extra proof points.' },
    { path: 'voice-dna.md', label: 'Voice (voice-dna.md)', kind: 'markdown', note: 'Writing style only. Never facts.' },
    { path: 'config/cv-facts.json', label: 'CV facts (cv-facts.json)', kind: 'json', note: 'Structured facts checked against generated CVs.' },
  ];

  /** Backup path inside the user layer: data/gui-backups/<path with / → __>.<stamp>.bak */
  function backupPath(path, now) {
    var d = now || new Date();
    var stamp = d.toISOString().replace(/[:.]/g, '-');
    return 'data/gui-backups/' + String(path).replace(/\//g, '__') + '.' + stamp + '.bak';
  }

  var api = {
    parseStates: parseStates, resolveState: resolveState, detectColumns: detectColumns,
    parseTracker: parseTracker, applyStatusChange: applyStatusChange, cliCommand: cliCommand,
    ledgerLine: ledgerLine, localToday: localToday, cell: cell, hasNoteEntry: hasNoteEntry,
    parsePipeline: parsePipeline, splitTrackerCells: splitTrackerCells, addPipelineUrl: addPipelineUrl, parseReportHeader: parseReportHeader,
    renderMarkdown: renderMarkdown, escapeHtml: esc, resolveRelative: resolveRelative, cellLink: cellLink,
    EDITABLE_FILES: EDITABLE_FILES, backupPath: backupPath, DEFAULT_ALIASES: DEFAULT_ALIASES,
  };
  root.CareerOpsCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

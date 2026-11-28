// tests/gui-core.test.mjs — the backend-free GUI (gui/) writes the tracker
// without calling set-status.mjs, because a page opened from file:// cannot
// spawn a process. web/AGENTS.md's rule for a second writer is "mirror it
// behind a parity test": this is that test. Every status/note change the GUI
// accepts must produce the same bytes as set-status.mjs, and every case
// set-status handles with extra rules must be refused by the GUI instead.
//
// Run:  node --test tests/gui-core.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function loadCore() {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(join(ROOT, 'gui', 'core.js'), 'utf-8'), ctx, { filename: 'gui/core.js' });
  return ctx.CareerOpsCore;
}

const C = loadCore();
const STATES = C.parseStates(readFileSync(join(ROOT, 'templates', 'states.yml'), 'utf-8'));
const ALIASES = JSON.parse(readFileSync(join(ROOT, 'tracker-aliases.json'), 'utf-8'));

const HEADER = '| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |';
const SEP = '|---|---|---|---|---|---|---|---|---|---|';
const TRACKER = [
  '# Applications Tracker', '', HEADER, SEP,
  '| 1 | 2026-02-01 | Acme | Backend Engineer | 4.4/5 | Evaluated | ✅ | [001](../reports/001-acme-2026-02-01.md) | strong fit | [greenhouse](https://boards.greenhouse.io/acme/jobs/1) |',
  '| 2 | 2026-02-02 | Beta  Corp | QA Lead | 3.1/5 |   Applied   | ❌ | [002](../reports/002-beta-2026-02-02.md) | — | https://jobs.lever.co/beta/2 |',
  '| 3 | 2026-02-03 | Gamma | SDET | 3.9/5 | Interview |  | [003](../reports/003-gamma-2026-02-03.md) |  | |',
  '',
].join('\n');

function sandbox(text = TRACKER) {
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-gui-parity-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'data', 'applications.md'), text);
  return dir;
}

function setStatus(dir, args) {
  const r = spawnSync(process.execPath, [join(ROOT, 'set-status.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf-8', timeout: 30_000,
    env: {
      ...process.env,
      CAREER_OPS_TRACKER: join(dir, 'data', 'applications.md'),
      CAREER_OPS_FOLLOWUPS: join(dir, 'data', 'follow-ups.md'),
    },
  });
  assert.equal(r.error, undefined, `spawn failed: ${r.error?.message}`);
  return r;
}

const PARITY_CASES = [
  { name: 'status only', num: 1, status: 'Applied' },
  { name: 'status + note', num: 1, status: 'Applied', note: 'sent via referral' },
  { name: 'alias resolves to label', num: 1, status: 'aplicado' },
  { name: 'padded status cell keeps its padding', num: 2, status: 'Interview' },
  { name: 'note into an em-dash Notes cell', num: 2, status: 'Responded', note: 'recruiter replied' },
  { name: 'note into an empty Notes cell', num: 3, status: 'Offer', note: 'verbal offer' },
  { name: 'note with a pipe is neutralised', num: 3, status: 'Rejected', note: 'no | thanks' },
  { name: 'same status, note only', num: 3, status: 'Interview', note: 'round 2 booked' },
];

for (const c of PARITY_CASES) {
  test(`parity with set-status.mjs: ${c.name}`, () => {
    const dir = sandbox();
    try {
      const gui = C.applyStatusChange(TRACKER, { num: c.num, status: c.status, note: c.note, states: STATES, aliases: ALIASES });
      const args = ['--row', String(c.num), c.status, ...(c.note ? ['--note', c.note] : [])];
      const r = setStatus(dir, args);
      assert.equal(r.status, 0, `set-status failed: ${r.stdout}${r.stderr}`);
      const cli = readFileSync(join(dir, 'data', 'applications.md'), 'utf-8');
      assert.equal(gui.text, cli, 'GUI and CLI must write identical tracker bytes');

      const ledgerPath = join(dir, 'data', 'status-log.tsv');
      if (gui.statusChanged) {
        const cliLine = readFileSync(ledgerPath, 'utf-8').replace(/\n$/, '').split('\n').at(-1).split('\t');
        const guiLine = C.ledgerLine({ num: gui.num, date: C.localToday(), from: gui.from, to: gui.to }).replace(/\n$/, '').split('\t');
        // Same columns except the source, which names the writer.
        assert.deepEqual([...guiLine.slice(0, 4), guiLine[5]], [...cliLine.slice(0, 4), cliLine[5]]);
        assert.equal(guiLine[4], 'web');
      } else {
        assert.ok(!existsSync(ledgerPath) || !readFileSync(ledgerPath, 'utf-8').trim(), 'no ledger row for a note-only change');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the GUI ledger source is one funnel-velocity accepts', () => {
  const src = readFileSync(join(ROOT, 'funnel-velocity.mjs'), 'utf-8');
  const m = src.match(/VALID_SOURCES = new Set\(\[([^\]]+)\]\)/);
  assert.ok(m, 'VALID_SOURCES not found');
  assert.match(m[1], /'web'/);
});

test('re-applying the same note is idempotent, like set-status', () => {
  const once = C.applyStatusChange(TRACKER, { num: 1, status: 'Applied', note: 'sent', states: STATES, aliases: ALIASES });
  const twice = C.applyStatusChange(once.text, { num: 1, status: 'Applied', note: 'sent', states: STATES, aliases: ALIASES });
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once.text);
});

test('refuses what set-status handles with extra rules, and hands over the CLI command', () => {
  const dated = TRACKER.replace('| Evaluated |', '| Applied 2026-02-05 via referral |');
  assert.throws(() => C.applyStatusChange(dated, { num: 1, status: 'Interview', states: STATES, aliases: ALIASES }),
    (e) => e.code === 'noncanonical-current' && /node set-status\.mjs --row 1 Interview/.test(e.command));

  const dup = TRACKER.replace('| 3 | 2026-02-03 |', '| 1 | 2026-02-03 |');
  assert.throws(() => C.applyStatusChange(dup, { num: 1, status: 'Applied', states: STATES, aliases: ALIASES }), (e) => e.code === 'ambiguous-row');

  assert.throws(() => C.applyStatusChange(TRACKER, { num: 1, status: 'Ghosted', states: STATES, aliases: ALIASES }), (e) => e.code === 'invalid-state');
  assert.throws(() => C.applyStatusChange(TRACKER, { num: 9, status: 'Applied', states: STATES, aliases: ALIASES }), (e) => e.code === 'row-not-found');
  assert.throws(() => C.applyStatusChange(TRACKER, { num: 1, status: 'Applied', states: [], aliases: ALIASES }), (e) => e.code === 'no-states');
});

test('refuses a row that changed since the user saw it', () => {
  const row = C.parseTracker(TRACKER, ALIASES).rows[0];
  const edited = TRACKER.replace('strong fit', 'strong fit; agent edit');
  assert.throws(() => C.applyStatusChange(edited, { num: 1, expectedLine: row.raw, status: 'Applied', states: STATES, aliases: ALIASES }),
    (e) => e.code === 'row-changed');
  assert.equal(C.applyStatusChange(TRACKER, { num: 1, expectedLine: row.raw, status: 'Applied', states: STATES, aliases: ALIASES }).statusChanged, true);
});

test('parseStates reads every state in templates/states.yml', () => {
  const src = readFileSync(join(ROOT, 'templates', 'states.yml'), 'utf-8');
  const ids = [...src.matchAll(/^\s*-\s+id:\s*(\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(JSON.parse(JSON.stringify(STATES.map((s) => s.id))), ids);
  assert.ok(STATES.every((s) => s.label));
  assert.equal(C.resolveState('entrevista', STATES), 'Interview');
  assert.equal(C.resolveState('**Applied**', STATES), null);
});

test('parseTracker resolves report links and URLs', () => {
  const rows = C.parseTracker(TRACKER, ALIASES).rows;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].reportPath, 'reports/001-acme-2026-02-01.md');
  assert.equal(rows[0].url, 'https://boards.greenhouse.io/acme/jobs/1');
  assert.equal(rows[1].url, 'https://jobs.lever.co/beta/2');
  assert.equal(rows[0].scoreValue, 4.4);
});

test('parsePipeline splits pending suggestions from processed items', () => {
  const md = [
    '# Pipeline', '', '## Pending',
    '- [ ] https://jobs.lever.co/ciandt/1 | CI&T | \\[Job - 1\\] Senior SDET | Brazil; Remote | posted: 2026-11-24',
    '- [!] https://linkedin.com/jobs/view/2 — JD unavailable; paste text or provide employer URL',
    '- [ ] https://weworkremotely.com/x | Upgrade | QA | Anywhere | posted: 2026-11-22 | note: unreadable: bot_challenge',
    '', '## Processed',
    '- [x] #015 | https://www.getonbrd.com/jobs/a | Improving | Lead QA | 2.7/5 | PDF ❌',
  ].join('\n');
  const p = C.parsePipeline(md);
  assert.equal(p.pending.length, 3);
  assert.equal(p.processed.length, 1);
  assert.deepEqual([String(p.pending[0].company), p.pending[0].role, p.pending[0].location, p.pending[0].posted],
    ['CI&T', '[Job - 1] Senior SDET', 'Brazil; Remote', '2026-11-24']);
  assert.equal(p.pending[2].note, 'unreadable: bot_challenge');
  assert.equal(p.processed[0].reportNum, '#015');
});

test('addPipelineUrl appends to Pending, before Processed, and dedups', () => {
  const md = '# Pipeline\n\n## Pending\n- [ ] https://a.example/1\n\n## Processed\n- [x] #001 | https://b.example/2\n';
  const out = C.addPipelineUrl(md, 'https://c.example/3');
  assert.equal(out, '# Pipeline\n\n## Pending\n- [ ] https://a.example/1\n- [ ] https://c.example/3\n\n## Processed\n- [x] #001 | https://b.example/2\n');
  assert.equal(C.addPipelineUrl(out, 'https://c.example/3'), null);
  assert.throws(() => C.addPipelineUrl(md, 'javascript:alert(1)'), (e) => e.code === 'bad-url');
});

test('renderMarkdown escapes untrusted posting text and only links safe targets', () => {
  const html = C.renderMarkdown([
    '# Title <img src=x onerror=alert(1)>',
    'Click [me](javascript:alert(1)) or [cv](../output/cv.pdf) or [site](https://example.com/?a=1&b=2)',
    '| a | b |', '|---|---|', '| <script>x</script> | **bold** |',
    '```', '<b>raw</b>', '```',
  ].join('\n'), { basePath: 'reports/001-x.md' });
  assert.ok(!/<img|<script|javascript:/i.test(html), html);
  assert.match(html, /data-path="output\/cv\.pdf"/);
  assert.match(html, /href="https:\/\/example\.com\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /&lt;b&gt;raw&lt;\/b&gt;/);
  assert.match(html, /<strong>bold<\/strong>/);
});

test('a bare URL glued to a link cannot break out of the href attribute', () => {
  const html = C.renderMarkdown('Apply https://evil.example/[Apply](https://x.y/style=position:fixed;) and \u00019\u0001 [a](https://x/\u00010\u0001)', {});
  assert.ok(!/<a [^>]*href="[^"]*<a /.test(html), html);
  assert.ok(!/style=/.test(html.replace(/href="[^"]*"/g, '')), html);
});

test('tracker URLs keep only http(s) links', () => {
  const t = TRACKER.replace('[greenhouse](https://boards.greenhouse.io/acme/jobs/1)', '[p](javascript:alert%281%29)');
  assert.equal(C.parseTracker(t, ALIASES).rows[0].url, '');
});

test('an indented or tab-separated row sharing the number is refused, as the CLI would call it ambiguous', () => {
  const indented = TRACKER.replace('\n\n', '\n') + '  | 1 | 2026-03-01 | Acme | Data Engineer | 3.0/5 | Evaluated | ❌ | | | |\n';
  assert.throws(() => C.applyStatusChange(indented, { num: 1, status: 'Applied', states: STATES, aliases: ALIASES }), (e) => e.code === 'legacy-row' && Boolean(e.command));
  const tabbed = TRACKER + '|1\t2026-03-01\tAcme\tData Engineer\t3.0/5\tEvaluated\t❌\t\t\t|\n';
  assert.throws(() => C.applyStatusChange(tabbed, { num: 1, status: 'Applied', states: STATES, aliases: ALIASES }), (e) => e.code === 'legacy-row');
  assert.equal(C.applyStatusChange(tabbed, { num: 2, status: 'Interview', states: STATES, aliases: ALIASES }).statusChanged, true);
});

test('parsePipeline handles the [!] note form, skipped and struck-through lines', () => {
  const p = C.parsePipeline([
    '## Pending',
    '- [!] https://www.linkedin.com/jobs/view/42 — JD unavailable; paste text or provide employer URL',
    '## Processed',
    '- [x] #-- | https://jobicy.com/jobs/1 | skipped (pre-screen mismatch: below floor)',
    '- [x] ~~https://flex.example/jobs/9 | Flex | QA~~ — posting expired',
  ].join('\n'));
  assert.equal(p.pending[0].url, 'https://www.linkedin.com/jobs/view/42');
  assert.equal(p.pending[0].note, 'JD unavailable; paste text or provide employer URL');
  assert.equal(p.processed[0].url, 'https://jobicy.com/jobs/1');
  assert.equal(p.processed[0].company, '');
  assert.match(p.processed[0].note, /^skipped \(/);
  assert.equal(p.processed[1].url, 'https://flex.example/jobs/9');
  assert.equal(p.processed[1].company, 'Flex');
});

test('addPipelineUrl matches whole URLs, not prefixes', () => {
  const md = '## Pending\n- [ ] https://a.example/jobs/12\n';
  assert.notEqual(C.addPipelineUrl(md, 'https://a.example/jobs/1'), null);
  assert.equal(C.addPipelineUrl(md, 'https://a.example/jobs/12/'), null);
});

test('resolveRelative never leaves the project', () => {
  assert.equal(C.resolveRelative('data/applications.md', '../reports/001.md'), 'reports/001.md');
  assert.equal(C.resolveRelative('data/applications.md', '../../etc/passwd'), null);
  assert.equal(C.resolveRelative('reports/a.md', 'https://x'), null);
});

test('backups land in the user layer under data/gui-backups', () => {
  const p = C.backupPath('config/profile.yml', new Date('2026-11-28T10:00:00Z'));
  assert.equal(p, 'data/gui-backups/config__profile.yml.2026-11-28T10-00-00-000Z.bak');
});

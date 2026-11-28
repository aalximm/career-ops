# career-ops GUI (no server)

A point-and-click view over your career-ops files that runs entirely in the
browser. There is no backend, no `npm install`, no port: open
`gui/index.html` and choose your career-ops folder.

```bash
open gui/index.html          # macOS
xdg-open gui/index.html      # Linux
start gui\index.html         # Windows
```

Or drag `gui/index.html` into a browser window. Bookmark it; next time,
**Reopen** reconnects to the same folder in one click.

## What it does

| Tab | Reads | Writes |
|---|---|---|
| **Jobs** | `data/applications.md`, the linked `reports/*.md`, matching files in `output/`, `jds/`, `interview-prep/` | Status and Notes of one row, plus a `data/status-log.tsv` entry |
| **Suggested** | Pending items in `data/pipeline.md` (what scans found) | Appends `- [ ] <url>` to Pending |
| **Profile** | `config/profile.yml`, `cv.md`, `modes/_profile.md`, `modes/_custom.md`, `portals.yml`, `article-digest.md`, `voice-dna.md`, `config/cv-facts.json` | The file you edit |
| **Files** | `reports/`, `output/`, `jds/`, `interview-prep/`, `data/`, `documents/`, `batch/tracker-additions/` | nothing |

Evaluating, scanning, and generating CVs still happen in your AI CLI
(`/career-ops pipeline`, `/career-ops scan`, …). The GUI shows what they
produce and lets you make the small edits that should not need an agent.

## Safety

- **Only the folder you pick.** The browser's File System Access API asks you
  for permission, and the page can reach nothing outside that folder. A
  Content-Security-Policy blocks every network request; nothing is uploaded.
- **No silent overwrites.** Every save re-reads the file first and is refused
  if an agent (or another window) changed it since you opened it.
- **Backups.** Before saving a profile file, the previous version is copied to
  `data/gui-backups/` (user layer, gitignored).
- **Same rules as the CLI.** A status change produces byte-for-byte the same
  tracker edit as `node set-status.mjs --row N <State> --note "..."`
  (`tests/gui-core.test.mjs` checks this against the real script), and only
  canonical states from `templates/states.yml` are offered. Rows needing the
  CLI's extra rules (a dated or non-canonical current status, duplicate row
  numbers, legacy tab rows) are refused with the exact command to run.
- **Untrusted text stays inert.** Reports quote job postings, so Markdown is
  escaped before rendering, only `http(s)` links open, and generated HTML is
  previewed in a sandbox with scripts disabled.

### What the CLI does that the GUI does not

`set-status.mjs` also takes the tracker lock, seeds a follow-up reminder when a
row becomes **Applied**, and archives the JD on **Interview**. A page cannot
run scripts, so after an Applied change the GUI shows the one command that
adds the reminder (`node set-status.mjs --row N Applied --repair-followup`).

## Browsers

Chrome, Edge, Brave, Arc, Opera: full read/write. Firefox and Safari do not
implement folder write access, so they open the folder **read-only** and show
the CLI command for each change instead.

If `node_modules/` exists (after `npm install`), YAML files are fully
validated before saving; otherwise only basic checks run.

## Split data directories

If your data lives outside the checkout (`.career-ops-data`,
`CAREER_OPS_ROOT`), pick that data folder. The GUI tells you when the folder
you chose points elsewhere. Status validation needs `templates/states.yml`,
so pick a folder that contains it, or copy it into the data folder.

## Development

`gui/core.js` holds all parsing and writing rules and is covered by
`node --test tests/gui-core.test.mjs`. `gui/app.js` is the UI. Both are classic
scripts, not ES modules: Chrome refuses module scripts from `file://`.

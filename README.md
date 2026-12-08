# Stagepost

An Obsidian plugin that answers one question: **where does this task actually stand right now?**

It reads the traces a plan-driven workflow already leaves on disk — specs, ticket statuses, blocking edges, the glossary — and renders a small **stage trail** under the task heading, so you never have to reconstruct progress from memory:

```
full   Grill ✓ › Spec ✓ › Tickets ✓ › Implement ● › Review ○
       ■■■▨□□□□   3/8 tickets done · 2 blocked

lite   Grill ✓ › Implement ●
       stage: implement
```

Hold on — a two-hour fix should not show three hopeless "not started" boxes. That is why there are two tracks, and the plugin picks the one the task actually took.

Built for repositories that work the way [mattpocock/skills](https://github.com/mattpocock/skills) does (grill → spec → tickets → implement → review), and for any repo that keeps per-ticket markdown files under a `.scratch/` directory.

## Two tracks

| Track | Trail | Picked when |
|---|---|---|
| `full` | Grill › Spec › Tickets › Implement › Review | `.scratch/<feature>/` exists — the task was worked the heavy way at least once |
| `lite` | Grill › Implement | No feature folder — nothing was ever split into tickets |

The badge above the trail names the track, so you always know which shape you are reading.

Traces upgrade the track by themselves: create the feature folder, write a spec, split tickets, and the same heading starts drawing the full trail — no setting to flip. Pin it when the inference is wrong:

```markdown
flow: lite     # a single pass; keep the short trail
flow: full     # force the long trail before the folder exists
```

A lite task with no folder and no `stage:` line lights nothing up. Stagepost will not guess that work has started; add `stage: implement` and the trail moves.

## How it works

Stagepost never invents state. It reads it:

| Stage | Inferred from |
|---|---|
| `grill` | No spec file in the feature directory yet |
| `spec` | A spec markdown file exists, no tickets split yet |
| `tickets` | (rolled into `implement`; tickets exist but none is active) |
| `implement` | Ticket files exist under `.scratch/<feature>/issues/`, some still open |
| `review` | Every ticket reads as done |

Per-ticket state comes from each ticket file:

- **status** — `status:` in frontmatter, or a `Status:` line in the body
- **blocking** — `blocked-by:` / `Blocked by:` listing ticket ids
- **title** — `title:` in frontmatter, the first `# heading`, or the file name

Done states: `done`, `closed`, `complete`, `completed`, `resolved`, `finished`, `shipped`, `x`.
Active states: `in-progress`, `doing`, `wip`, `started`, `active`, `review`.

## Usage

1. Install and enable the plugin (Obsidian 1.13 or newer).
2. In **Settings → Stagepost**, set **Scratch root** — the default root used when a task does not name a repo. Absolute (`C:/Users/me/IdeaProjects/bjsmz/.scratch`), or vault-relative (`.scratch`). `~` is not expanded; use a full path.
3. Optionally add **Project roots** aliases, one per line:

   ```
   bjsmz = C:/Users/me/IdeaProjects/bjsmz/.scratch
   zaj   = C:/Users/me/IdeaProjects/zaj/.scratch
   ```

4. Under a task heading, either:
   - name the heading exactly like the feature folder (`.scratch/用户实名制/` → `## 用户实名制`), or
   - add a line anywhere in the section:

     ```
     feature: 用户实名制
     ```

     and optionally pin the stage or the track:

     ```
     stage: implement
     flow: full
     ```
5. Or skip headings entirely and drop a block anywhere:

   ````
   ```stagepost
   feature: 用户实名制
   stage: review
   ```
   ````

The widget repaints itself when any file in the vault changes, and there is a **Refresh task stages** command for a manual push.

## Tasks in different repositories

One note can hold tasks from several repos. Each task section resolves its root on its own, most specific first:

1. **Section line** — `repo: bjsmz` (an alias) or `repo: C:/Users/me/IdeaProjects/zaj/.scratch` (a raw path), in the same section as the heading:
2. **Note frontmatter** — `stagepost-repo: bjsmz`, for a note dedicated to one project:
3. **Settings → Scratch root** — the default for everything else.

```markdown
---
stagepost-repo: bjsmz
---

## 用户实名制
feature: 用户实名制

Trail renders from C:/Users/me/IdeaProjects/bjsmz/.scratch.

## 安责险排查
repo: zaj
feature: 安责险排查

Trail renders from C:/Users/me/IdeaProjects/zaj/.scratch instead.
```

When the trail comes from an override, its meta line names the repo, so a wrong path is visible instead of silent.

If each repository is its own Obsidian vault rather than a folder on one machine, the plugin has to be installed in that vault too — a widget can only be rendered by the vault it lives in.

## What it reads

Stagepost reads, and only reads:

- **Markdown files under the scratch roots you configure** — ticket files, spec files, `GLOSSARY.md`, `docs/adr/*.md`. Nothing outside those roots is opened.
- **No system identity.** It does not read environment variables, the hostname, the user name, or the home directory. That is also why `~` paths are rejected instead of expanded.
- **No writes.** Nothing is created, modified or deleted — not in the vault, not in the repositories.
- **Desktop only.** Reading outside the vault needs Node's `fs`, which the mobile app does not expose.

## Design notes

- **Inference, not authority.** Traces tell you *at least* how far a task got. When the guess is wrong, pin it with `stage:` — the one deliberate lie in the system.
- **No fake boxes.** The trail only contains stages the task's track has. A lite task is never measured against a workflow nobody intended to run.
- **Click a ticket square** to open that ticket file when it lives inside the vault.
- **Every setting is searchable** — the settings tab is declared through Obsidian's settings API, so "Scratch root" and friends turn up in settings search.

## Releasing

Pushing a tag builds and publishes the release, so nothing is uploaded by hand:

```bash
npm run release patch     # or minor / major / an explicit 0.2.0
```

The script bumps `package.json`, `manifest.json` and `versions.json`, commits, tags and pushes. `.github/workflows/release.yml` then runs `npm ci` and `npm run build` on that tag, refuses to continue if the tag differs from the manifest version, and attaches `main.js`, `manifest.json` and `styles.css` to the GitHub release — the three files Obsidian downloads.

Run the workflow from the **Actions** tab against an existing tag to repair a release whose assets went missing.

## Development

```bash
npm install
npm run dev     # watch build
npm run build   # type-check + production bundle
```

Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/stagepost/`, or symlink the repo there and enable the plugin.

## License

MIT © muzaijian

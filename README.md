# Stagepost

An Obsidian plugin that answers one question: **where does this task actually stand right now?**

It reads the traces a plan-driven workflow already leaves on disk — specs, ticket statuses, blocking edges, the glossary — and renders a small **stage trail** under the task heading, so you never have to reconstruct progress from memory:

```
Grill ✓ › Spec ✓ › Tickets ✓ › Implement ● › Review ○
■■■▨□□□□   3/8 tickets done · 2 blocked
```

Built for repositories that work the way [mattpocock/skills](https://github.com/mattpocock/skills) does (grill → spec → tickets → implement → review), and for any repo that keeps per-ticket markdown files under a `.scratch/` directory.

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

1. Install and enable the plugin.
2. In **Settings → Stagepost**, set **Scratch root** — absolute (`~/IdeaProjects/bjsmz/.scratch`), or vault-relative (`.scratch`).
3. Under a task heading, either:
   - name the heading exactly like the feature folder (`.scratch/用户实名制/` → `## 用户实名制`), or
   - add a line anywhere in the section:

     ```
     feature: 用户实名制
     ```

     and optionally pin the stage:

     ```
     stage: implement
     ```
4. Or skip headings entirely and drop a block anywhere:

   ````
   ```stagepost
   feature: 用户实名制
   stage: review
   ```
   ````

The widget repaints itself when any file in the vault changes, and there is a **Stagepost: Refresh stagepost widgets** command for a manual push.

## Design notes

- **Read-only.** The plugin never writes to your notes or your tracker.
- **Desktop only.** It reads files outside the vault through Node's `fs`.
- **Inference, not authority.** Traces tell you *at least* how far a task got. When the guess is wrong, pin it with `stage:` — the one deliberate lie in the system.
- **Click a ticket square** to open that ticket file when it lives inside the vault.

## Development

```bash
npm install
npm run dev     # watch build
npm run build   # type-check + production bundle
```

Copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/stagepost/`, or symlink the repo there and enable the plugin.

## License

MIT © muzaijian

import {
  App,
  MarkdownPostProcessorContext,
  MarkdownRenderChild,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
} from "obsidian";
import { existsSync, readdirSync, readFileSync } from "fs";
import { basename, join } from "path";

const STAGES = ["grill", "spec", "tickets", "implement", "review"] as const;
type Stage = (typeof STAGES)[number];

const STAGE_LABELS: Record<Stage, string> = {
  grill: "Grill",
  spec: "Spec",
  tickets: "Tickets",
  implement: "Implement",
  review: "Review",
};

const DONE_STATUSES = new Set([
  "done",
  "closed",
  "complete",
  "completed",
  "resolved",
  "finished",
  "shipped",
  "x",
]);

const ACTIVE_STATUSES = new Set([
  "in-progress",
  "in progress",
  "doing",
  "wip",
  "started",
  "active",
  "review",
]);

interface StagepostSettings {
  scratchRoot: string;
  autoDetectHeadings: boolean;
}

const DEFAULT_SETTINGS: StagepostSettings = {
  scratchRoot: ".scratch",
  autoDetectHeadings: true,
};

interface Ticket {
  id: string;
  title: string;
  status: string;
  blockedBy: string[];
  path: string | null;
}

interface FeatureState {
  name: string;
  dir: string;
  tickets: Ticket[];
  hasSpec: boolean;
  hasGlossary: boolean;
  adrCount: number;
}

function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}

function normalizeStatus(raw: string | null): string {
  if (!raw) return "";
  return raw
    .replace(/^\[(.)\]$/, "$1")
    .replace(/[*`"]/g, "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
}

function isDoneStatus(status: string): boolean {
  return DONE_STATUSES.has(status) || status.startsWith("done");
}

function isActiveStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

function splitFrontmatter(text: string): { fields: Map<string, string>; body: string } {
  const fields = new Map<string, string>();
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { fields, body: text };
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) fields.set(kv[1].toLowerCase(), kv[2].trim());
  }
  return { fields, body: text.slice(match[0].length) };
}

function findInlineField(body: string, keys: string[]): string | null {
  for (const line of body.split(/\r?\n/)) {
    const cleaned = line
      .replace(/^\s*[-*]\s*/, "")
      .replace(/\*\*/g, "")
      .trim();
    const kv = cleaned.match(/^([A-Za-z][A-Za-z _-]*?)\s*:\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase().replace(/\s+/g, "-");
    if (keys.includes(key)) return kv[2].trim();
  }
  return null;
}

function parseList(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .replace(/^\[|\]$/g, "")
    .split(/[,;]/)
    .map((part) =>
      part
        .trim()
        .replace(/^#/, "")
        .replace(/[`"']/g, "")
    )
    .filter(Boolean);
}

function parseTicket(filePath: string): Ticket {
  const raw = readFileSync(filePath, "utf8");
  const { fields, body } = splitFrontmatter(raw);
  const fileTitle = basename(filePath, ".md");
  const idMatch = fileTitle.match(/^([A-Z]+-\d+|\d+)/);
  const id = idMatch ? idMatch[1] : fileTitle;
  const heading = body.match(/^#\s+(.+)$/m);
  const title = (fields.get("title") ?? heading?.[1] ?? fileTitle).trim();
  const status =
    normalizeStatus(fields.get("status") ?? null) ||
    normalizeStatus(findInlineField(body, ["status", "state"])) ||
    "";
  const frontmatterBlockers =
    fields.get("blocked-by") ?? fields.get("blocked_by") ?? fields.get("blockers") ?? null;
  const inlineBlockers = findInlineField(body, ["blocked-by", "blocked by", "blockers", "depends-on"]);
  const blockedBy =
    parseList(frontmatterBlockers).length > 0
      ? parseList(frontmatterBlockers)
      : parseList(inlineBlockers);

  return { id, title, status, blockedBy, path: filePath };
}

class ScratchReader {
  private cache: { at: number; features: string[] } | null = null;

  constructor(private plugin: StagepostPlugin) {}

  rootPath(): string {
    const configured = (this.plugin.settings.scratchRoot || ".scratch").trim();
    if (configured.startsWith("~")) {
      const home = process.env.HOME || process.env.USERPROFILE || "";
      return join(home, configured.slice(1));
    }
    if (/^[A-Za-z]:[\\/]/.test(configured) || configured.startsWith("/")) {
      return configured;
    }
    const base = this.plugin.vaultBasePath();
    return base ? join(base, configured) : configured;
  }

  listFeatures(): string[] {
    const now = Date.now();
    if (this.cache && now - this.cache.at < 2000) return this.cache.features;

    const root = this.rootPath();
    let features: string[] = [];
    try {
      if (existsSync(root)) {
        features = readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort();
      }
    } catch {
      features = [];
    }
    this.cache = { at: now, features };
    return features;
  }

  readFeature(name: string): FeatureState | null {
    const dir = join(this.rootPath(), name);
    if (!existsSync(dir)) return null;

    const tickets: Ticket[] = [];
    const ticketsDir = join(dir, "issues");
    try {
      if (existsSync(ticketsDir)) {
        for (const file of readdirSync(ticketsDir)) {
          if (!file.toLowerCase().endsWith(".md")) continue;
          try {
            tickets.push(parseTicket(join(ticketsDir, file)));
          } catch {
            continue;
          }
        }
      }
    } catch {
      // unreadable issues directory: keep the empty list
    }
    tickets.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));

    let hasSpec = false;
    try {
      hasSpec = readdirSync(dir).some((file) => /\.md$/i.test(file) && /spec/i.test(file));
    } catch {
      hasSpec = false;
    }

    const repoRoot = join(this.rootPath(), "..");
    const hasGlossary =
      existsSync(join(repoRoot, "GLOSSARY.md")) || existsSync(join(repoRoot, "GLOSSARY-MAP.md"));

    let adrCount = 0;
    try {
      const adrDir = join(repoRoot, "docs", "adr");
      if (existsSync(adrDir)) adrCount = readdirSync(adrDir).filter((f) => f.endsWith(".md")).length;
    } catch {
      adrCount = 0;
    }

    return { name, dir, tickets, hasSpec, hasGlossary, adrCount };
  }
}

function inferStage(state: FeatureState | null, override: Stage | null): Stage {
  if (override) return override;
  if (!state) return "grill";
  if (state.tickets.length > 0) {
    return state.tickets.every((ticket) => isDoneStatus(ticket.status)) ? "review" : "implement";
  }
  return state.hasSpec ? "spec" : "grill";
}

function isTicketBlocked(ticket: Ticket, all: Ticket[]): boolean {
  if (ticket.blockedBy.length === 0) return false;
  return ticket.blockedBy.some((ref) => {
    const blocker = all.find(
      (candidate) =>
        candidate.id === ref || candidate.id.endsWith(ref) || ref.endsWith(candidate.id)
    );
    return blocker ? !isDoneStatus(blocker.status) : false;
  });
}

class StagepostWidget extends MarkdownRenderChild {
  private timer: number | null = null;

  constructor(
    containerEl: HTMLElement,
    private plugin: StagepostPlugin,
    private feature: string,
    private override: Stage | null
  ) {
    super(containerEl);
  }

  onload(): void {
    this.render();
    this.registerEvent(this.plugin.app.vault.on("modify", () => this.schedule()));
    this.plugin.widgets.add(this);
  }

  onunload(): void {
    this.plugin.widgets.delete(this);
    if (this.timer !== null) window.clearTimeout(this.timer);
  }

  schedule(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.render(), 250);
  }

  render(): void {
    const el = this.containerEl;
    el.empty();

    const state = this.plugin.reader.readFeature(this.feature);
    if (!state) {
      el.createDiv({
        cls: "stagepost-empty",
        text: `Stagepost: no feature "${this.feature}" under ${this.plugin.reader.rootPath()}`,
      });
      return;
    }

    const stage = inferStage(state, this.override);
    const currentIndex = STAGES.indexOf(stage);
    const root = el.createDiv({ cls: "stagepost" });

    const trail = root.createDiv({ cls: "stagepost-trail" });
    STAGES.forEach((candidate, index) => {
      if (index > 0) trail.createSpan({ cls: "stagepost-arrow", text: "›" });
      const cls =
        index < currentIndex ? "is-done" : index === currentIndex ? "is-current" : "is-todo";
      const stageEl = trail.createDiv({ cls: `stagepost-stage ${cls}` });
      stageEl.createSpan({ cls: "stagepost-dot" });
      stageEl.createSpan({ cls: "stagepost-label", text: STAGE_LABELS[candidate] });
    });

    if (state.tickets.length === 0) {
      root.createDiv({
        cls: "stagepost-meta",
        text: state.hasSpec ? "Spec written, tickets not split yet" : "Grilling, no spec yet",
      });
      return;
    }

    const done = state.tickets.filter((ticket) => isDoneStatus(ticket.status)).length;
    const blocked = state.tickets.filter(
      (ticket) => !isDoneStatus(ticket.status) && isTicketBlocked(ticket, state.tickets)
    ).length;
    const active = state.tickets.find(
      (ticket) =>
        !isDoneStatus(ticket.status) &&
        isActiveStatus(ticket.status) &&
        !isTicketBlocked(ticket, state.tickets)
    );

    const row = root.createDiv({ cls: "stagepost-tickets" });
    for (const ticket of state.tickets) {
      const blockedNow = !isDoneStatus(ticket.status) && isTicketBlocked(ticket, state.tickets);
      const cls = isDoneStatus(ticket.status)
        ? "is-done"
        : blockedNow
          ? "is-blocked"
          : isActiveStatus(ticket.status)
            ? "is-active"
            : "is-ready";
      const cell = row.createSpan({ cls: `stagepost-ticket ${cls}` });
      cell.setAttribute("aria-label", `${ticket.id} · ${ticket.title}`);
      cell.setAttribute("title", `${ticket.id} · ${ticket.title} · ${ticket.status || "open"}`);
      cell.addEventListener("click", () => this.openTicket(ticket));
    }

    const parts = [`${done}/${state.tickets.length} tickets done`];
    if (active) parts.push(`in progress: ${active.id}`);
    if (blocked > 0) parts.push(`${blocked} blocked`);
    root.createDiv({ cls: "stagepost-meta", text: parts.join(" · ") });
  }

  private openTicket(ticket: Ticket): void {
    if (!ticket.path) return;
    const vaultPath = this.plugin.toVaultPath(ticket.path);
    if (vaultPath) {
      const file = this.plugin.app.vault.getAbstractFileByPath(vaultPath);
      if (file instanceof TFile) {
        void this.plugin.app.workspace.getLeaf(false).openFile(file);
        return;
      }
    }
    new Notice(`Stagepost: ${ticket.path}`);
  }
}

export default class StagepostPlugin extends Plugin {
  settings: StagepostSettings = DEFAULT_SETTINGS;
  reader!: ScratchReader;
  widgets = new Set<StagepostWidget>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.reader = new ScratchReader(this);

    this.registerMarkdownPostProcessor((el, ctx) => this.processHeadings(el, ctx));

    this.registerMarkdownCodeBlockProcessor("stagepost", (source, el, ctx) => {
      const feature = (source.match(/feature\s*:\s*(.+)/i)?.[1] ?? "").trim();
      const rawStage = (source.match(/stage\s*:\s*(\S+)/i)?.[1] ?? "").trim().toLowerCase();
      const override = isStage(rawStage) ? rawStage : null;
      if (!feature) {
        el.createDiv({
          cls: "stagepost-empty",
          text: "Stagepost: add a `feature: <name>` line inside the block.",
        });
        return;
      }
      const holder = el.createDiv({ cls: "stagepost-host" });
      ctx.addChild(new StagepostWidget(holder, this, feature, override));
    });

    this.addCommand({
      id: "refresh",
      name: "Refresh stagepost widgets",
      callback: () => this.refresh(),
    });

    this.addSettingTab(new StagepostSettingTab(this.app, this));
  }

  processHeadings(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
    if (!this.settings.autoDetectHeadings) return;
    const features = this.reader.listFeatures();

    for (const heading of Array.from(el.querySelectorAll<HTMLElement>("h1, h2, h3"))) {
      if (heading.dataset.stagepost === "1") continue;
      const info = ctx.getSectionInfo(heading);
      if (!info) continue;
      const feature = this.matchFeature(info.text, heading.textContent ?? "", features);
      if (!feature) continue;
      const override = this.matchStageOverride(info.text);

      heading.dataset.stagepost = "1";
      const holder = document.createElement("div");
      holder.addClass("stagepost-host");
      heading.insertAdjacentElement("afterend", holder);
      ctx.addChild(new StagepostWidget(holder, this, feature, override));
    }
  }

  private matchFeature(section: string, headingText: string, features: string[]): string | null {
    const explicit = section.match(/^\s*(?:stagepost-)?feature\s*:\s*(.+)$/im)?.[1]?.trim();
    if (explicit) {
      const hit = features.find((name) => name.toLowerCase() === explicit.toLowerCase());
      return hit ?? explicit;
    }
    const clean = headingText.replace(/\[\[|\]\]/g, "").trim().toLowerCase();
    return features.find((name) => name.toLowerCase() === clean) ?? null;
  }

  private matchStageOverride(section: string): Stage | null {
    const raw = section.match(/^\s*(?:stagepost-)?stage\s*:\s*(\S+)\s*$/im)?.[1]?.trim().toLowerCase();
    return raw && isStage(raw) ? raw : null;
  }

  refresh(): void {
    for (const widget of Array.from(this.widgets)) widget.render();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const preview = view?.previewMode as unknown as { rerender?: (full: boolean) => void } | undefined;
    preview?.rerender?.(true);
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  vaultBasePath(): string {
    const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string };
    return adapter.getBasePath ? adapter.getBasePath() : "";
  }

  toVaultPath(absPath: string): string | null {
    const base = this.vaultBasePath();
    if (!base) return null;
    const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
    const cleanBase = normalize(base);
    const cleanPath = normalize(absPath);
    if (!cleanPath.toLowerCase().startsWith(cleanBase.toLowerCase() + "/")) return null;
    return cleanPath.slice(cleanBase.length + 1);
  }
}

class StagepostSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: StagepostPlugin
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Scratch root")
      .setDesc(
        "Path to the repo's .scratch directory. Accepts an absolute path, a ~ path, or a path relative to the vault."
      )
      .addText((text) =>
        text
          .setPlaceholder(".scratch")
          .setValue(this.plugin.settings.scratchRoot)
          .onChange(async (value) => {
            this.plugin.settings.scratchRoot = value.trim() || ".scratch";
            await this.plugin.saveSettings();
            this.plugin.refresh();
          })
      );

    new Setting(containerEl)
      .setName("Auto-detect under headings")
      .setDesc(
        "Render a stage trail under any heading whose text matches a feature folder, or whose section contains `feature: <name>`."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoDetectHeadings).onChange(async (value) => {
          this.plugin.settings.autoDetectHeadings = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Refresh now")
      .setDesc("Re-read the scratch directory and repaint open notes.")
      .addButton((button) =>
        button.setButtonText("Refresh").onClick(() => this.plugin.refresh())
      );
  }
}

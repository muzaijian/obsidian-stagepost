import {
  App,
  MarkdownPostProcessorContext,
  MarkdownRenderChild,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  SettingDefinitionItem,
  TFile,
} from "obsidian";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * The plugin reads a small, fixed slice of the filesystem: markdown files under
 * the scratch roots the user configures, never anything else, and never writes.
 * Every value crossing that boundary is narrowed from `unknown` so a missing or
 * mismatched Node type definition cannot turn the reader into unchecked `any`.
 */
function readTextFile(filePath: string): string {
  try {
    const data: unknown = readFileSync(filePath, { encoding: "utf8" });
    return typeof data === "string" ? data : "";
  } catch {
    return "";
  }
}

function pathExists(target: string): boolean {
  try {
    return existsSync(target) === true;
  } catch {
    return false;
  }
}

function isDirectoryEntry(value: unknown): value is { name: string } {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as { name?: unknown; isDirectory?: unknown };
  if (typeof entry.name !== "string") return false;
  if (typeof entry.isDirectory !== "function") return false;
  return (entry.isDirectory as () => unknown)() === true;
}

function listDirectories(dir: string): string[] {
  try {
    const entries: unknown = readdirSync(dir, { withFileTypes: true });
    const list = Array.isArray(entries) ? (entries as unknown[]) : [];
    return list.filter(isDirectoryEntry).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function listMarkdownFiles(dir: string): string[] {
  try {
    const entries: unknown = readdirSync(dir);
    const list = Array.isArray(entries) ? (entries as unknown[]) : [];
    return list.filter(
      (name): name is string => typeof name === "string" && /\.md$/i.test(name)
    );
  } catch {
    return [];
  }
}

const STAGES = ["grill", "spec", "tickets", "implement", "review"] as const;
type Stage = (typeof STAGES)[number];

type Flow = "lite" | "full";

/**
 * Not every task deserves the full grill → spec → tickets → implement → review run.
 * A lite task is one commit away from done; a full task has an issue graph.
 * The trail is drawn from the flow, so a two-hour change never shows three
 * hopeless "not started" boxes.
 */
const FLOWS: Record<Flow, readonly Stage[]> = {
  lite: ["grill", "implement"],
  full: STAGES,
};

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
  projectRoots: string;
  autoDetectHeadings: boolean;
}

const DEFAULT_SETTINGS: StagepostSettings = {
  scratchRoot: ".scratch",
  projectRoots: "",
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

/** Everything a widget needs to know about the task it belongs to. */
interface TaskSpec {
  feature: string;
  repoRef: string | null;
  stage: Stage | null;
  flow: Flow | null;
}

function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}

function isFlow(value: string): value is Flow {
  return value === "lite" || value === "full";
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

function parseTicket(filePath: string): Ticket | null {
  const raw = readTextFile(filePath);
  if (!raw) return null;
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
  private caches = new Map<string, { at: number; features: string[] }>();

  constructor(private plugin: StagepostPlugin) {}

  /**
   * Resolve a task's scratch root. `null` means the reference cannot be
   * resolved without guessing: a `~` path needs the OS home directory, and this
   * plugin deliberately does not read environment or user information.
   */
  resolveRoot(repoRef: string | null): string | null {
    let configured = ((repoRef ?? "").trim() || this.plugin.settings.scratchRoot || ".scratch").trim();

    const alias = this.plugin.projectAliases().get(configured.toLowerCase());
    if (alias) configured = alias;

    if (!configured || configured.startsWith("~")) return null;
    if (/^[A-Za-z]:[\\/]/.test(configured) || configured.startsWith("/")) {
      return configured;
    }
    const base = this.plugin.vaultBasePath();
    return base ? join(base, configured) : null;
  }

  listFeatures(root: string): string[] {
    const now = Date.now();
    const cached = this.caches.get(root);
    if (cached && now - cached.at < 2000) return cached.features;

    const features = listDirectories(root);
    this.caches.set(root, { at: now, features });
    return features;
  }

  readFeature(name: string, root: string): FeatureState | null {
    const dir = join(root, name);
    if (!pathExists(dir)) return null;

    const ticketsDir = join(dir, "issues");
    const tickets: Ticket[] = [];
    for (const file of listMarkdownFiles(ticketsDir)) {
      const ticket = parseTicket(join(ticketsDir, file));
      if (ticket) tickets.push(ticket);
    }
    tickets.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));

    const hasSpec = listMarkdownFiles(dir).some((file) => /spec/i.test(file));

    const repoRoot = join(root, "..");
    const hasGlossary =
      pathExists(join(repoRoot, "GLOSSARY.md")) || pathExists(join(repoRoot, "GLOSSARY-MAP.md"));

    const adrCount = listMarkdownFiles(join(repoRoot, "docs", "adr")).length;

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

/**
 * A `.scratch/<feature>` folder means the task was worked the heavy way at least
 * once. No folder means it never needed one — it is a lite task. An explicit
 * `flow:` wins; naming a stage that only the heavy track has implies that track.
 */
function resolveFlow(
  state: FeatureState | null,
  flowOverride: Flow | null,
  stageOverride: Stage | null
): Flow {
  if (flowOverride) return flowOverride;
  if (stageOverride && !FLOWS.lite.includes(stageOverride)) return "full";
  return state ? "full" : "lite";
}

/** Keep an inferred stage inside the track being drawn. */
function clampToFlow(stage: Stage, stages: readonly Stage[]): Stage {
  if (stages.includes(stage)) return stage;
  const index = STAGES.indexOf(stage);
  for (let i = index; i >= 0; i -= 1) {
    if (stages.includes(STAGES[i])) return STAGES[i];
  }
  return stages[0];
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
    private spec: TaskSpec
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

    const root = this.plugin.reader.resolveRoot(this.spec.repoRef);
    if (root === null) {
      el.createDiv({
        cls: "stagepost-empty",
        text: "Stagepost: this task needs an absolute path, or an alias under Settings → Project roots. `~` is not expanded.",
      });
      return;
    }
    const state = this.plugin.reader.readFeature(this.spec.feature, root);
    const flow = resolveFlow(state, this.spec.flow, this.spec.stage);
    const stages = FLOWS[flow];

    // No folder and no pinned stage: we truly do not know, so light nothing up
    // rather than pretending the task is at stage one.
    const traced = state !== null || this.spec.stage !== null;
    const stage = clampToFlow(inferStage(state, this.spec.stage), stages);
    const currentIndex = traced ? stages.indexOf(stage) : -1;

    const panel = el.createDiv({ cls: `stagepost is-${flow}` });
    panel.createSpan({ cls: "stagepost-flow", text: flow });

    const trail = panel.createDiv({ cls: "stagepost-trail" });
    stages.forEach((candidate, index) => {
      if (index > 0) trail.createSpan({ cls: "stagepost-arrow", text: "›" });
      const cls =
        currentIndex < 0
          ? "is-todo"
          : index < currentIndex
            ? "is-done"
            : index === currentIndex
              ? "is-current"
              : "is-todo";
      const stageEl = trail.createDiv({ cls: `stagepost-stage ${cls}` });
      stageEl.createSpan({ cls: "stagepost-dot" });
      stageEl.createSpan({ cls: "stagepost-label", text: STAGE_LABELS[candidate] });
    });

    if (flow === "lite") {
      const parts = [traced ? `stage: ${stage}` : "single pass · no traces yet"];
      if (this.spec.repoRef) parts.push(`repo: ${this.spec.repoRef}`);
      panel.createDiv({ cls: "stagepost-meta", text: parts.join(" · ") });
      return;
    }

    // From here the track is full.
    if (!state) {
      panel.createDiv({
        cls: "stagepost-meta",
        text: `no feature folder "${this.spec.feature}" under ${root}`,
      });
      return;
    }

    if (state.tickets.length === 0) {
      panel.createDiv({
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

    const row = panel.createDiv({ cls: "stagepost-tickets" });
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
    if (this.spec.repoRef) parts.push(`repo: ${this.spec.repoRef}`);
    panel.createDiv({ cls: "stagepost-meta", text: parts.join(" · ") });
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
      if (!feature) {
        el.createDiv({
          cls: "stagepost-empty",
          text: "Stagepost: add a `feature: <name>` line inside the block.",
        });
        return;
      }
      const repoRef = (source.match(/(?:repo|project)\s*:\s*(.+)/i)?.[1] ?? "").trim() || null;
      const holder = el.createDiv({ cls: "stagepost-host" });
      ctx.addChild(new StagepostWidget(holder, this, this.parseSpec(source, feature, repoRef)));
    });

    this.addCommand({
      id: "refresh",
      name: "Refresh task stages",
      callback: () => this.refresh(),
    });

    this.addSettingTab(new StagepostSettingTab(this.app, this));
  }

  processHeadings(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
    if (!this.settings.autoDetectHeadings) return;
    const noteRepo = this.noteRepo(ctx.sourcePath);

    for (const heading of Array.from(el.querySelectorAll<HTMLElement>("h1, h2, h3"))) {
      if (heading.dataset.stagepost === "1") continue;
      const info = ctx.getSectionInfo(heading);
      if (!info) continue;

      const repoRef = this.matchRepoOverride(info.text) ?? noteRepo;
      const root = this.reader.resolveRoot(repoRef);
      if (root === null) continue;
      const features = this.reader.listFeatures(root);
      const headingText = (heading.textContent ?? "").replace(/\[\[|\]\]/g, "").trim();

      let feature = this.matchFeature(info.text, headingText, features);
      // A lite task has no folder to match against. Honor the heading when the
      // section pins a stage or a flow, so notes can carry their own trail.
      if (!feature && this.hasFlowHint(info.text)) feature = headingText;
      if (!feature) continue;

      heading.dataset.stagepost = "1";
      const holder = createDiv({ cls: "stagepost-host" });
      heading.insertAdjacentElement("afterend", holder);
      ctx.addChild(new StagepostWidget(holder, this, this.parseSpec(info.text, feature, repoRef)));
    }
  }

  private parseSpec(section: string, feature: string, repoRef: string | null): TaskSpec {
    const rawStage = section.match(/^\s*(?:stagepost-)?stage\s*:\s*(\S+)\s*$/im)?.[1] ?? "";
    const rawFlow = section.match(/^\s*(?:stagepost-)?flow\s*:\s*(\S+)\s*$/im)?.[1] ?? "";
    const stage = rawStage.trim().toLowerCase();
    const flow = rawFlow.trim().toLowerCase();
    return {
      feature,
      repoRef,
      stage: isStage(stage) ? stage : null,
      flow: isFlow(flow) ? flow : null,
    };
  }

  private noteRepo(sourcePath: string): string | null {
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) return null;
    const cached: unknown = this.app.metadataCache.getFileCache(file);
    if (!cached || typeof cached !== "object") return null;
    const frontmatter: unknown = (cached as { frontmatter?: unknown }).frontmatter;
    if (!frontmatter || typeof frontmatter !== "object") return null;
    const fields = frontmatter as Record<string, unknown>;
    const raw = fields["stagepost-repo"] ?? fields["stagepost_repo"];
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }

  private matchRepoOverride(section: string): string | null {
    const raw = section.match(/^\s*(?:stagepost-)?(?:repo|project)\s*:\s*(.+)$/im)?.[1]?.trim();
    return raw ? raw : null;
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

  private hasFlowHint(section: string): boolean {
    return /^\s*(?:stagepost-)?(?:stage|flow)\s*:\s*\S+/im.test(section);
  }

  refresh(): void {
    for (const widget of Array.from(this.widgets)) widget.render();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const preview = view?.previewMode as unknown as { rerender?: (full: boolean) => void } | undefined;
    preview?.rerender?.(true);
  }

  async loadSettings(): Promise<void> {
    const stored: unknown = await this.loadData();
    const data = (stored && typeof stored === "object" ? stored : {}) as Partial<StagepostSettings>;
    this.settings = {
      scratchRoot:
        typeof data.scratchRoot === "string" && data.scratchRoot.trim()
          ? data.scratchRoot
          : DEFAULT_SETTINGS.scratchRoot,
      projectRoots:
        typeof data.projectRoots === "string" ? data.projectRoots : DEFAULT_SETTINGS.projectRoots,
      autoDetectHeadings:
        typeof data.autoDetectHeadings === "boolean"
          ? data.autoDetectHeadings
          : DEFAULT_SETTINGS.autoDetectHeadings,
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  projectAliases(): Map<string, string> {
    const aliases = new Map<string, string>();
    for (const line of (this.settings.projectRoots || "").split(/\r?\n/)) {
      const match = line.match(/^\s*([^=]+?)\s*=\s*(.+)$/);
      if (match) aliases.set(match[1].trim().toLowerCase(), match[2].trim());
    }
    return aliases;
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

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: "Scratch root",
        desc: "Used when a task does not name a repo. Absolute path, or a path relative to the vault. `~` is not expanded.",
        control: {
          type: "text",
          key: "scratchRoot",
          placeholder: ".scratch",
          defaultValue: DEFAULT_SETTINGS.scratchRoot,
        },
      },
      {
        name: "Project roots",
        desc: "Aliases, one per line: `name = path`. A task section then says `repo: name`; raw paths work too.",
        control: {
          type: "textarea",
          key: "projectRoots",
          placeholder: "bjsmz = C:/Users/me/IdeaProjects/bjsmz/.scratch",
          defaultValue: DEFAULT_SETTINGS.projectRoots,
        },
      },
      {
        name: "Auto-detect under headings",
        desc: "Render a trail under any heading whose text matches a feature folder, or whose section contains `feature: <name>`.",
        control: {
          type: "toggle",
          key: "autoDetectHeadings",
          defaultValue: DEFAULT_SETTINGS.autoDetectHeadings,
        },
      },
      {
        name: "Refresh now",
        desc: "Re-read the scratch directories and repaint open notes.",
        action: () => this.plugin.refresh(),
      },
    ];
  }

  getControlValue(key: string): unknown {
    return (this.plugin.settings as unknown as Record<string, unknown>)[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    if (!(key in DEFAULT_SETTINGS)) return;
    const settings = this.plugin.settings as unknown as Record<string, unknown>;
    settings[key] = value;
    await this.plugin.saveSettings();
    // Text edits change which folder is read, so the open notes need a repaint.
    if (key !== "autoDetectHeadings") this.plugin.refresh();
  }
}

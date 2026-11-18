import * as vscode from 'vscode';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import type { HandoffService } from '../handoff/Handoff';
import type { ProjectStore } from '../projects/ProjectStore';
import type { SessionIndex } from '../claude/SessionIndex';
import { forkTitle, type ForkSource, type ManagedSession } from '../sessions/ManagedSession';
import type { SessionManager } from '../sessions/SessionManager';
import { getCurrentBranch } from '../git/gitCli';
import { Emitter } from '../util/events';
import type { Logger } from '../util/log';
import { folderName } from '../util/paths';
import { CHAT_VIEW_TYPE, ChatPanel, ICON_ONLY_TABS_SETTING } from './ChatPanel';
import { PROPOSED_SCHEME, ProposedContentProvider } from './diffs';
import { mapChatTabs, readTabTag, tabTag, type UnloadedTab } from './unloadedTabs';
import type { SessionHub } from './SessionHub';
import type { HubPersistedSession } from '../shared/protocol';

/** Setting: where "Open here" chats open: the sessions hub, or a tab each. */
export const OPEN_IN_SETTING = 'chat.openIn';

function openInTabs(): boolean {
  return vscode.workspace.getConfiguration('claudeProjects').get<'hub' | 'tab'>(OPEN_IN_SETTING, 'hub') === 'tab';
}

/**
 * Folder of cached chat images as a plain file: URI. globalStorageUri can use
 * VS Code's own vscode-userdata: scheme, which never matches the file: URLs the
 * images are served from, so webviews would refuse them (HTTP 401).
 */
function imageCacheUri(context: vscode.ExtensionContext): vscode.Uri {
  return vscode.Uri.file(join(context.globalStorageUri.fsPath, 'images'));
}

interface PersistedPanelState {
  session?: { key?: string; sessionId?: string; cwd?: string; title?: string; forkFrom?: ForkSource };
}

export interface ChatPanelManagerDeps {
  context: vscode.ExtensionContext;
  log: Logger;
  sessions: SessionManager;
  store: ProjectStore;
  index: SessionIndex;
  handoff: HandoffService;
}

/** Creates, reveals and restores chat tabs; one tab per session. */
export class ChatPanelManager implements vscode.Disposable {
  private readonly panels = new Map<string, ChatPanel>();
  private readonly proposed = new ProposedContentProvider();
  private readonly disposables: vscode.Disposable[] = [];
  private activeKey: string | undefined;
  private hub: SessionHub | undefined;

  private readonly _onDidChangeTabs = new Emitter<void>();
  /** A chat tab was opened or closed. */
  readonly onDidChangeTabs = this._onDidChangeTabs.event;

  constructor(private readonly deps: ChatPanelManagerDeps) {
    this.disposables.push(this.proposed, vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, this.proposed));
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(CHAT_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state: PersistedPanelState | undefined) => this.restore(panel, state),
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => this._onDidChangeTabs.fire()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this._onDidChangeTabs.fire()),
      this._onDidChangeTabs.event(() => {
        this.renumber();
        this.scheduleLoadTabs(500);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration(`claudeProjects.${ICON_ONLY_TABS_SETTING}`)) return;
        this.renumber();
        for (const p of this.panels.values()) p.updateTitle();
        this.scheduleLoadTabs(0);
      }),
    );
  }

  /** Connects the sessions hub (created after the attention service, which needs this manager). */
  setHub(hub: SessionHub): void {
    this.hub = hub;
    this.disposables.push({ dispose: hub.onDidChange(() => this._onDidChangeTabs.fire()).dispose });
  }

  /** Services and actions every chat (tab or hub pane) uses. */
  get chatHost() {
    const { context, log } = this.deps;
    return {
      extensionUri: context.extensionUri,
      imageDir: imageCacheUri(context),
      log,
      proposed: this.proposed,
      openInClaudeExtension: (s: ManagedSession) => this.openInClaudeExtension(s),
      newSession: (cwd: string) => void this.newSession(cwd),
      fork: (s: ManagedSession, itemId: string) => void this.fork(s, itemId),
      moveToHub: (s: ManagedSession) => this.moveToHub(s),
    };
  }

  get imageDir(): vscode.Uri {
    return imageCacheUri(this.deps.context);
  }

  private get host() {
    const { context, log } = this.deps;
    return {
      extensionUri: context.extensionUri,
      imageDir: imageCacheUri(context),
      log,
      proposed: this.proposed,
      openInClaudeExtension: (s: ManagedSession) => this.openInClaudeExtension(s),
      newSession: (cwd: string) => void this.newSession(cwd),
      fork: (s: ManagedSession, itemId: string) => void this.fork(s, itemId),
      moveToHub: (s: ManagedSession) => this.moveToHub(s),
      onActive: (s: ManagedSession) => this.onActive(s),
      onDispose: (p: ChatPanel) => {
        if (this.panels.get(p.session.key) === p) {
          this.panels.delete(p.session.key);
          this._onDidChangeTabs.fire();
        }
      },
    };
  }

  get activeSession(): ManagedSession | undefined {
    const key = this.activeKey;
    const p = key ? this.panels.get(key) : undefined;
    return p?.panel.active ? p.session : this.hub?.activeSession;
  }

  /** The session has a chat open in this window: its own tab, or in the hub. */
  hasPanel(key: string): boolean {
    return this.panels.has(key) || !!this.hub?.has(key);
  }

  /** Closes a session's chat: its tab, or its place in the hub. */
  closeTab(key: string): void {
    this.panels.get(key)?.panel.dispose();
    this.hub?.close([key]);
  }

  private mapTabs(): { unloaded: UnloadedTab[]; numbers: Map<ChatPanel, number | undefined> } {
    const groups = vscode.window.tabGroups.all.map((g) => ({
      viewColumn: g.viewColumn,
      tabs: g.tabs.map((t) => ({ label: t.label, viewType: t.input instanceof vscode.TabInputWebview ? t.input.viewType : undefined })),
    }));
    const panels = [...this.panels.values()];
    const map = mapChatTabs(groups, panels.map((p) => ({ tag: p.tag })), CHAT_VIEW_TYPE);
    return { unloaded: map.unloaded, numbers: new Map(panels.map((p, i) => [p, map.panelNumbers[i]])) };
  }

  /** Chat tabs restored from the last session that VS Code hasn't loaded yet (it does on first show). */
  unloadedTabs(): UnloadedTab[] {
    return this.mapTabs().unloaded;
  }

  /** Number shown on a session's tab (0, 1, 2… left to right) in icon-only mode. */
  tabNumber(key: string): number | undefined {
    return this.panels.get(key)?.number;
  }

  /** Tabs are numbered in icon-only mode, where the number is all a tab shows. */
  get numberingOn(): boolean {
    return vscode.workspace.getConfiguration('claudeProjects').get<boolean>(ICON_ONLY_TABS_SETTING, false);
  }

  /**
   * A tag no open tab or panel uses. A restored panel keeps the tag its tab already
   * shows, so it is matched to its tab right away.
   */
  private newTag(keep?: string): string {
    const used = new Set([...this.panels.values()].map((p) => p.tag));
    if (keep && !used.has(keep)) return keep;
    for (const g of vscode.window.tabGroups.all) for (const t of g.tabs) {
      const tag = readTabTag(t.label);
      if (tag) used.add(tag);
    }
    for (;;) {
      const tag = tabTag(Math.floor(Math.random() * 0x1000000));
      if (!used.has(tag)) return tag;
    }
  }

  /** Gives each chat tab its number (its title in icon-only mode). */
  private renumber(): void {
    const on = this.numberingOn;
    const { numbers } = this.mapTabs();
    // A tab VS Code hasn't reported yet keeps its number until the next tab event.
    for (const [p, n] of numbers) p.setNumber(on ? (n ?? p.number) : undefined);
  }

  private unloadedTab(key: string): { info: UnloadedTab; tab: vscode.Tab } | undefined {
    const info = this.unloadedTabs().find((t) => t.key === key);
    const tab = info && vscode.window.tabGroups.all.find((g) => g.viewColumn === info.viewColumn)?.tabs[info.index];
    return info && tab ? { info, tab } : undefined;
  }

  async closeUnloadedTab(key: string): Promise<void> {
    const t = this.unloadedTab(key);
    if (t) await vscode.window.tabGroups.close(t.tab, true);
  }

  /** Shows an unloaded tab, which makes VS Code load it. */
  async showUnloadedTab(key: string): Promise<void> {
    const t = this.unloadedTab(key);
    if (!t) return;
    await focusGroup(t.info.viewColumn);
    await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', t.info.index);
  }

  private loadTimer: ReturnType<typeof setTimeout> | undefined;
  private loadingTabs = false;
  private attachCount = 0;
  /** Tabs that didn't load when shown (`column:index:label`), so they aren't retried in a loop. */
  private readonly failedLoads = new Set<string>();

  /** Soon loads chat tabs VS Code restored but hasn't loaded, so they get their name and number. */
  scheduleLoadTabs(delayMs: number): void {
    if (!this.numberingOn || this.loadingTabs) return;
    if (!this.unloadedTabs().some((t) => !this.failedLoads.has(`${t.viewColumn}:${t.index}:${t.label}`))) return;
    clearTimeout(this.loadTimer);
    this.loadTimer = setTimeout(() => void this.loadUnloadedTabs(), delayMs);
  }

  /**
   * VS Code only loads a restored webview tab when it is shown, so until then it has
   * no session, no up-to-date title and no number. Shows each one briefly, then goes
   * back to the tab that was active in each group and to the group that had focus.
   */
  async loadUnloadedTabs(): Promise<void> {
    if (this.loadingTabs) return;
    this.loadingTabs = true;
    try {
      const startColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
      const todo = this.unloadedTabs().filter((t) => !this.failedLoads.has(`${t.viewColumn}:${t.index}:${t.label}`));
      if (!todo.length) return;
      this.deps.log.info(`loading ${todo.length} restored chat tab(s)`);
      for (const column of [...new Set(todo.map((t) => t.viewColumn))]) {
        const group = () => vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
        const active = group()?.activeTab;
        await focusGroup(column);
        // Last first: a tab that can't be restored closes itself, which shifts the ones after it.
        for (const t of todo.filter((x) => x.viewColumn === column).sort((a, b) => b.index - a.index)) {
          const before = this.attachCount;
          const tabCount = group()?.tabs.length ?? 0;
          await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', t.index);
          const loaded = await waitUntil(() => this.attachCount > before || (group()?.tabs.length ?? 0) !== tabCount, 3000);
          if (!loaded) this.failedLoads.add(`${t.viewColumn}:${t.index}:${t.label}`);
        }
        const back = active ? group()?.tabs.indexOf(active) ?? -1 : -1;
        if (back >= 0) await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', back);
      }
      await focusGroup(startColumn);
    } catch (err) {
      this.deps.log.warn(`loading restored chat tabs failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.loadingTabs = false;
    }
  }

  /**
   * Shows a session's chat: its tab when it has one, otherwise in the sessions
   * hub (or a new tab when chats are set to open in tabs).
   */
  show(session: ManagedSession, opts: { preserveFocus?: boolean } = {}): { scrollTo(itemId: string): void } {
    const existing = this.panels.get(session.key);
    if (existing) {
      existing.reveal(opts.preserveFocus);
      return existing;
    }
    if (this.hub && !openInTabs()) {
      const hub = this.hub;
      hub.show(session, opts);
      return { scrollTo: (itemId) => hub.scrollTo(session, itemId) };
    }
    return this.showInTab(session, opts);
  }

  /** Moves a session from the hub to its own tab (or reveals its tab). */
  popOut(session: ManagedSession): ChatPanel {
    this.hub?.close([session.key]);
    return this.showInTab(session);
  }

  /** Moves a session's chat from its tab into the hub. */
  moveToHub(session: ManagedSession): void {
    if (!this.hub) return;
    this.panels.get(session.key)?.dispose();
    this.hub.show(session);
  }

  /** Opens the hub (it may be empty). */
  showHub(): void {
    this.hub?.reveal();
  }

  /** Shows a session in its own tab (creating the tab if needed). */
  showInTab(session: ManagedSession, opts: { preserveFocus?: boolean; viewColumn?: vscode.ViewColumn } = {}): ChatPanel {
    const existing = this.panels.get(session.key);
    if (existing) {
      existing.reveal(opts.preserveFocus);
      return existing;
    }
    // Tagged from the start, so the new tab is matched to this panel as soon as VS Code reports it.
    const tag = this.newTag();
    const panel = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      session.title + tag,
      { viewColumn: opts.viewColumn ?? vscode.ViewColumn.Active, preserveFocus: opts.preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true,
        // Set here, not only later: the folders a webview may load files from (bundle + cached images).
        localResourceRoots: [vscode.Uri.joinPath(this.deps.context.extensionUri, 'dist', 'webview'), imageCacheUri(this.deps.context)],
      },
    );
    return this.attach(panel, session, tag);
  }

  private attach(panel: vscode.WebviewPanel, session: ManagedSession, tag: string): ChatPanel {
    const cp = new ChatPanel(panel, session, this.host, tag);
    this.panels.set(session.key, cp);
    this.attachCount++;
    this._onDidChangeTabs.fire();
    return cp;
  }

  private async restore(panel: vscode.WebviewPanel, state: PersistedPanelState | undefined): Promise<void> {
    const s = state?.session;
    const session = s ? await this.restoreSession(s) : undefined;
    if (!session || this.panels.has(session.key) || this.hub?.has(session.key)) {
      panel.dispose();
      return;
    }
    this.attach(panel, session, this.newTag(readTabTag(panel.title)));
  }

  /** Reopens a session saved by a chat tab or the hub; undefined when its folder is gone. */
  async restoreSession(s: NonNullable<PersistedPanelState['session']> | HubPersistedSession): Promise<ManagedSession | undefined> {
    if (!s.cwd || !existsSync(s.cwd)) return undefined;
    const project = this.deps.store.findContaining(s.cwd);
    const branch = await getCurrentBranch(s.cwd).catch(() => undefined);
    let session: ManagedSession;
    if (s.sessionId && !('isNew' in s && s.isNew) && !s.forkFrom) {
      session = this.deps.sessions.openExisting({
        sessionId: s.sessionId,
        cwd: s.cwd,
        projectName: project?.name ?? folderName(s.cwd),
        branch,
        isWorktree: !!project && project.path !== s.cwd,
        title: this.deps.index.get(s.sessionId)?.title ?? s.title,
      });
    } else if (s.forkFrom?.sessionId && s.forkFrom.at) {
      session = this.deps.sessions.createNew({ cwd: s.cwd, projectName: project?.name ?? folderName(s.cwd), branch, isWorktree: !!project && project.path !== s.cwd, forkFrom: s.forkFrom, title: s.title });
    } else {
      session = this.deps.sessions.createNew({ cwd: s.cwd, projectName: project?.name ?? folderName(s.cwd), branch, isWorktree: !!project && project.path !== s.cwd });
    }
    return session;
  }

  /** Starts a new session in `cwd` and shows it. */
  async newSession(cwd: string): Promise<ManagedSession> {
    const project = this.deps.store.findContaining(cwd);
    const branch = await getCurrentBranch(cwd).catch(() => undefined);
    const session = this.deps.sessions.createNew({ cwd, projectName: project?.name ?? folderName(cwd), branch, isWorktree: !!project && project.path !== cwd });
    this.show(session);
    return session;
  }

  /**
   * Opens a new chat that continues `source`'s conversation from one of its
   * replies (that reply included). The original session is left untouched.
   */
  fork(source: ManagedSession, itemId: string): ManagedSession | undefined {
    const from = source.forkPoint(itemId);
    if (!from) {
      void vscode.window.showWarningMessage("Can't fork from this message: it isn't saved in the session yet.");
      return undefined;
    }
    const taken = [...this.deps.index.sessionsFor(source.cwd).map((i) => i.title), ...this.deps.sessions.all.map((s) => s.title)];
    const session = this.deps.sessions.createNew({
      cwd: source.cwd,
      projectName: source.projectName,
      branch: source.branch,
      isWorktree: source.isWorktree,
      permissionMode: source.permissionMode,
      model: source.modelValue,
      forkFrom: from,
      title: forkTitle(from.title, taken),
      sharedEnv: [...source.sharedEnvNames],
    });
    // The fork's file will carry its original's name: the fork's own name wins from the start.
    this.deps.index.rememberTitle(session.sessionId, session.title);
    source.noteForkedTo(itemId, session.title);
    this.show(session);
    return session;
  }

  /** Opens an existing session by id in its tab. */
  async openExisting(sessionId: string, cwd: string, title?: string): Promise<ManagedSession> {
    const project = this.deps.store.findContaining(cwd);
    const branch = await getCurrentBranch(cwd).catch(() => undefined);
    const session = this.deps.sessions.openExisting({
      sessionId,
      cwd,
      projectName: project?.name ?? folderName(cwd),
      branch,
      isWorktree: !!project && project.path !== cwd,
      title: title ?? this.deps.index.get(sessionId)?.title,
    });
    this.show(session);
    return session;
  }

  /** Opens a session's chat and scrolls to one of its messages. */
  async revealItem(sessionId: string, cwd: string, itemId: string): Promise<void> {
    const managed = this.deps.sessions.findBySessionId(sessionId) ?? (await this.openExisting(sessionId, cwd));
    this.show(managed).scrollTo(itemId);
  }

  reveal(key: string): boolean {
    const session = this.deps.sessions.get(key);
    if (!session) return false;
    this.show(session);
    return true;
  }

  async openInClaudeExtension(session: ManagedSession): Promise<void> {
    if (session.processAlive) {
      if (session.status === 'running' || session.status === 'waiting') {
        const pick = await vscode.window.showWarningMessage(
          'Claude is working on this session here. Stop it here and continue in the Claude extension?',
          { modal: true },
          'Stop Here and Open There',
        );
        if (pick !== 'Stop Here and Open There') return;
      }
      await session.stopProcess();
    }
    const panel = this.panels.get(session.key);
    await this.deps.handoff.openInClaudeExtension(session.cwd, session.isNew ? undefined : session.sessionId);
    panel?.dispose();
    this.hub?.close([session.key]);
  }

  /** A chat (tab or the hub's focused pane) became the active one. */
  onActive(session: ManagedSession): void {
    this.activeKey = session.key;
    if (!vscode.workspace.getConfiguration('claudeProjects').get<boolean>('followActiveSession', true)) return;
    const project = this.deps.store.findContaining(session.cwd);
    if (project) this.deps.store.select(project.id, session.cwd);
  }

  dispose(): void {
    clearTimeout(this.loadTimer);
    for (const p of [...this.panels.values()]) p.dispose();
    this.panels.clear();
    for (const d of this.disposables) d.dispose();
    this._onDidChangeTabs.dispose();
  }
}

const GROUP_NAMES = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];

async function focusGroup(viewColumn: number): Promise<void> {
  const name = GROUP_NAMES[viewColumn - 1];
  if (name) await vscode.commands.executeCommand(`workbench.action.focus${name}EditorGroup`);
}

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

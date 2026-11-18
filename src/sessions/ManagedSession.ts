import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { ClaudeProcess, type ControlRequestEvent, type ExitEvent } from '../claude/ClaudeProcess';
import { locateTranscript, runCwdFor, scanForTranscript, transcriptPathFor, type TranscriptLocation } from '../claude/paths';
import { parseSessionInfo, readHeadTail } from '../claude/sessionInfo';
import type {
  CanUseToolRequest,
  ContentBlock,
  InitializeResponse,
  ModelInfo,
  PermissionResult,
  PermissionUpdate,
  SdkAssistantMessage,
  SdkMessage,
  SdkRateLimitEvent,
  SdkResultMessage,
  SdkStreamEvent,
  SdkSystemInit,
  SdkUserMessage,
  SlashCommand,
} from '../claude/sdkTypes';
import { loadTranscriptFile } from '../claude/transcript';
import { cliMode } from '../shared/protocol';
import type {
  ChatState,
  CliPermissionMode,
  ChatStatePatch,
  ContextUsageView,
  EffortLevel,
  ElicitationRequestView,
  ExtToChatMessage,
  PromptPreset,
  RemoteControlView,
  SharedEnvView,
  SideThreadView,
  SystemItem,
  RunningAgentView,
  ImageAttachment,
  LimitStopView,
  ModelOption,
  PendingRequestView,
  PermissionMode,
  QuestionView,
  SessionStatus,
  SlashCommandInfo,
  ToolItem,
  UserItem,
} from '../shared/protocol';
import { Emitter, type Event } from '../util/events';
import { errorMessage, type Logger } from '../util/log';
import { ChatBuilder } from './chatBuilder';
import { DENY_MESSAGE, denyWithFeedback, permissionOptions, sanitizeDisplay } from './permissionText';
import { fieldsFromSchema, normalizeElicitation, validateElicitation, type ElicitationValue } from './elicitation';
import { bookmarkFor, resolveBookmarks, toViews, type BookmarkStore, type StoredBookmark } from './bookmarks';
import { MAX_NOTICES, anchorFor, placeNotices, type NoticeStore, type StoredNotice } from './notices';
import { clip, describeToolActivity, prettyModelName } from './toolText';
import { isLimitMessage, parseLimitReset } from './usageLimit';
import { globalEnvPrompt, type GlobalEnv } from './globalEnv';

export interface SessionSettings {
  defaultPermissionMode: PermissionMode;
  defaultModel: string;
  allowBypass: boolean;
  /** Offer the "Yolo auto" mode (auto mode, with every permission prompt answered yes). */
  showYolo: boolean;
  showThinking: boolean;
  /** Effort for new sessions ('' = the model's default). */
  defaultEffort: EffortLevel | '';
  /** Prompt presets shown in the composer. */
  promptPresets: PromptPreset[];
  /** New sessions start with "continue automatically when usage limits reset" on. */
  autoContinue: boolean;
}

const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export function asEffort(v: unknown): EffortLevel | undefined {
  return typeof v === 'string' && (EFFORTS as string[]).includes(v) ? (v as EffortLevel) : undefined;
}

/** What a session needs from the rest of the extension. */
export interface SessionServices {
  log: Logger;
  getCliPath(): Promise<string | undefined>;
  getPathEnv(): Promise<string>;
  settings(): SessionSettings;
  imageSink(img: ImageAttachment): ImageAttachment;
  /** Last known models/commands from any Claude process (shown before this session's process starts). */
  sharedInit: { models?: ModelInfo[]; commands?: SlashCommand[] };
  onInitialized(init: InitializeResponse): void;
  onRateLimit(event: SdkRateLimitEvent): void;
  /** Called when our process wrote to a transcript file (so the session index refreshes titles). */
  onTranscriptActivity(sessionId: string, file: string): void;
  /** Where the session list found a session's transcript, and the folder it runs in. */
  findTranscript?(sessionId: string): { filePath: string; cwd?: string } | undefined;
  /** Persisted message bookmarks. */
  bookmarks: BookmarkStore;
  /** Notices the chat added itself (model, effort, forks), kept per session. */
  notices?: NoticeStore;
  /**
   * The model and effort Claude Code would use in `cwd` (from its settings),
   * asked from a short-lived CLI process; lets the chat show them before the
   * session's own process starts.
   */
  probeDefaults(cwd: string): Promise<ProbedDefaults | undefined>;
  /** Variables from the shared .env file, read each time a Claude process starts. */
  globalEnv?(): GlobalEnv | undefined;
  /** A name the user gave this session (rename, fork) became known. */
  rememberTitle?(sessionId: string, title: string): void;
  /** The name given to a session here, if any (wins over a name in its file). */
  rememberedTitle?(sessionId: string): string | undefined;
  /** Which shared .env variables each chat uses, by session id. */
  sharedEnvChoice?: { load(sessionId: string): string[] | undefined; save(sessionId: string, names: string[]): void };
}

export interface ProbedDefaults {
  model?: string;
  effort?: string | null;
  models?: ModelInfo[];
}

export interface ManagedSessionInit {
  cwd: string;
  /** Existing session to show/resume. Omit for a brand-new session. */
  sessionId?: string;
  projectName: string;
  branch?: string;
  isWorktree?: boolean;
  title?: string;
  permissionMode?: PermissionMode;
  model?: string;
  /** Start as a fork of another session, keeping its conversation up to message `at` (included). */
  forkFrom?: ForkSource;
  /** Shared .env variables to use (a fork takes its original's choice). */
  sharedEnv?: string[];
}

export interface ForkSource {
  sessionId: string;
  /** Transcript uuid of the last message to keep. */
  at: string;
  /** Title of the original session. */
  title: string;
}

interface PendingEntry {
  view: PendingRequestView;
  /** The can_use_tool request (absent for MCP elicitations). */
  raw?: CanUseToolRequest;
}

export type AttentionReason = 'permission' | 'question' | 'plan' | 'input' | 'done' | 'error';

const INITIAL_HISTORY_ITEMS = 400;
const FLUSH_MS = 40;

/**
 * One session opened in this window ("Open here"): its chat history, its
 * Claude process (started on demand) and everything the chat panel shows.
 */
export class ManagedSession {
  readonly key: string;
  sessionId: string;
  /**
   * Folder Claude runs in. It moves when Claude moved the session's transcript
   * (the session entered a git worktree): Claude only finds it from there.
   */
  cwd: string;
  projectName: string;
  branch: string | undefined;
  isWorktree: boolean;
  title: string;
  private titleFromUser = false;

  status: SessionStatus;
  activity: string | undefined;
  turnStartedAt: number | undefined;
  permissionMode: PermissionMode;
  modelValue: string | undefined;
  modelLabel: string | undefined;
  /** Effort in use (reported by Claude Code) or chosen for the next start. */
  effort: EffortLevel | undefined;
  /** Effort to start the process with ('default' = no --effort flag). */
  private effortChoice: EffortLevel | 'default' | undefined;
  private bookmarks: StoredBookmark[] = [];
  /** Notices kept with this session (see StoredNotice). */
  private notices: StoredNotice[] = [];
  /** Side questions (/btw) asked in this chat; kept while the chat is open. */
  private side: SideThreadView = { open: false, entries: [] };
  private resolvedModel: string | undefined;
  private models: ModelOption[] = [];
  private modelInfos: ModelInfo[] = [];
  private commands: SlashCommandInfo[] = [BTW_COMMAND];
  private readonly pending = new Map<string, PendingEntry>();
  contextUsage: ContextUsageView | undefined;
  private contextWindow: number | undefined;
  liveElsewhere: ChatState['liveElsewhere'];
  error: string | undefined;

  /** Send "continue" by itself once a usage limit resets. */
  autoContinue: boolean;
  /** The last turn stopped at a usage limit (cleared by the next message). */
  limitStop: LimitStopView | undefined;
  /** Limit message seen in the current turn. */
  private turnLimit: string | undefined;
  /** Reset time from a "rejected" rate_limit_event in the current turn. */
  private rejectedResetAt: number | undefined;
  private autoTimer: ReturnType<typeof setInterval> | undefined;
  /** "continue"s sent in a row that hit the limit again. */
  private autoAttempts = 0;

  /** The latest turn finished while the user was not looking. */
  unread = false;
  /** Epoch ms of the last status change (for sorting / "since"). */
  statusSince = Date.now();
  /** Epoch ms of the last activity of any kind (idle reaper). */
  lastActivityAt = Date.now();
  /** Text of the last assistant message (for notifications). */
  lastAssistantText: string | undefined;

  private hasTranscript: boolean;
  /** The transcript file, when it isn't where `cwd` says (see `cwd`). */
  private transcriptFile: string | undefined;
  /** Opened as an existing session (it has a transcript somewhere). */
  private readonly opened: boolean;
  private historyLoaded = false;
  private historyLoading: Promise<void> | undefined;
  private historyTruncated = false;
  private wantFullHistory = false;
  private builder: ChatBuilder;
  private proc: ClaudeProcess | undefined;
  private procStarting: Promise<ClaudeProcess | undefined> | undefined;
  private stoppingProc: ClaudeProcess | undefined;
  private queued: string[] = [];
  private forkOnNextStart = false;
  /** Set until this fork has its own transcript (written with the first message). */
  private forkFrom: ForkSource | undefined;
  /** Agent tasks the CLI reported as started and not yet finished (by task id). */
  private readonly agentTasks = new Map<string, { toolUseId?: string; type: string; description?: string; background: boolean }>();
  private agentsKey = '[]';
  /** Shared .env variables chosen for this chat (none unless turned on). */
  private sharedEnvChoice: string[] = [];
  /** Names the running process got; undefined while no process runs. */
  private sharedEnvActive: string[] | undefined;
  /** The choice changed while Claude was busy: restart Claude when it's done. */
  private sharedEnvRestart = false;
  /** Remote Control state while it's on (or turning on). */
  remote: RemoteControlView | undefined;
  private uiPatch: ChatStatePatch = {};
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** Number of chat panels showing this session that are visible. */
  visibleCount = 0;
  /** True when one of those panels is the active editor and the window is focused. */
  focused = false;

  private readonly _onDidChange = new Emitter<void>();
  /** Status, title, pending requests or unread changed (dashboard / tree / badge). */
  readonly onDidChange: Event<void> = this._onDidChange.event;

  private readonly _onUiMessage = new Emitter<ExtToChatMessage>();
  readonly onUiMessage: Event<ExtToChatMessage> = this._onUiMessage.event;

  private readonly _onNeedsAttention = new Emitter<{ reason: AttentionReason; detail?: string }>();
  readonly onNeedsAttention = this._onNeedsAttention.event;

  constructor(
    init: ManagedSessionInit,
    private readonly services: SessionServices,
  ) {
    // An existing session's transcript may sit under a parent folder (Claude `cd`'d
    // into a subfolder, or an old saved tab has the subfolder) or in a worktree's
    // folder (Claude entered a worktree): run Claude where its transcript is.
    const found = init.sessionId ? locateTranscript(init.sessionId, [init.cwd], services.findTranscript?.(init.sessionId)) : undefined;
    this.cwd = found?.cwd ?? init.cwd;
    this.transcriptFile = found?.file;
    this.opened = !!init.sessionId;
    this.projectName = init.projectName;
    this.branch = init.branch === 'HEAD' ? undefined : init.branch;
    this.isWorktree = !!init.isWorktree;
    const settings = services.settings();
    const startMode = init.permissionMode ?? settings.defaultPermissionMode;
    // A hidden Yolo mode isn't picked for new sessions: they start in plain auto.
    this.permissionMode = startMode === 'yolo' && !settings.showYolo && !init.permissionMode ? 'auto' : startMode;
    this.modelValue = init.model ?? (settings.defaultModel || undefined);
    this.effortChoice = settings.defaultEffort || undefined;
    this.effort = settings.defaultEffort || undefined;
    this.autoContinue = settings.autoContinue;
    if (init.sessionId) {
      this.sessionId = init.sessionId;
      this.key = init.sessionId;
      this.hasTranscript = !!found;
      this.status = 'idle';
      this.title = init.title || 'Session';
    } else if (init.forkFrom) {
      // A fork: shows the original conversation up to the fork point; the first
      // message starts Claude on a copy of it under this new id.
      this.forkFrom = init.forkFrom;
      this.sessionId = randomUUID();
      this.key = this.sessionId;
      this.hasTranscript = false;
      this.status = 'new';
      this.title = init.title || forkTitle(init.forkFrom.title, []);
      // Claude copies the original's title into the fork: keep ours (saved into the fork's transcript after each turn).
      this.titleFromUser = true;
    } else {
      this.sessionId = randomUUID();
      this.key = this.sessionId;
      this.hasTranscript = false;
      this.status = 'new';
      this.title = init.title || 'New session';
      this.historyLoaded = true;
    }
    this.builder = new ChatBuilder(services.imageSink);
    this.bookmarks = services.bookmarks.load(this.sessionId);
    this.notices = services.notices?.load(this.sessionId) ?? [];
    this.sharedEnvChoice = init.sharedEnv ?? services.sharedEnvChoice?.load(this.sessionId) ?? [];
    if (init.sharedEnv?.length) services.sharedEnvChoice?.save(this.sessionId, this.sharedEnvChoice);
    this.applySharedInit();
  }

  private get log(): Logger {
    return this.services.log;
  }

  get isNew(): boolean {
    return this.status === 'new';
  }

  /** A fork that hasn't sent its first message yet. */
  get isUnstartedFork(): boolean {
    return !!this.forkFrom && !this.hasTranscript;
  }

  /** Where an unstarted fork comes from (to reopen it after a reload). */
  get unstartedForkSource(): ForkSource | undefined {
    return this.isUnstartedFork ? this.forkFrom : undefined;
  }

  get processAlive(): boolean {
    return !!this.proc?.alive;
  }

  get pid(): number | undefined {
    return this.proc?.alive ? this.proc.pid : undefined;
  }

  /** The running Claude process, if any (used for get_usage). */
  get liveProcess(): ClaudeProcess | undefined {
    return this.proc?.alive && !this.procStarting ? this.proc : undefined;
  }

  get pendingRequests(): PendingRequestView[] {
    return [...this.pending.values()].map((p) => p.view).sort((a, b) => a.createdAt - b.createdAt);
  }

  get transcriptPath(): string {
    return this.transcriptFile ?? transcriptPathFor(this.cwd, this.sessionId);
  }

  /**
   * Finds a session's transcript wherever Claude put it: the folder it was
   * opened in, where the session list saw it, or any project folder.
   */
  private async findTranscript(sessionId: string): Promise<TranscriptLocation | undefined> {
    const found = locateTranscript(sessionId, [this.cwd], this.services.findTranscript?.(sessionId));
    if (found) return found;
    const file = await scanForTranscript(sessionId);
    if (!file) return undefined;
    const ht = await readHeadTail(file);
    const listed = ht ? parseSessionInfo(sessionId, file, ht)?.cwd : undefined;
    return { file, cwd: runCwdFor(file, [listed, this.cwd]) ?? listed ?? this.cwd };
  }

  /**
   * Follows this session's transcript when it's no longer where we last saw it
   * (Claude moves it when the session enters a git worktree). True when found.
   */
  private async followTranscript(): Promise<boolean> {
    if (existsSync(this.transcriptPath)) return true;
    const found = await this.findTranscript(this.sessionId);
    if (!found) return false;
    this.transcriptFile = found.file;
    this.moveTo(found.cwd);
    return true;
  }

  /** Runs Claude in `cwd` from now on (where the transcript it resumes is). */
  private moveTo(cwd: string): void {
    if (cwd === this.cwd) return;
    this.log.info(`session ${this.sessionId}: transcript is under ${cwd}, not ${this.cwd}; running Claude there`);
    const wasWorktree = isWorktreePath(this.cwd);
    this.cwd = cwd;
    if (isWorktreePath(cwd)) this.isWorktree = true;
    else if (wasWorktree) this.isWorktree = false;
    // The branch is the one the transcript records (read with the history).
    this.branch = undefined;
    this.patchUi({ cwd, isWorktree: this.isWorktree, branch: null });
    this._onDidChange.fire();
  }

  /** Name, full input and state of a tool call (pending requests carry the untruncated input). */
  toolInfo(toolUseId: string): { name: string; input: Record<string, unknown>; status?: ToolItem['status']; pending: boolean } | undefined {
    for (const p of this.pending.values()) {
      if (p.raw && p.raw.tool_use_id === toolUseId) return { name: p.raw.tool_name, input: p.raw.input ?? {}, pending: true, status: 'waiting-permission' };
    }
    const item = this.builder.get<ToolItem>(toolUseId);
    if (item?.kind === 'tool') return { name: item.name, input: item.input, status: item.status, pending: false };
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // State for the webview
  // ---------------------------------------------------------------------------

  /** Loads the transcript once; callers during the load wait for the same load. */
  ensureHistory(): Promise<void> {
    if (this.historyLoading) return this.historyLoading;
    if (this.historyLoaded) return Promise.resolve(); // new session: nothing to load
    this.historyLoaded = true;
    this.historyLoading = this.loadHistory();
    return this.historyLoading;
  }

  private async loadHistory(): Promise<void> {
    if (this.forkFrom && !this.hasTranscript) return this.loadForkHistory(this.forkFrom);
    const builder = new ChatBuilder(this.services.imageSink);
    const started = Date.now();
    const info = (await this.followTranscript()) ? await loadTranscriptFile(this.transcriptPath, builder) : undefined;
    if (!info && this.opened) {
      this.log.warn(`no transcript found for ${this.sessionId}`);
      this.builder.addSystem('error', "This session's saved conversation could not be found or read, so its earlier messages can't be shown.");
    }
    if (info) {
      this.hasTranscript = true;
      placeNotices(builder, this.notices);
      // Keep anything that happened while we were loading.
      for (const it of this.builder.items) builder.upsert(it);
      this.builder = builder;
      // Tools with no result while no Claude process runs this session anywhere:
      // the turn was cut off (VS Code reloaded or Claude exited). Don't show them as running.
      if (!this.proc?.alive && !this.liveElsewhere && builder.settleOpenTools('interrupted') > 0) {
        builder.addSystem('warning', 'Claude stopped before finishing this turn (VS Code reloaded or Claude exited). Send a message, like "continue", to pick it up.', 'interrupted');
      }
      // setTitle tells the tab and the Projects view, not just the chat's header.
      // A name given here wins over the file's (a fork's file carries its original's name).
      const given = this.services.rememberedTitle?.(this.sessionId);
      if (given) this.setTitle(given, true);
      else if (info.customTitle) this.setTitle(info.customTitle, true);
      else if (info.aiTitle) this.setTitle(info.aiTitle, false);
      // Claude records "HEAD" when the folder isn't a git repo (or is detached): not a branch name.
      if (info.gitBranch && info.gitBranch !== 'HEAD' && !this.branch) this.branch = info.gitBranch;
      if (builder.lastModel) this.setResolvedModel(builder.lastModel);
      this.limitFromHistory();
      if (info.effort && !this.effort) this.effort = asEffort(info.effort);
      this.updateContextUsage();
      this.log.info(`loaded ${builder.size} items for ${this.sessionId} in ${Date.now() - started} ms`);
    }
    this.syncBookmarks();
    this.builder.clearChanges();
  }

  getState(): ChatState {
    const settings = this.services.settings();
    const snap = this.builder.snapshot(this.wantFullHistory ? undefined : INITIAL_HISTORY_ITEMS);
    this.historyTruncated = snap.truncated;
    this.builder.clearChanges();
    return {
      key: this.key,
      sessionId: this.hasTranscript || this.proc ? this.sessionId : undefined,
      cwd: this.cwd,
      projectName: this.projectName,
      branch: this.branch,
      isWorktree: this.isWorktree,
      title: this.title,
      status: this.status,
      activity: this.activity,
      turnStartedAt: this.turnStartedAt,
      modelLabel: this.modelLabel,
      modelValue: this.modelValue,
      effort: this.effort,
      availableEfforts: this.availableEfforts(),
      permissionMode: this.permissionMode,
      availableModes: this.availableModes(),
      availableModels: this.models,
      slashCommands: this.commands,
      items: snap.items,
      pending: this.pendingRequests,
      bookmarks: toViews(this.bookmarks),
      promptPresets: settings.promptPresets,
      todos: this.builder.todos,
      contextUsage: this.contextUsage,
      forkFrom: this.hasTranscript ? undefined : this.forkFrom,
      agents: this.runningAgents(),
      sharedEnv: this.sharedEnvView(),
      remote: this.remote,
      autoContinue: this.autoContinue,
      limit: this.limitStop,
      liveElsewhere: this.liveElsewhere,
      error: this.error,
      historyTruncated: snap.truncated,
      allowBypass: settings.allowBypass,
      canAttachImages: true,
      side: this.side,
    };
  }

  loadFullHistory(): void {
    this.wantFullHistory = true;
    this._onUiMessage.fire({ type: 'state', state: this.getState() });
  }

  private availableModes(): PermissionMode[] {
    const { allowBypass, showYolo } = this.services.settings();
    const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto'];
    if (showYolo || this.permissionMode === 'yolo') modes.push('yolo');
    if (allowBypass || this.permissionMode === 'bypassPermissions') modes.push('bypassPermissions');
    return modes;
  }

  /** A mode the CLI reported. Plain "auto" doesn't end Yolo auto: the CLI runs in auto for it. */
  private adoptCliMode(mode: CliPermissionMode): void {
    if (mode === cliMode(this.permissionMode)) return;
    this.permissionMode = mode;
    this.patchUi({ permissionMode: mode, availableModes: this.availableModes() });
  }

  private patchUi(patch: ChatStatePatch): void {
    Object.assign(this.uiPatch, patch);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.disposed) return;
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** Sends pending item changes and field patches to the webview. */
  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.syncAgents();
    const changes = this.builder.takeChanges();
    if (changes.removed.length) this._onUiMessage.fire({ type: 'remove-items', ids: changes.removed });
    if (changes.upserts.length) this._onUiMessage.fire({ type: 'items', items: changes.upserts });
    for (const d of changes.deltas) this._onUiMessage.fire({ type: 'delta', id: d.id, field: d.field, text: d.text });
    if (Object.keys(this.uiPatch).length) {
      // JSON drops undefined values, so cleared fields are sent as null.
      const patch: ChatStatePatch = {};
      for (const [k, v] of Object.entries(this.uiPatch)) (patch as Record<string, unknown>)[k] = v === undefined ? null : v;
      this.uiPatch = {};
      this._onUiMessage.fire({ type: 'patch', patch });
    }
  }

  /**
   * Agents running now: Agent/Task tool calls still in progress plus agent tasks
   * the CLI reported as started (background ones keep running after the turn).
   */
  runningAgents(): RunningAgentView[] {
    const out: RunningAgentView[] = [];
    const seen = new Set<string>();
    for (const t of this.agentTasks.values()) {
      const item = t.toolUseId ? this.builder.get<ToolItem>(t.toolUseId) : undefined;
      if (t.toolUseId) seen.add(t.toolUseId);
      out.push({ type: t.type, description: t.description, itemId: item ? topLevelId(this.builder, item.id) : undefined, background: t.background });
    }
    if (this.status === 'running' || this.status === 'waiting') {
      for (const it of this.builder.items) {
        if (it.kind !== 'tool' || (it.name !== 'Agent' && it.name !== 'Task') || seen.has(it.id)) continue;
        if (it.status !== 'running' && it.status !== 'pending') continue;
        const type = typeof it.input.subagent_type === 'string' && it.input.subagent_type ? it.input.subagent_type : 'general-purpose';
        const description = typeof it.input.description === 'string' ? it.input.description : undefined;
        out.push({ type, description, itemId: topLevelId(this.builder, it.id) });
      }
    }
    return out;
  }

  private syncAgents(): void {
    const agents = this.runningAgents();
    const key = JSON.stringify(agents);
    if (key === this.agentsKey) return;
    this.agentsKey = key;
    this.patchUi({ agents });
    this._onDidChange.fire();
  }

  private setStatus(status: SessionStatus, activity?: string): void {
    const changed = status !== this.status;
    if (changed) {
      this.status = status;
      this.statusSince = Date.now();
    }
    if (status === 'running' && !this.turnStartedAt) this.turnStartedAt = Date.now();
    if (status === 'idle' || status === 'new' || status === 'error') this.turnStartedAt = undefined;
    if (activity !== undefined || status !== 'running') this.activity = status === 'running' || status === 'starting' ? activity ?? this.activity : undefined;
    this.patchUi({ status: this.status, activity: this.activity, turnStartedAt: this.turnStartedAt, error: this.error });
    if (changed) this._onDidChange.fire();
  }

  private setActivity(activity: string | undefined): void {
    if (activity === this.activity) return;
    this.activity = activity;
    this.patchUi({ activity });
    this._onDidChange.fire();
  }

  // ---------------------------------------------------------------------------
  // Commands from the panel / dashboard
  // ---------------------------------------------------------------------------

  async send(text: string, images: ImageAttachment[] = []): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && !images.length) return;
    const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (btw && !images.length) {
      const question = btw[1]?.trim();
      if (question) await this.askSide(question);
      else this.setSideOpen(true);
      return;
    }
    await this.ensureHistory();
    this.lastActivityAt = Date.now();
    this.unread = false;
    this.error = undefined;
    this.clearLimitStop();
    const uuid = randomUUID();
    const busy = this.status === 'running' || this.status === 'waiting' || this.status === 'starting';
    const command = trimmed.startsWith('/') ? trimmed.slice(1).split(/\s+/)[0] : undefined;
    const item: UserItem = { kind: 'user', id: uuid, text: trimmed, timestamp: Date.now(), queued: busy || undefined, command };
    if (images.length) item.images = images.map(this.services.imageSink);
    this.builder.upsert(item);
    if (busy) this.queued.push(uuid);
    if (this.isNew && this.title === 'New session') this.setTitle(clip(trimmed || 'Image', 60), false);
    if (!busy) this.setStatus('starting', 'Starting Claude');
    this.flush();

    const proc = await this.ensureProcess();
    if (!proc) return;
    const content: string | ContentBlock[] = images.length
      ? [...images.map((img) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: img.mediaType, data: img.data } })), { type: 'text' as const, text: trimmed || 'See the attached image.' }]
      : trimmed;
    const ok = proc.sendUserMessage({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.sessionId, uuid });
    if (!ok) {
      this.fail('Could not send the message: Claude stopped accepting input.');
      return;
    }
    if (!busy || this.status === 'idle' || this.status === 'starting') this.setStatus('running', 'Thinking');
  }

  // ---------------------------------------------------------------------------
  // Continue automatically after a usage limit
  // ---------------------------------------------------------------------------

  /** How long after the reset time "continue" is sent, and how often the clock is checked. */
  static autoContinueTiming = { afterResetMs: 60_000, checkEveryMs: 20_000, retryMs: 10 * 60_000, unknownResetMs: 30 * 60_000, maxAttempts: 5 };

  setAutoContinue(on: boolean): void {
    if (on === this.autoContinue) return;
    this.autoContinue = on;
    if (this.limitStop) {
      if (on) this.armAutoContinue();
      else {
        this.stopAutoTimer();
        this.limitStop = { ...this.limitStop, continueAt: undefined };
      }
    }
    this.patchUi({ autoContinue: on, limit: this.limitStop });
    this._onDidChange.fire();
  }

  // ---------------------------------------------------------------------------
  // Side questions (/btw)
  // ---------------------------------------------------------------------------

  /**
   * Asks Claude a side question about the conversation: answered without
   * tools, and neither the question nor the answer joins the conversation.
   * Earlier side questions of this chat go along so follow-ups make sense.
   */
  async askSide(question: string): Promise<void> {
    const q = question.trim();
    if (!q) return;
    if (this.side.entries.some((e) => e.pending)) return;
    const id = randomUUID();
    const history = this.side.entries.filter((e) => e.answer).map((e) => ({ question: e.question, response: e.answer! }));
    this.setSide({ open: true, entries: [...this.side.entries, { id, question: q, pending: true }] });
    this.lastActivityAt = Date.now();
    const answer = (patch: Partial<SideThreadView['entries'][number]>) =>
      this.setSide({ ...this.side, entries: this.side.entries.map((e) => (e.id === id ? { ...e, pending: undefined, ...patch } : e)) });
    if (this.isNew && !this.proc) {
      answer({ error: 'Send a message first: a side question is about the conversation so far.' });
      return;
    }
    await this.ensureHistory();
    const proc = await this.ensureProcess();
    if (!proc) {
      answer({ error: this.error ?? 'Claude could not be started.' });
      return;
    }
    try {
      const r = await proc.request<{ response?: string | null; refusal_fallback?: { fallback_model?: string } }>(
        { subtype: 'side_question', question: q, ...(history.length ? { history } : {}) },
        SIDE_QUESTION_TIMEOUT_MS,
      );
      if (typeof r.response !== 'string' || !r.response.trim()) answer({ error: "Claude didn't answer this one." });
      else answer({ answer: r.response, notice: r.refusal_fallback?.fallback_model ? `Answered by ${prettyModelName(r.refusal_fallback.fallback_model)}` : undefined });
    } catch (err) {
      answer({ error: errorMessage(err) });
    }
  }

  setSideOpen(open: boolean): void {
    if (this.side.open === open) return;
    this.setSide({ ...this.side, open });
  }

  /** Forgets the side questions (one that is being answered stays). */
  clearSide(): void {
    this.setSide({ ...this.side, entries: this.side.entries.filter((e) => e.pending) });
  }

  private setSide(side: SideThreadView): void {
    this.side = side;
    this.patchUi({ side });
    this.flush();
  }

  /** Adds a notice that stays with the session (shown again when it's reopened). */
  private keepNotice(level: SystemItem['level'], text: string, tag: SystemItem['tag']): void {
    const after = anchorFor(this.builder.items, new Set(this.notices.map((n) => n.id)));
    this.recordNotice(this.builder.addSystem(level, text, tag), after);
  }

  private recordNotice(item: SystemItem, after: string | undefined): void {
    const notice: StoredNotice = { id: item.id, level: item.level, text: item.text, tag: item.tag, after, at: item.timestamp ?? Date.now() };
    this.notices = [...this.notices.filter((n) => n.id !== item.id), notice].slice(-MAX_NOTICES);
    this.services.notices?.save(this.sessionId, this.notices);
  }

  /** A fork was made from one of this session's replies: say so under that reply. */
  noteForkedTo(itemId: string, title: string): void {
    if (this.builder.indexOf(itemId) < 0) return;
    const item: SystemItem = { kind: 'system', id: `forked-to:${randomUUID()}`, level: 'info', text: `Forked to "${clip(title, 60)}"`, tag: 'forked', timestamp: Date.now() };
    this.recordNotice(item, itemId);
    placeNotices(this.builder, this.notices);
    // Inserted mid-conversation: the panel needs the whole list again.
    this._onUiMessage.fire({ type: 'state', state: this.getState() });
  }

  /** Where a fork would start from a reply: its transcript uuid, if the reply is in the main conversation. */
  forkPoint(itemId: string): ForkSource | undefined {
    const item = this.builder.get(itemId);
    if (!item || item.kind !== 'text' || item.parentToolUseId || item.streaming || !item.uuid) return undefined;
    // The fork copies this session's transcript (or, for a fork that hasn't started, its original's).
    if (this.hasTranscript) return { sessionId: this.sessionId, at: item.uuid, title: this.title };
    if (this.forkFrom) return { sessionId: this.forkFrom.sessionId, at: item.uuid, title: this.forkFrom.title };
    return undefined;
  }

  /** Re-creates a waiting auto-continue after VS Code restarted. */
  restoreLimitStop(limit: LimitStopView): void {
    if (this.status === 'running' || this.status === 'starting' || this.status === 'waiting') return;
    this.autoContinue = true;
    this.limitStop = { message: limit.message, resetsAt: limit.resetsAt };
    this.armAutoContinue();
    this.patchUi({ autoContinue: true, limit: this.limitStop });
    this._onDidChange.fire();
  }

  /**
   * Writes the name the user gave this session (rename, fork) at the end of
   * its transcript, the record /rename writes. Done after every turn, the way
   * Claude re-writes its own title, so the name stays where session lists
   * (ours, the Claude extension's, claude --resume) look for it.
   */
  private async saveCustomTitle(): Promise<void> {
    if (!(await this.followTranscript())) return;
    const path = this.transcriptPath;
    try {
      await appendFile(path, JSON.stringify({ type: 'custom-title', customTitle: this.title, sessionId: this.sessionId }) + '\n');
      this.services.rememberTitle?.(this.sessionId, this.title);
      this.services.onTranscriptActivity(this.sessionId, path);
    } catch (err) {
      this.log.warn(`could not save the session name: ${errorMessage(err)}`);
    }
  }

  /** The original conversation up to the fork point, shown until the fork has its own transcript. */
  private async loadForkHistory(fork: ForkSource): Promise<void> {
    const builder = new ChatBuilder(this.services.imageSink);
    // Claude copies the original to start the fork, so the fork runs where the original's transcript is.
    const original = await this.findTranscript(fork.sessionId);
    if (original) this.moveTo(original.cwd);
    const info = original ? await loadTranscriptFile(original.file, builder) : undefined;
    if (!info) {
      this.builder.addSystem('error', 'The original session could not be read, so this fork starts empty.');
      this.flush();
      return;
    }
    const items = builder.items;
    const cut = items.findIndex((i) => i.kind === 'text' && i.uuid === fork.at);
    if (cut >= 0) {
      const keptTools = new Set(items.slice(0, cut + 1).filter((i) => i.kind === 'tool').map((i) => i.id));
      builder.retain((item, i) => i <= cut || (!!(item as { parentToolUseId?: string }).parentToolUseId && keptTools.has((item as { parentToolUseId?: string }).parentToolUseId!)));
    } else {
      this.log.warn(`fork point ${fork.at} not found in ${fork.sessionId}`);
    }
    // Nothing is running in a fork that hasn't started yet.
    builder.settleOpenTools('interrupted');
    const forked = builder.addSystem('info', `Forked from "${clip(fork.title, 60)}" at this reply. Your next message continues from here in a new session; the original stays as it was.`, 'forked', 'forked-from');
    this.recordNotice(forked, cut >= 0 ? items[cut].id : undefined);
    placeNotices(builder, this.notices);
    for (const it of this.builder.items) builder.upsert(it);
    this.builder = builder;
    if (info.gitBranch && info.gitBranch !== 'HEAD' && !this.branch) this.branch = info.gitBranch;
    if (builder.lastModel) this.setResolvedModel(builder.lastModel);
    if (info.effort && !this.effort) this.effort = asEffort(info.effort);
    this.updateContextUsage();
    this.syncBookmarks();
    this.builder.clearChanges();
  }

  /** A chat that last stopped at a usage limit that hasn't reset yet shows the limit notice again. */
  private limitFromHistory(): void {
    if (this.limitStop || this.proc?.alive || this.liveElsewhere) return;
    const items = this.builder.items;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'system' || it.kind === 'turn-end' || it.kind === 'thinking') continue;
      if (it.kind !== 'text' || ('parentToolUseId' in it && it.parentToolUseId) || !isLimitMessage(it.text)) return;
      let written = Date.now();
      try {
        written = statSync(this.transcriptPath).mtimeMs;
      } catch {
        // no file: use now
      }
      const resetsAt = parseLimitReset(it.text, written);
      if (resetsAt === undefined || resetsAt <= Date.now()) return;
      this.limitStop = { message: it.text.trim(), resetsAt };
      if (this.autoContinue) this.armAutoContinue();
      return;
    }
  }

  private onLimitStop(message: string): void {
    const now = Date.now();
    let resetsAt = this.rejectedResetAt ?? parseLimitReset(message, now);
    // Still limited right after a "continue": the reset time we had was too early.
    if (resetsAt !== undefined && resetsAt <= now) resetsAt = undefined;
    this.limitStop = { message, resetsAt };
    if (this.autoContinue) this.armAutoContinue();
    this.patchUi({ limit: this.limitStop });
    this._onDidChange.fire();
  }

  private armAutoContinue(): void {
    if (!this.limitStop) return;
    const t = ManagedSession.autoContinueTiming;
    const now = Date.now();
    if (this.autoAttempts >= t.maxAttempts) {
      this.builder.addSystem('warning', `Still at the usage limit after ${t.maxAttempts} automatic tries, so Claude won't continue by itself. Send a message when you're ready.`);
      this.flush();
      this.autoContinue = false;
      this.limitStop = { ...this.limitStop, continueAt: undefined };
      this.patchUi({ autoContinue: false });
      return;
    }
    const continueAt = this.limitStop.resetsAt !== undefined ? this.limitStop.resetsAt + t.afterResetMs : now + (this.autoAttempts ? t.retryMs : t.unknownResetMs);
    this.limitStop = { ...this.limitStop, continueAt };
    this.stopAutoTimer();
    // Checking the wall clock (rather than one long timer) keeps the time right across sleep.
    this.autoTimer = setInterval(() => this.checkAutoContinue(), t.checkEveryMs);
    this.checkAutoContinue();
  }

  private checkAutoContinue(): void {
    const at = this.limitStop?.continueAt;
    if (at === undefined || !this.autoContinue) return this.stopAutoTimer();
    if (Date.now() < at) return;
    this.stopAutoTimer();
    if (this.status === 'running' || this.status === 'starting' || this.status === 'waiting' || this.pending.size) {
      this.clearLimitStop();
      return;
    }
    this.autoAttempts++;
    this.log.info(`usage limit reset: continuing ${this.sessionId} (try ${this.autoAttempts})`);
    this.builder.addSystem('info', 'Usage limit reset · continuing automatically', 'auto-continue');
    void this.send('continue');
  }

  /** Forgets a usage-limit stop and cancels its auto-continue (the user closed the session). */
  dismissLimitStop(): void {
    this.clearLimitStop();
  }

  private clearLimitStop(): void {
    this.stopAutoTimer();
    if (!this.limitStop) return;
    this.limitStop = undefined;
    this.patchUi({ limit: undefined });
    this._onDidChange.fire();
  }

  private stopAutoTimer(): void {
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.autoTimer = undefined;
  }

  /**
   * Remote Control: lets this chat be continued from claude.ai or the Claude
   * app while its Claude process runs here. Starts the process if needed.
   */
  async setRemoteControl(on: boolean): Promise<void> {
    if (!on) {
      const proc = this.proc;
      const wasOn = this.remote?.state === 'on';
      this.setRemote(undefined);
      if (wasOn && proc?.alive) await proc.remoteControl(false).catch((err) => this.log.warn(`turning off Remote Control failed: ${errorMessage(err)}`));
      if (wasOn) {
        this.builder.addSystem('info', 'Remote Control is off.');
        this.flush();
      }
      await this.applySharedEnvIfIdle();
      return;
    }
    if (this.remote?.state === 'on' || this.remote?.state === 'connecting') return;
    this.setRemote({ state: 'connecting' });
    const proc = await this.ensureProcess();
    if (!proc) {
      this.setRemote({ state: 'error', error: this.error ?? 'Claude could not start.' });
      return;
    }
    try {
      const r = await proc.remoteControl(true);
      if (this.proc !== proc) return;
      this.setRemote({ state: 'on', url: r.session_url ?? r.connect_url });
      this.builder.addSystem('info', 'Remote Control is on: continue this chat from claude.ai or the Claude app. It stays on while this chat is open here.');
      this.flush();
    } catch (err) {
      this.setRemote({ state: 'error', error: errorMessage(err) });
    }
  }

  // ---------------------------------------------------------------------------
  // Shared .env, per chat
  // ---------------------------------------------------------------------------

  get sharedEnvNames(): readonly string[] {
    return this.sharedEnvChoice;
  }

  sharedEnvView(): SharedEnvView {
    const available = Object.keys(this.services.globalEnv?.()?.vars ?? {}).sort();
    return {
      available,
      enabled: this.sharedEnvChoice.filter((n) => available.includes(n)),
      active: this.proc?.alive ? this.sharedEnvActive : undefined,
      pending: this.sharedEnvRestart || undefined,
    };
  }

  /** The shared .env was edited: show its current names. A running Claude keeps what it started with. */
  refreshSharedEnv(): void {
    this.patchUi({ sharedEnv: this.sharedEnvView() });
    this.flush();
  }

  /**
   * Chooses the shared .env variables this chat gets. Claude only reads its
   * environment when it starts, so a running Claude is restarted (the
   * conversation continues): right away when idle, otherwise once it's done.
   */
  async setSharedEnv(names: string[]): Promise<void> {
    this.sharedEnvChoice = [...new Set(names)].sort();
    this.services.sharedEnvChoice?.save(this.sessionId, this.sharedEnvChoice);
    const active = this.sharedEnvActive;
    const same = !!active && active.length === this.sharedEnvChoice.length && active.every((n, i) => n === this.sharedEnvChoice[i]);
    this.sharedEnvRestart = !!this.proc?.alive && !same;
    this.patchUi({ sharedEnv: this.sharedEnvView() });
    this.flush();
    await this.applySharedEnvIfIdle();
  }

  /** Restarts Claude for a changed shared .env choice once nothing would be lost by it. */
  private async applySharedEnvIfIdle(): Promise<void> {
    if (!this.sharedEnvRestart || !this.proc?.alive) return;
    const busy = this.status === 'running' || this.status === 'waiting' || this.status === 'starting' || this.pending.size > 0 || this.agentTasks.size > 0 || !!this.remote || !!this.procStarting;
    if (busy) return;
    this.log.info(`restarting Claude for ${this.sessionId}: shared .env changed`);
    await this.stopProcess();
  }

  private setRemote(remote: RemoteControlView | undefined): void {
    this.remote = remote;
    this.patchUi({ remote });
    this._onDidChange.fire();
  }

  async interrupt(): Promise<void> {
    this.lastActivityAt = Date.now();
    if (!this.proc?.alive) return;
    try {
      await this.proc.interrupt();
    } catch (err) {
      this.log.warn(`interrupt failed: ${errorMessage(err)}`);
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (mode === this.permissionMode) return;
    const prev = this.permissionMode;
    this.permissionMode = mode;
    this.patchUi({ permissionMode: mode, availableModes: this.availableModes() });
    if (mode === 'yolo') this.approvePendingPermissions();
    // Auto and Yolo auto are the same mode for the CLI.
    if (cliMode(mode) !== cliMode(prev) && this.proc?.alive && !this.procStarting) {
      try {
        await this.proc.setPermissionMode(cliMode(mode));
      } catch (err) {
        this.permissionMode = prev;
        this.patchUi({ permissionMode: prev, availableModes: this.availableModes() });
        this.builder.addSystem('error', `Could not switch mode: ${errorMessage(err)}`);
        this.flush();
      }
    }
    this.flush();
  }

  async setModel(model: string): Promise<void> {
    const value = model || undefined;
    this.modelValue = value;
    this.canonicalizeModelValue();
    this.modelLabel = this.labelFor(value) ?? this.modelLabel;
    this.patchUi({ modelValue: this.modelValue, modelLabel: this.modelLabel, availableEfforts: this.availableEfforts() });
    if (this.proc?.alive && !this.procStarting) {
      try {
        await this.proc.setModel(value ?? 'default');
        await this.syncSettings();
        this.keepNotice('info', `Model set to ${this.modelLabel ?? value ?? 'default'}`, 'model');
        this.flush();
      } catch (err) {
        this.builder.addSystem('error', `Could not switch model: ${errorMessage(err)}`);
        this.flush();
      }
    }
  }

  /**
   * Shows the model and effort the session will start with (before its own
   * process runs). Choices the user already made in this chat are kept.
   */
  async loadDefaults(): Promise<void> {
    if (this.proc || this.disposed) return;
    const d = await this.services.probeDefaults(this.cwd).catch(() => undefined);
    if (!d || this.proc || this.disposed) return;
    if (d.models?.length && !this.modelInfos.length) this.setModels(d.models, false);
    if (!this.modelValue && d.model) this.setResolvedModel(d.model);
    else if (this.modelValue) {
      this.modelLabel = this.labelFor(this.modelValue);
      this.canonicalizeModelValue();
    }
    if (this.effortChoice === undefined && !this.effort) this.effort = d.effort === null ? undefined : asEffort(d.effort);
    this.patchUi({ availableModels: this.models, modelValue: this.modelValue, modelLabel: this.modelLabel, effort: this.effort ?? null, availableEfforts: this.availableEfforts() });
    this.flush();
  }

  /** Settings changed: refresh what the panel shows from them. */
  settingsChanged(): void {
    const settings = this.services.settings();
    this.patchUi({ promptPresets: settings.promptPresets, allowBypass: settings.allowBypass, availableModes: this.availableModes(), sharedEnv: this.sharedEnvView() });
    this.flush();
  }

  /** Changes the reasoning effort ('default' = the model's default). Applies from the next request. */
  async setEffort(effort: EffortLevel | 'default'): Promise<void> {
    this.effortChoice = effort;
    const prev = this.effort;
    this.effort = effort === 'default' ? undefined : effort;
    this.patchUi({ effort: this.effort });
    if (this.proc?.alive && !this.procStarting) {
      try {
        await this.proc.request({ subtype: 'apply_flag_settings', settings: { effortLevel: effort === 'default' ? null : effort } }, 15_000);
        await this.syncSettings();
        this.keepNotice('info', `Effort set to ${this.effort ? EFFORT_NAMES[this.effort] : 'the model default'}`, 'model');
      } catch (err) {
        this.effort = prev;
        this.patchUi({ effort: prev });
        this.builder.addSystem('error', `Could not change effort: ${errorMessage(err)}`);
      }
      this.flush();
    }
  }

  /** Reads the model and effort Claude Code actually applies (after org caps and model downgrades). */
  private async syncSettings(): Promise<void> {
    const proc = this.proc;
    if (!proc?.alive) return;
    try {
      const res = await proc.request<{ applied?: { model?: string; effort?: string | null } }>({ subtype: 'get_settings' }, 10_000);
      const applied = res.applied;
      if (!applied) return;
      if (applied.model && applied.model !== this.resolvedModel) this.setResolvedModel(applied.model);
      const effort = applied.effort === null ? undefined : asEffort(applied.effort);
      if (effort !== this.effort) {
        this.effort = effort;
        this.patchUi({ effort });
      }
    } catch {
      // Older CLIs without get_settings: keep what we have.
    }
  }

  /**
   * The model-list entry for a value: an alias ("opus") or a full model id
   * ("claude-opus-5-5", as people often put in settings), matched to the alias
   * that resolves to it.
   */
  private modelInfoFor(value: string | undefined): ModelInfo | undefined {
    if (!value) return undefined;
    return (
      this.modelInfos.find((m) => m.value === value) ??
      this.modelInfos.find((m) => m.value !== 'default' && m.resolvedModel === value) ??
      this.modelInfos.find((m) => m.resolvedModel === value)
    );
  }

  /** Use the list's own value for the chosen model, so the picker can tick it. */
  private canonicalizeModelValue(): void {
    const info = this.modelInfoFor(this.modelValue);
    if (info && info.value !== this.modelValue) this.modelValue = info.value;
  }

  private labelFor(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const info = this.modelInfoFor(value);
    return info && !/^Default\b/.test(info.displayName) ? info.displayName.replace(/\s*\(recommended\)\s*/i, '') : prettyModelName(info?.resolvedModel ?? value);
  }

  private currentModelInfo(): ModelInfo | undefined {
    return (
      this.modelInfoFor(this.modelValue) ??
      (this.resolvedModel ? this.modelInfos.find((m) => m.value !== 'default' && m.resolvedModel === this.resolvedModel) ?? this.modelInfos.find((m) => m.resolvedModel === this.resolvedModel) : undefined)
    );
  }

  private availableEfforts(): EffortLevel[] {
    const info = this.currentModelInfo();
    const levels = (info?.supportedEffortLevels ?? []).map(asEffort).filter((e): e is EffortLevel => !!e);
    if (!info && this.modelInfos.length === 0) return [];
    return levels;
  }

  // ---------------------------------------------------------------------------
  // Bookmarks
  // ---------------------------------------------------------------------------

  toggleBookmark(itemId: string): void {
    const i = this.bookmarks.findIndex((b) => b.itemId === itemId);
    if (i >= 0) {
      this.bookmarks = this.bookmarks.filter((_, j) => j !== i);
    } else {
      const item = this.builder.get(itemId);
      const b = item ? bookmarkFor(item, this.cwd) : undefined;
      if (!b) return;
      this.bookmarks = [...this.bookmarks, b];
    }
    this.services.bookmarks.save(this.sessionId, this.bookmarks);
    this.patchUi({ bookmarks: toViews(this.bookmarks) });
    this.flush();
  }

  get bookmarkCount(): number {
    return this.bookmarks.length;
  }

  /** Re-attaches stored bookmarks to the loaded items (ids can change across reloads). */
  private syncBookmarks(): void {
    const { list, changed } = resolveBookmarks(this.bookmarks, this.builder.items);
    if (!changed) return;
    this.bookmarks = list;
    this.services.bookmarks.save(this.sessionId, list);
    this.patchUi({ bookmarks: toViews(list) });
  }

  /** Answer an MCP server's request for input (elicitation). */
  respondElicitation(requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, ElicitationValue>): string | undefined {
    const entry = this.pending.get(requestId);
    if (!entry || entry.view.kind !== 'elicitation' || !this.proc) return undefined;
    const view = entry.view;
    let payload: Record<string, unknown> = { action };
    if (action === 'accept' && view.mode === 'form') {
      const values = content ?? {};
      const errors = validateElicitation(view.fields, values);
      const first = Object.keys(errors)[0];
      if (first) return `${view.fields.find((f) => f.name === first)?.label ?? first}: ${errors[first]}`;
      payload = { action, content: normalizeElicitation(view.fields, values) };
    }
    this.proc.respond(requestId, payload);
    const verb = action === 'accept' ? (view.mode === 'url' ? 'Opened the link for' : 'Answered') : action === 'decline' ? 'Declined' : 'Dismissed';
    this.builder.addSystem('info', `${verb} ${view.title ?? view.serverName}'s request`);
    this.resolvePending(requestId);
    return undefined;
  }

  /** Answer a permission request. optionId: 'allow' | 'allow-always' | 'deny'. */
  respondPermission(requestId: string, optionId: string, feedback?: string): void {
    const entry = this.pending.get(requestId);
    if (!entry || entry.view.kind !== 'permission' || !entry.raw || !this.proc) return;
    const raw = entry.raw;
    let result: PermissionResult;
    if (optionId === 'deny') {
      const fb = feedback?.trim();
      result = { behavior: 'deny', message: fb ? denyWithFeedback(fb) : DENY_MESSAGE, interrupt: !fb, toolUseID: raw.tool_use_id, decisionClassification: 'user_reject' };
      this.builder.setToolStatus(raw.tool_use_id, 'denied');
    } else {
      const always = optionId === 'allow-always';
      const updatedPermissions = always ? raw.permission_suggestions : undefined;
      result = { behavior: 'allow', updatedInput: raw.input, updatedPermissions, toolUseID: raw.tool_use_id, decisionClassification: always ? 'user_permanent' : 'user_temporary' };
      this.builder.setToolStatus(raw.tool_use_id, 'running');
      const mode = updatedPermissions?.find((u) => u.type === 'setMode')?.mode;
      if (mode) this.adoptCliMode(mode);
    }
    this.proc.respond(requestId, result as unknown as Record<string, unknown>);
    this.resolvePending(requestId);
  }

  respondQuestion(requestId: string, answers: Record<string, string>, cancelled?: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry || entry.view.kind !== 'question' || !entry.raw || !this.proc) return;
    const raw = entry.raw;
    const result: PermissionResult = cancelled
      ? { behavior: 'deny', message: 'The user declined to answer the questions.', interrupt: true, toolUseID: raw.tool_use_id }
      : { behavior: 'allow', updatedInput: { ...raw.input, answers }, toolUseID: raw.tool_use_id };
    this.builder.setToolStatus(raw.tool_use_id, cancelled ? 'denied' : 'running');
    this.proc.respond(requestId, result as unknown as Record<string, unknown>);
    this.resolvePending(requestId);
  }

  respondPlan(requestId: string, decision: 'accept-auto' | 'accept-manual' | 'reject', feedback?: string): void {
    const entry = this.pending.get(requestId);
    if (!entry || entry.view.kind !== 'plan' || !entry.raw || !this.proc) return;
    const raw = entry.raw;
    const proc = this.proc;
    if (decision === 'reject') {
      const fb = feedback?.trim();
      const result: PermissionResult = {
        behavior: 'deny',
        message: fb ? `The user doesn't want to proceed with this plan yet. Keep planning. The user said:\n${fb}` : 'The user rejected the plan. Stay in plan mode and wait for the user to tell you how to proceed.',
        interrupt: !fb,
        toolUseID: raw.tool_use_id,
        decisionClassification: 'user_reject',
      };
      this.builder.setToolStatus(raw.tool_use_id, 'denied');
      proc.respond(requestId, result as unknown as Record<string, unknown>);
    } else {
      const mode: PermissionMode = decision === 'accept-auto' ? 'acceptEdits' : 'default';
      const updatedPermissions: PermissionUpdate[] = [{ type: 'setMode', mode, destination: 'session' }];
      const result: PermissionResult = { behavior: 'allow', updatedInput: raw.input, updatedPermissions, toolUseID: raw.tool_use_id, decisionClassification: 'user_temporary' };
      this.builder.setToolStatus(raw.tool_use_id, 'running');
      proc.respond(requestId, result as unknown as Record<string, unknown>);
      this.permissionMode = mode;
      this.patchUi({ permissionMode: mode });
      // Older CLIs ignore setMode in the answer; make sure plan mode is left.
      setTimeout(() => {
        if (proc.alive) proc.setPermissionMode(mode).catch(() => {});
      }, 300);
    }
    this.resolvePending(requestId);
  }

  private resolvePending(requestId: string): void {
    this.pending.delete(requestId);
    this.lastActivityAt = Date.now();
    this.patchUi({ pending: this.pendingRequests });
    // An MCP request can arrive outside a turn; only resume "running" if a turn was going.
    if (this.pending.size === 0 && this.status === 'waiting') this.setStatus(this.turnStartedAt ? 'running' : 'idle', this.turnStartedAt ? 'Working' : undefined);
    this.flush();
    this._onDidChange.fire();
  }

  /** The user looked at the latest output. */
  markSeen(): void {
    if (!this.unread) return;
    this.unread = false;
    this._onDidChange.fire();
  }

  setTitle(title: string, fromUser: boolean): void {
    if (!title || (this.titleFromUser && !fromUser)) return;
    if (fromUser) {
      this.titleFromUser = true;
      if (this.hasTranscript) this.services.rememberTitle?.(this.sessionId, title);
    }
    if (title === this.title) return;
    // A running Claude saves the name itself (and stops re-saving an older one).
    if (fromUser && this.proc?.alive && !this.procStarting) void this.proc.renameSession(title, this.sessionId).catch((err) => this.log.debug(`rename_session failed: ${errorMessage(err)}`));
    this.title = title;
    this.patchUi({ title });
    this._onDidChange.fire();
  }

  setLiveElsewhere(info: ChatState['liveElsewhere']): void {
    const same = JSON.stringify(info) === JSON.stringify(this.liveElsewhere);
    if (same) return;
    this.liveElsewhere = info;
    this.patchUi({ liveElsewhere: info });
    this._onDidChange.fire();
  }

  setBranch(branch: string | undefined): void {
    if (branch === 'HEAD') branch = undefined;
    if (branch === this.branch) return;
    this.branch = branch;
    this.patchUi({ branch });
  }

  async restart(): Promise<void> {
    this.error = undefined;
    await this.stopProcess();
    this.setStatus(this.hasTranscript ? 'idle' : 'new');
    this.flush();
  }

  // ---------------------------------------------------------------------------
  // Process lifecycle
  // ---------------------------------------------------------------------------

  /** Starts the Claude process if needed. Resolves undefined when it could not start. */
  ensureProcess(): Promise<ClaudeProcess | undefined> {
    if (this.proc?.alive) return Promise.resolve(this.proc);
    if (this.procStarting) return this.procStarting;
    this.procStarting = this.startProcess().finally(() => {
      this.procStarting = undefined;
    });
    return this.procStarting;
  }

  private async startProcess(): Promise<ClaudeProcess | undefined> {
    const cliPath = await this.services.getCliPath();
    if (!cliPath) {
      this.fail('Claude Code CLI not found. Install it (https://claude.com/claude-code) or set "claudeProjects.claudePath".');
      return undefined;
    }
    // Claude finds the session (or a fork's original) only from the folder its transcript is in.
    if (this.hasTranscript || this.opened) {
      if (await this.followTranscript()) this.hasTranscript = true;
    } else if (this.forkFrom) {
      const original = await this.findTranscript(this.forkFrom.sessionId);
      if (original) this.moveTo(original.cwd);
    }
    const settings = this.services.settings();
    const fork = this.forkOnNextStart && this.hasTranscript;
    this.forkOnNextStart = false;
    // A fork that hasn't started: resume the original as a copy, cut at the fork point, under our id.
    const forkStart = !this.hasTranscript ? this.forkFrom : undefined;
    // Shared variables: in the environment, names (never values) told to Claude, and the
    // commands that would dump the whole environment blocked.
    const file = this.services.globalEnv?.();
    const sharedVars: Record<string, string> = {};
    for (const n of this.sharedEnvChoice) if (file && n in file.vars) sharedVars[n] = file.vars[n];
    const sharedNames = Object.keys(sharedVars).sort();
    this.sharedEnvActive = sharedNames;
    this.sharedEnvRestart = false;
    const proc = new ClaudeProcess({
      cliPath,
      cwd: this.cwd,
      resume: forkStart ? forkStart.sessionId : this.hasTranscript ? this.sessionId : undefined,
      sessionId: this.hasTranscript ? undefined : this.sessionId,
      forkSession: fork || !!forkStart,
      resumeSessionAt: forkStart?.at,
      permissionMode: cliMode(this.permissionMode),
      model: this.modelValue,
      effort: this.effortChoice && this.effortChoice !== 'default' ? this.effortChoice : undefined,
      allowDangerouslySkipPermissions: settings.allowBypass || this.permissionMode === 'bypassPermissions',
      thinkingDisplay: settings.showThinking ? 'summarized' : undefined,
      pathEnv: await this.services.getPathEnv(),
      extraEnv: sharedNames.length ? sharedVars : undefined,
      extraArgs: sharedNames.length ? ['--append-system-prompt', globalEnvPrompt(sharedNames), '--disallowed-tools', 'Bash(printenv)', 'Bash(printenv:*)', 'Bash(env)'] : undefined,
      log: this.log,
    });
    proc.onMessage((m) => this.onMessage(proc, m));
    proc.onControlRequest((r) => this.onControlRequest(proc, r));
    proc.onControlCancel((id) => this.onControlCancel(id));
    proc.onExit((e) => this.onExit(proc, e));
    try {
      proc.start();
    } catch (err) {
      this.fail(`Could not start Claude: ${errorMessage(err)}`);
      return undefined;
    }
    this.proc = proc;
    this.patchUi({ sharedEnv: this.sharedEnvView() });
    try {
      const init = await proc.initialize();
      this.onInitialized(init);
      // Claude may carry another name (a fork inherits its original's): give it ours.
      if (this.titleFromUser && this.title) await proc.renameSession(this.title, this.sessionId).catch((err) => this.log.debug(`rename_session failed: ${errorMessage(err)}`));
      await this.syncSettings();
      this.flush();
      if (fork) {
        this.keepNotice('info', 'This session was open somewhere else, so it continues here as a copy.', 'forked');
        this.flush();
      }
      return proc;
    } catch (err) {
      if (!proc.alive) return undefined; // onExit reports the error
      this.log.warn(`initialize failed: ${errorMessage(err)}`);
      return proc; // still usable without the extra info
    }
  }

  private onInitialized(init: InitializeResponse): void {
    this.services.onInitialized(init);
    if (init.models?.length) this.setModels(init.models);
    if (init.commands?.length) this.setCommands(init.commands);
    if (init.current_permission_mode) this.adoptCliMode(init.current_permission_mode);
    this.flush();
  }

  private applySharedInit(): void {
    const s = this.services.sharedInit;
    if (s.models?.length) this.setModels(s.models, false);
    if (s.commands?.length) this.setCommands(s.commands, false);
  }

  private setModels(models: ModelInfo[], patch = true): void {
    this.modelInfos = models;
    this.models = models.map((m) => ({
      value: m.value,
      displayName: m.displayName,
      description: m.description,
      efforts: (m.supportedEffortLevels ?? []).map(asEffort).filter((e): e is EffortLevel => !!e),
    }));
    if (this.resolvedModel) this.setResolvedModel(this.resolvedModel);
    else if (this.modelValue) this.modelLabel = this.labelFor(this.modelValue);
    this.canonicalizeModelValue();
    if (patch) this.patchUi({ availableModels: this.models, modelLabel: this.modelLabel, modelValue: this.modelValue, availableEfforts: this.availableEfforts() });
  }

  private setCommands(commands: SlashCommand[], patch = true): void {
    this.commands = commands.map((c) => ({ name: c.name.replace(/^\//, ''), description: c.description, argumentHint: c.argumentHint }));
    // Answered here (side panel), so offered even when Claude doesn't list it.
    if (!this.commands.some((c) => c.name === 'btw')) this.commands.push(BTW_COMMAND);
    if (patch) this.patchUi({ slashCommands: this.commands });
  }

  private setResolvedModel(model: string): void {
    this.resolvedModel = model;
    const info = this.modelInfos.find((m) => m.resolvedModel === model) ?? this.modelInfos.find((m) => m.value === model);
    this.modelLabel = info ? info.displayName.replace(/\s*\(recommended\)\s*/i, '').replace(/^Default\s*$/, prettyModelName(model)) : prettyModelName(model);
    if (info?.displayName.startsWith('Default')) this.modelLabel = prettyModelName(model);
    // Tick the matching entry in the model picker (prefer the named alias over "default").
    if (!this.modelValue) {
      const match = this.modelInfos.find((m) => m.value !== 'default' && m.resolvedModel === model) ?? this.modelInfos.find((m) => m.resolvedModel === model);
      if (match) this.modelValue = match.value;
    }
    this.patchUi({ modelLabel: this.modelLabel, modelValue: this.modelValue, availableEfforts: this.availableEfforts() });
  }

  private onExit(proc: ClaudeProcess, e: ExitEvent): void {
    if (this.proc !== proc) return;
    this.proc = undefined;
    const intentional = this.stoppingProc === proc;
    this.stoppingProc = undefined;
    const hadPending = this.pending.size > 0;
    this.pending.clear();
    this.agentTasks.clear(); // its agents ended with it
    this.sharedEnvActive = undefined;
    this.sharedEnvRestart = false;
    this.patchUi({ sharedEnv: this.sharedEnvView() });
    if (this.remote) {
      const wasOn = this.remote.state === 'on';
      this.remote = undefined;
      this.patchUi({ remote: undefined });
      if (wasOn) this.builder.addSystem('info', 'Remote Control ended because Claude stopped. Turn it on again from the header.');
    }
    this.builder.endStreaming();
    const wasBusy = this.status === 'running' || this.status === 'waiting' || this.status === 'starting';
    if (wasBusy) this.builder.settleOpenTools('interrupted');
    for (const id of this.queued) this.builder.patch<UserItem>(id, { queued: undefined });
    this.queued = [];
    if (hadPending) this.patchUi({ pending: [] });
    if (!intentional && (wasBusy || e.spawnError || (e.code !== 0 && e.code !== null))) {
      const detail = e.spawnError ?? lastMeaningfulLine(e.stderrTail) ?? `exit code ${e.code ?? e.signal}`;
      this.fail(`Claude stopped unexpectedly: ${detail}`);
      return;
    }
    if (this.status !== 'new') this.setStatus(this.hasTranscript ? 'idle' : 'new');
    this.flush();
  }

  private fail(message: string): void {
    this.error = message;
    this.builder.endStreaming();
    this.setStatus('error');
    this.flush();
    this._onNeedsAttention.fire({ reason: 'error', detail: message });
  }

  /** Stops the Claude process (the session stays and resumes on the next message). */
  async stopProcess(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.stoppingProc = proc;
    await proc.close(2000);
  }

  /** Continue as a fork next time (used when the session is live elsewhere). */
  forkNextStart(): void {
    this.forkOnNextStart = true;
  }

  // ---------------------------------------------------------------------------
  // Frames from the CLI
  // ---------------------------------------------------------------------------

  private onMessage(proc: ClaudeProcess, m: SdkMessage): void {
    if (this.proc !== proc) return;
    this.lastActivityAt = Date.now();
    switch (m.type) {
      case 'system':
        this.onSystem(m as SystemFrame);
        break;
      case 'stream_event': {
        const se = m as SdkStreamEvent;
        this.consumeQueued((m as { user_message_uuids?: string[] }).user_message_uuids);
        this.builder.streamEvent(se.event, se.parent_tool_use_id);
        if (!se.parent_tool_use_id) {
          const cb = se.event.content_block as { type?: string; name?: string } | undefined;
          if (se.event.type === 'content_block_start' && cb) {
            if (cb.type === 'thinking') this.setActivity('Thinking');
            else if (cb.type === 'text') this.setActivity('Writing');
            else if (cb.type === 'tool_use' && cb.name) this.setActivity(describeToolActivity(cb.name, undefined, this.cwd));
          }
        }
        this.scheduleFlush();
        break;
      }
      case 'assistant': {
        const am = m as SdkAssistantMessage;
        this.consumeQueued(am.user_message_uuids);
        this.builder.addAssistant(am.message, am.parent_tool_use_id, undefined, (am as { uuid?: string }).uuid);
        if (!am.parent_tool_use_id) {
          const blocks = Array.isArray(am.message.content) ? am.message.content : [];
          for (const b of blocks) {
            if (b.type === 'tool_use') this.setActivity(describeToolActivity((b as { name: string }).name, (b as { input: Record<string, unknown> }).input, this.cwd));
            if (b.type === 'text' && (b as { text: string }).text.trim()) this.lastAssistantText = (b as { text: string }).text;
          }
          const text = blocks.map((b) => (b.type === 'text' ? (b as { text: string }).text : '')).join('').trim();
          if (text && (isLimitMessage(text) || ((am as { error?: string }).error === 'rate_limit' && this.rejectedResetAt))) this.turnLimit = text;
          if (am.message.model && am.message.model !== '<synthetic>' && am.message.model !== this.resolvedModel) this.setResolvedModel(am.message.model);
          this.updateContextUsage();
          if (blocks.some((b) => b.type === 'tool_use' && (b as { name: string }).name === 'TodoWrite')) this.patchUi({ todos: this.builder.todos });
        }
        this.scheduleFlush();
        break;
      }
      case 'user': {
        const um = m as SdkUserMessage;
        this.builder.addUser(um.message, { uuid: um.uuid, parentToolUseId: um.parent_tool_use_id, toolUseResult: um.tool_use_result, timestamp: um.timestamp ? Date.parse(um.timestamp) : undefined });
        if (!um.parent_tool_use_id && this.status === 'running') this.setActivity('Thinking');
        this.scheduleFlush();
        break;
      }
      case 'result': {
        const r = m as SdkResultMessage;
        this.builder.endStreaming();
        const interrupted = r.subtype === 'error_during_execution' && !(r.errors?.length);
        const errorText = r.is_error && !interrupted ? (r.errors?.join('\n') || r.result || 'The turn ended with an error.') : undefined;
        this.builder.addTurnEnd({ durationMs: r.duration_ms, isError: !!errorText, errorText });
        if (this.titleFromUser) void this.saveCustomTitle();
        const limitText = this.turnLimit ?? (errorText && isLimitMessage(errorText) ? errorText : undefined);
        if (limitText) this.onLimitStop(limitText);
        else if (!interrupted) this.autoAttempts = 0;
        this.turnLimit = undefined;
        this.rejectedResetAt = undefined;
        const model = this.resolvedModel ? r.modelUsage?.[this.resolvedModel] : undefined;
        if (model?.contextWindow) this.contextWindow = model.contextWindow;
        this.updateContextUsage();
        this.flush();
        this.services.onTranscriptActivity(this.sessionId, this.transcriptPath);
        break;
      }
      case 'rate_limit_event': {
        const info = (m as SdkRateLimitEvent).rate_limit_info;
        if (info?.status === 'rejected' && typeof info.resetsAt === 'number') this.rejectedResetAt = info.resetsAt * 1000;
        this.services.onRateLimit(m as SdkRateLimitEvent);
        break;
      }
      default:
        break;
    }
  }

  private onSystem(m: SystemFrame): void {
    switch (m.subtype) {
      case 'init': {
        if (m.session_id && m.session_id !== this.sessionId) {
          this.log.info(`session ${this.sessionId} continues as ${m.session_id}`);
          this.sessionId = m.session_id;
          this.transcriptFile = undefined;
          if (this.bookmarks.length) this.services.bookmarks.save(m.session_id, this.bookmarks);
          if (this.notices.length) this.services.notices?.save(m.session_id, this.notices);
          if (this.sharedEnvChoice.length) this.services.sharedEnvChoice?.save(m.session_id, this.sharedEnvChoice);
          this.patchUi({ sessionId: m.session_id });
          this._onDidChange.fire();
        }
        if (!this.hasTranscript) {
          this.hasTranscript = true;
          this.patchUi({ sessionId: this.sessionId, forkFrom: undefined });
        }
        if (m.model) this.setResolvedModel(m.model);
        if (m.permissionMode) this.adoptCliMode(m.permissionMode);
        if (Array.isArray(m.slash_commands) && m.slash_commands.length) {
          const known = new Map(this.commands.map((c) => [c.name, c]));
          const merged = m.slash_commands.map((n) => known.get(n.replace(/^\//, '')) ?? { name: n.replace(/^\//, '') });
          if (!merged.some((c) => c.name === 'btw')) merged.push(BTW_COMMAND);
          this.commands = merged;
          this.patchUi({ slashCommands: merged });
        }
        break;
      }
      case 'session_state_changed': {
        const state = m.state as string;
        if (state === 'running') {
          if (this.pending.size === 0) this.setStatus('running');
        } else if (state === 'requires_action') {
          // In Yolo auto a permission prompt is answered at once: don't flash "waiting" for it.
          if (this.permissionMode !== 'yolo' || this.pending.size > 0) this.setStatus('waiting');
        } else if (state === 'idle') {
          this.onTurnIdle();
        }
        break;
      }
      case 'status': {
        if (m.permissionMode) this.adoptCliMode(m.permissionMode as CliPermissionMode);
        if (m.status === 'compacting') this.setActivity('Compacting the conversation');
        if (m.compact_result === 'failed') this.builder.addSystem('error', `Compaction failed${m.compact_error ? `: ${String(m.compact_error)}` : ''}`);
        break;
      }
      case 'compact_boundary': {
        this.builder.addSystem('info', 'Conversation compacted', 'compact');
        const post = (m.compact_metadata as { post_tokens?: unknown } | undefined)?.post_tokens;
        this.builder.noteCompaction(post);
        if (this.builder.lastUsage) this.updateContextUsage();
        else void this.refreshContextUsage();
        this.scheduleFlush();
        break;
      }
      case 'api_retry': {
        const attempt = typeof m.attempt === 'number' ? m.attempt : undefined;
        const max = typeof m.max_retries === 'number' ? m.max_retries : undefined;
        const delay = typeof m.retry_delay_ms === 'number' ? Math.round(m.retry_delay_ms / 1000) : undefined;
        this.builder.addRetry(`API error, retrying${delay !== undefined ? ` in ${delay}s` : ''}${attempt ? ` (attempt ${attempt}${max ? `/${max}` : ''})` : ''}`);
        this.scheduleFlush();
        break;
      }
      case 'local_command_output': {
        const content = typeof m.content === 'string' ? m.content : typeof m.output === 'string' ? m.output : undefined;
        if (content) this.builder.addSystem('info', sanitizeDisplay(content)!.trim(), 'command-output');
        this.scheduleFlush();
        break;
      }
      case 'informational':
      case 'notification': {
        const text = typeof m.content === 'string' ? m.content : typeof m.message === 'string' ? m.message : typeof m.text === 'string' ? m.text : undefined;
        if (text) this.builder.addSystem('info', sanitizeDisplay(text)!);
        this.scheduleFlush();
        break;
      }
      case 'model_refusal_fallback': {
        const text = typeof m.content === 'string' ? m.content : 'The model declined; retrying with a fallback model.';
        this.builder.addSystem('warning', text);
        this.scheduleFlush();
        break;
      }
      case 'task_started': {
        const taskId = typeof m.task_id === 'string' ? m.task_id : undefined;
        const type = typeof m.subagent_type === 'string' && m.subagent_type ? m.subagent_type : typeof m.task_type === 'string' && /agent/i.test(m.task_type) ? 'agent' : undefined;
        if (taskId && type) {
          this.agentTasks.set(taskId, {
            toolUseId: typeof m.tool_use_id === 'string' ? m.tool_use_id : undefined,
            type,
            description: typeof m.description === 'string' ? m.description : undefined,
            background: m.is_backgrounded === true,
          });
          this.scheduleFlush();
        }
        break;
      }
      case 'task_updated': {
        const patch = m.patch as { status?: string } | undefined;
        if (typeof m.task_id === 'string' && patch?.status && TASK_DONE.has(patch.status) && this.agentTasks.delete(m.task_id)) this.scheduleFlush();
        break;
      }
      case 'task_notification': {
        if (typeof m.task_id === 'string' && this.agentTasks.delete(m.task_id)) {
          this.scheduleFlush();
          void this.applySharedEnvIfIdle();
        }
        const summary = typeof m.summary === 'string' ? m.summary : undefined;
        // Agents run in the foreground already show their result on their tool row.
        const shownAsTool = typeof m.tool_use_id === 'string' && !!this.builder.get(m.tool_use_id);
        if (summary && !shownAsTool) this.builder.addSystem('info', `Background task: ${summary}`);
        this.scheduleFlush();
        break;
      }
      case 'commands_changed': {
        if (Array.isArray(m.commands)) this.setCommands(m.commands as SlashCommand[]);
        break;
      }
      default:
        break;
    }
  }

  private onTurnIdle(): void {
    this.builder.endStreaming();
    for (const id of this.queued) this.builder.patch<UserItem>(id, { queued: undefined });
    this.queued = [];
    // Tools still "running" when the turn is over were cut short.
    for (const it of this.builder.items) {
      if (it.kind === 'tool' && !it.parentToolUseId && (it.status === 'running' || it.status === 'pending' || it.status === 'waiting-permission')) {
        this.builder.patch<ToolItem>(it.id, { status: 'interrupted' });
      }
    }
    const wasWorking = this.status === 'running' || this.status === 'waiting';
    this.setStatus('idle');
    this.flush();
    void this.applySharedEnvIfIdle();
    if (wasWorking) {
      if (!this.focused) this.unread = true;
      this._onDidChange.fire();
      this._onNeedsAttention.fire({ reason: 'done', detail: this.lastAssistantText ? clip(this.lastAssistantText, 140) : undefined });
    }
  }

  /** Queued messages Claude has picked up move from the bottom into the conversation. */
  private consumeQueued(uuids: string[] | undefined): void {
    if (!uuids?.length || !this.queued.length) return;
    for (const id of uuids) {
      const i = this.queued.indexOf(id);
      if (i < 0) continue;
      this.queued.splice(i, 1);
      this.builder.patch<UserItem>(id, { queued: undefined });
      this.builder.moveToEnd(id);
    }
  }

  /** Asks Claude how full the context is (after a compaction that didn't say). */
  private async refreshContextUsage(): Promise<void> {
    const proc = this.liveProcess;
    if (!proc) return;
    try {
      const r = await proc.request<{ totalTokens?: number; maxTokens?: number }>({ subtype: 'get_context_usage', detail: 'summary' }, 15_000);
      if (typeof r.totalTokens !== 'number' || this.proc !== proc) return;
      this.builder.noteCompaction(r.totalTokens);
      if (typeof r.maxTokens === 'number' && r.maxTokens > 0) this.contextWindow = r.maxTokens;
      this.updateContextUsage();
      this.flush();
    } catch (err) {
      this.log.debug(`get_context_usage failed: ${errorMessage(err)}`);
    }
  }

  private updateContextUsage(): void {
    const u = this.builder.lastUsage;
    if (!u) return;
    const used = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    if (!used) return;
    const max = this.contextWindow ?? (this.resolvedModel?.includes('[1m]') ? 1_000_000 : used > 200_000 ? 1_000_000 : 200_000);
    const next: ContextUsageView = { usedTokens: used, maxTokens: max, percent: Math.min(100, Math.round((used / max) * 100)) };
    if (JSON.stringify(next) === JSON.stringify(this.contextUsage)) return;
    this.contextUsage = next;
    this.patchUi({ contextUsage: next });
  }

  // ---------------------------------------------------------------------------
  // Control requests from the CLI
  // ---------------------------------------------------------------------------

  private onControlRequest(proc: ClaudeProcess, { requestId, request }: ControlRequestEvent): void {
    if (this.proc !== proc) return;
    this.lastActivityAt = Date.now();
    switch (request.subtype) {
      case 'can_use_tool':
        void this.onCanUseTool(requestId, request as unknown as CanUseToolRequest);
        return;
      case 'elicitation': {
        const r = request as Record<string, unknown>;
        const mode = r.mode === 'url' ? 'url' : 'form';
        const serverName = String(r.mcp_server_name ?? 'An MCP server');
        const view: ElicitationRequestView = {
          kind: 'elicitation',
          requestId,
          serverName,
          title: sanitizeDisplay(typeof r.title === 'string' ? r.title : typeof r.display_name === 'string' ? r.display_name : undefined),
          message: sanitizeDisplay(String(r.message ?? '')) ?? '',
          mode,
          url: typeof r.url === 'string' ? r.url : undefined,
          fields: mode === 'form' ? fieldsFromSchema(r.requested_schema, Array.isArray(r.property_order) ? (r.property_order as string[]) : undefined) : [],
          createdAt: Date.now(),
        };
        this.pending.set(requestId, { view });
        this.patchUi({ pending: this.pendingRequests });
        this.setStatus('waiting');
        this.flush();
        this._onDidChange.fire();
        this._onNeedsAttention.fire({ reason: 'input', detail: `${view.title ?? serverName}: ${clip(view.message || 'needs your input', 120)}` });
        return;
      }
      case 'request_user_dialog':
        // We declare no dialog kinds, so the CLI should never send one; answering would settle it wrongly.
        this.log.warn(`unexpected request_user_dialog ${String((request as Record<string, unknown>).dialog_kind)}`);
        return;
      default:
        proc.respondError(requestId, `Unsupported request: ${request.subtype}`);
        return;
    }
  }

  private async onCanUseTool(requestId: string, req: CanUseToolRequest): Promise<void> {
    if (this.permissionMode === 'yolo' && isPermissionPrompt(req.tool_name)) {
      this.autoApprove(requestId, req);
      this.flush();
      return;
    }
    const createdAt = Date.now();
    let view: PendingRequestView;
    if (req.tool_name === 'AskUserQuestion') {
      const questions = Array.isArray(req.input.questions) ? (req.input.questions as Array<Record<string, unknown>>) : [];
      view = {
        kind: 'question',
        requestId,
        toolUseId: req.tool_use_id,
        createdAt,
        questions: questions.map(
          (q): QuestionView => ({
            question: String(q.question ?? ''),
            header: typeof q.header === 'string' ? q.header : undefined,
            multiSelect: q.multiSelect === true,
            options: (Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : []).map((o) => ({
              label: String(o.label ?? ''),
              description: typeof o.description === 'string' ? o.description : undefined,
              preview: typeof o.preview === 'string' ? o.preview : undefined,
            })),
          }),
        ),
      };
    } else if (req.tool_name === 'ExitPlanMode') {
      let plan = typeof req.input.plan === 'string' ? req.input.plan : '';
      const planFilePath = typeof req.input.planFilePath === 'string' ? req.input.planFilePath : undefined;
      if (!plan && planFilePath) plan = await readFile(planFilePath, 'utf8').catch(() => '');
      view = { kind: 'plan', requestId, toolUseId: req.tool_use_id, plan: plan || '(The plan is empty.)', planFilePath, createdAt };
    } else {
      view = {
        kind: 'permission',
        requestId,
        toolUseId: req.tool_use_id,
        toolName: req.tool_name,
        displayName: req.display_name && req.display_name !== req.tool_name ? req.display_name : undefined,
        title: sanitizeDisplay(req.title),
        description: sanitizeDisplay(req.description),
        input: req.input ?? {},
        options: permissionOptions(req.permission_suggestions, this.cwd, req.suppress_always_allow_rule),
        blockedPath: req.blocked_path,
        decisionReason: sanitizeDisplay(req.decision_reason),
        defaultToNo: req.default_to_no,
        createdAt,
      };
    }
    this.pending.set(requestId, { view, raw: req });
    this.builder.setToolStatus(req.tool_use_id, 'waiting-permission');
    this.patchUi({ pending: this.pendingRequests });
    this.setStatus('waiting');
    this.flush();
    this._onDidChange.fire();
    const reason = view.kind === 'permission' ? 'permission' : view.kind === 'question' ? 'question' : 'plan';
    const detail =
      view.kind === 'permission'
        ? `${view.displayName ?? view.toolName}${describeTarget(view.toolName, view.input)}`
        : view.kind === 'question'
          ? view.questions[0]?.question
          : 'Plan ready for review';
    this._onNeedsAttention.fire({ reason, detail });
  }

  /** Yolo auto: says yes to a permission prompt (this time only, no rule is saved). */
  private autoApprove(requestId: string, req: CanUseToolRequest): void {
    if (!this.proc) return;
    const result: PermissionResult = { behavior: 'allow', updatedInput: req.input ?? {}, toolUseID: req.tool_use_id, decisionClassification: 'user_temporary' };
    this.builder.setToolStatus(req.tool_use_id, 'running');
    this.proc.respond(requestId, result as unknown as Record<string, unknown>);
    const what = `${req.display_name || req.tool_name}${describeTarget(req.tool_name, req.input ?? {})}`;
    this.log.info(`yolo auto approved ${what} in ${this.sessionId}`);
    this.builder.addSystem('info', `Yolo auto approved: ${clip(what, 200)}`);
  }

  /** Answers the permission prompts already waiting (on switching to Yolo auto). */
  private approvePendingPermissions(): void {
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.view.kind !== 'permission' || !entry.raw) continue;
      this.autoApprove(requestId, entry.raw);
      this.resolvePending(requestId);
    }
  }

  private onControlCancel(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    if (entry.raw) this.builder.setToolStatus(entry.raw.tool_use_id, 'interrupted');
    this.patchUi({ pending: this.pendingRequests });
    if (this.pending.size === 0 && this.status === 'waiting') this.setStatus(this.turnStartedAt ? 'running' : 'idle');
    this.flush();
    this._onDidChange.fire();
  }

  dispose(): void {
    this.disposed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.stopAutoTimer();
    void this.stopProcess();
    this._onDidChange.dispose();
    this._onUiMessage.dispose();
    this._onNeedsAttention.dispose();
  }
}

/** Tool calls whose can_use_tool asks for permission (not a question or a plan for the user). */
function isPermissionPrompt(toolName: string): boolean {
  return toolName !== 'AskUserQuestion' && toolName !== 'ExitPlanMode';
}

type SystemFrame = Omit<Partial<SdkSystemInit>, 'subtype'> & { subtype: string; [k: string]: unknown };

const TASK_DONE = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error']);

/** The top-level row an item belongs to (subagent items sit under their Agent row). */
function topLevelId(builder: ChatBuilder, id: string): string {
  let cur = id;
  for (let i = 0; i < 50; i++) {
    const item = builder.get(cur) as { parentToolUseId?: string } | undefined;
    if (!item?.parentToolUseId) return cur;
    cur = item.parentToolUseId;
  }
  return cur;
}

/**
 * Name for a fork of `title`: "Title (fork)", or "Title (fork 2)", "(fork 3)"…
 * when that name is taken. Forking a fork keeps one "(fork N)" suffix.
 */
export function forkTitle(title: string, taken: readonly string[]): string {
  const base = title.replace(/\s*\(fork(?: \d+)?\)$/, '') || 'Session';
  const used = new Set(taken);
  if (!used.has(`${base} (fork)`)) return `${base} (fork)`;
  for (let n = 2; ; n++) if (!used.has(`${base} (fork ${n})`)) return `${base} (fork ${n})`;
}

const BTW_COMMAND = { name: 'btw', description: 'Ask a side question without adding it to the conversation', argumentHint: '<question>' };

/** Longest wait for a side question's answer. */
const SIDE_QUESTION_TIMEOUT_MS = 180_000;

const EFFORT_NAMES: Record<EffortLevel, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' };

function describeTarget(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'Bash' && typeof input.command === 'string') return `: ${clip(input.command, 100)}`;
  if (typeof input.file_path === 'string') return `: ${input.file_path.split(/[\\/]/).pop()}`;
  if (typeof input.url === 'string') return `: ${input.url}`;
  return '';
}

function lastMeaningfulLine(stderr: string): string | undefined {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('at ') && !/^\s*$/.test(l));
  return lines.length ? clip(lines[lines.length - 1], 300) : undefined;
}

/** A git worktree Claude Code made (`.claude/worktrees/<name>`). */
function isWorktreePath(p: string): boolean {
  return /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/.test(p);
}

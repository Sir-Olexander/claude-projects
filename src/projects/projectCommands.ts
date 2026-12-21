import * as vscode from 'vscode';
import { appendFile } from 'node:fs/promises';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { GLOBAL_ENV_TEMPLATE, readGlobalEnv } from '../sessions/globalEnv';
import { globalEnvPath } from '../sessions/SessionManager';
import { tmpdir } from 'node:os';
import type { SessionIndex } from '../claude/SessionIndex';
import { transcriptPathFor } from '../claude/paths';
import type { HandoffService } from '../handoff/Handoff';
import type { ChatPanelManager } from '../panels/ChatPanelManager';
import type { DashboardPanel } from '../panels/DashboardPanel';
import type { AttentionService } from '../sessions/AttentionService';
import type { SessionManager } from '../sessions/SessionManager';
import type { LiveSessionView } from '../shared/protocol';
import { SESSION_SOURCE_LABELS } from '../shared/protocol';
import type { UsageService } from '../usage/UsageService';
import { errorMessage, type Logger } from '../util/log';
import { folderName, fsPathOf, isInHiddenFolder, isSameOrInside, normalizeDrive, realPath, tildify } from '../util/paths';
import { shortAgo } from '../util/time';
import type { ProjectStore } from './ProjectStore';
import type { MoreNode, ProjectsNode, ProjectsTreeProvider, SessionNode } from './ProjectsTreeProvider';
import { listWorktrees } from '../git/gitCli';
import type { SessionFlags } from '../sessions/flags';
import { FLAG_INFO, SESSION_FLAGS } from '../shared/flags';
import type { SessionFlagName } from '../shared/protocol';

export interface ProjectCommandDeps {
  context: vscode.ExtensionContext;
  log: Logger;
  store: ProjectStore;
  index: SessionIndex;
  sessions: SessionManager;
  panels: ChatPanelManager;
  handoff: HandoffService;
  attention: AttentionService;
  dashboard: DashboardPanel;
  usage: UsageService;
  tree: ProjectsTreeProvider;
  flags: SessionFlags;
  utilityDir: string;
}

type SessionArg = SessionNode | { sessionId: string; cwd: string; title?: string } | undefined;

function openMode(): 'here' | 'claudeExtension' {
  return vscode.workspace.getConfiguration('claudeProjects').get<'here' | 'claudeExtension'>('sessions.defaultOpenMode', 'here');
}

export function registerProjectCommands(d: ProjectCommandDeps): { disposable: vscode.Disposable; openExternal: OpenExternal } {
  const { store, index, sessions, panels, handoff, attention, dashboard, usage, tree, flags, log } = d;
  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        return await fn(...args);
      } catch (err) {
        log.error(`${id} failed: ${errorMessage(err)}`);
        void vscode.window.showErrorMessage(`Claude Projects: ${errorMessage(err)}`);
      }
    });

  /** Project/worktree path from a tree node, a {path} object or the current selection. */
  const targetPath = (arg: unknown): string | undefined => {
    // A Uri also has a .path ("/c:/…" on Windows), so check for it first.
    if (arg instanceof vscode.Uri) return fsPathOf(arg);
    if (arg && typeof arg === 'object' && typeof (arg as { path?: unknown }).path === 'string') return (arg as { path: string }).path;
    if (typeof arg === 'string') return arg;
    return undefined;
  };

  const pickFolder = async (placeHolder: string): Promise<string | undefined> => {
    if (!store.projects.length) {
      const add = await vscode.window.showInformationMessage('Add a project first.', 'Add Project…');
      if (add) await vscode.commands.executeCommand('claudeProjects.addProject');
      return undefined;
    }
    const items: (vscode.QuickPickItem & { path: string })[] = [];
    const sel = store.selection;
    const ordered = [...store.projects].sort((a, b) => (a.id === sel?.projectId ? -1 : b.id === sel?.projectId ? 1 : 0));
    for (const p of ordered) {
      items.push({ label: `$(folder) ${p.name}`, description: tildify(p.path), path: p.path });
      const wts = await listWorktrees(p.path).catch(() => []);
      for (const w of wts) if (w.path !== p.path && !w.bare) items.push({ label: `$(git-branch) ${p.name} · ${w.branch ?? folderName(w.path)}`, description: tildify(w.path), path: w.path });
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
    return pick?.path;
  };

  const resolveSession = (arg: SessionArg) => {
    if (arg && 'sessionId' in arg && arg.sessionId) return { sessionId: arg.sessionId, cwd: arg.cwd, title: 'title' in arg ? arg.title : undefined };
    const active = panels.activeSession;
    if (active) return { sessionId: active.sessionId, cwd: active.cwd, title: active.title, managed: active };
    return undefined;
  };

  const openHere = async (arg: SessionArg) => {
    const s = resolveSession(arg);
    if (!s) return;
    const managed = sessions.findBySessionId(s.sessionId);
    if (managed) {
      panels.show(managed);
      return;
    }
    await panels.openExisting(s.sessionId, s.cwd, s.title);
  };

  const openInClaudeExtension = async (arg: SessionArg) => {
    const s = resolveSession(arg);
    if (!s) return;
    const managed = sessions.findBySessionId(s.sessionId);
    if (managed) {
      await panels.openInClaudeExtension(managed);
      return;
    }
    await handoff.openInClaudeExtension(s.cwd, s.sessionId);
  };

  /** Sessions running outside this window: focus where they run, or open a copy here. */
  const openExternal = async (v: LiveSessionView) => {
    if (v.source === 'vscode' && v.sessionId) {
      await handoff.openInClaudeExtension(v.cwd, v.sessionId);
      return;
    }
    const where = SESSION_SOURCE_LABELS[v.source].toLowerCase();
    const choice = await vscode.window.showInformationMessage(
      `“${v.title}” is running in ${v.source === 'terminal' ? 'a terminal' : `the ${where}`}. Answer it there, or open its history here.`,
      ...(v.sessionId ? ['Open History Here', 'Open in Claude Extension'] : []),
    );
    if (!v.sessionId) return;
    if (choice === 'Open History Here') await panels.openExisting(v.sessionId, v.cwd, v.title);
    else if (choice === 'Open in Claude Extension') await handoff.openInClaudeExtension(v.cwd, v.sessionId);
  };

  const newSessionAt = async (path: string, mode: 'here' | 'claudeExtension') => {
    if (!existsSync(path)) throw new Error(`Folder not found: ${path}`);
    const project = store.findContaining(path);
    if (project) store.select(project.id, path);
    if (mode === 'claudeExtension') await handoff.openInClaudeExtension(path);
    else await panels.newSession(path);
  };

  /** Another app still has the session open: it would keep writing to the file we removed. */
  const openElsewhere = (sessionId: string, title: string): boolean => {
    const elsewhere = attention.bySessionId(sessionId);
    if (!elsewhere || elsewhere.managed) return false;
    void vscode.window.showWarningMessage(`"${title}" is open in ${SESSION_SOURCE_LABELS[elsewhere.source]}. Close it there first, then delete it.`);
    return true;
  };

  /** Closes a session here and moves its transcript to the Trash. */
  const deleteSessionFiles = async (s: { sessionId: string; cwd: string }): Promise<void> => {
    const managed = sessions.findBySessionId(s.sessionId);
    if (managed) {
      panels.closeTab(managed.key);
      await sessions.close(managed.key);
    }
    const path = index.get(s.sessionId)?.filePath ?? transcriptPathFor(s.cwd, s.sessionId);
    // The transcript, plus the folder next to it with subagent and tool output.
    for (const target of [path, path.replace(/\.jsonl$/, '')]) {
      if (existsSync(target)) await vscode.workspace.fs.delete(vscode.Uri.file(target), { recursive: true, useTrash: true });
    }
    sessions.bookmarkStore.save(s.sessionId, []);
    sessions.noticeStore.save(s.sessionId, []);
    flags.set(s.sessionId, undefined);
    index.touch(path);
    log.info(`deleted session ${s.sessionId} (${path})`);
  };

  const disposable = vscode.Disposable.from(
    reg('claudeProjects.addProject', async () => {
      const uris = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: 'Add Project' });
      if (!uris?.length) return;
      const added = await store.addMany(uris.map((u) => fsPathOf(u)));
      if (added.length) store.select(added[0].id);
      else void vscode.window.showInformationMessage('Those folders are already in your projects.');
    }),

    reg('claudeProjects.importProjects', async () => {
      if (!index.isReady) await index.scanAll();
      const tmp = [realPath(tmpdir()), '/private/tmp', '/tmp', '/private/var/folders', d.utilityDir];
      const rows = index
        .allCwds()
        .filter((c) => existsSync(c.cwd) && statSync(c.cwd).isDirectory())
        .filter((c) => !tmp.some((t) => isSameOrInside(c.cwd, t)))
        // Apps that run Claude for you (e.g. in `.data/…/work/dsk-…`) and worktrees under `.claude/` aren't projects.
        .filter((c) => !isInHiddenFolder(c.cwd))
        .filter((c) => !store.findContaining(c.cwd) || store.findContaining(c.cwd)!.path !== c.cwd)
        .sort((a, b) => b.lastModified - a.lastModified);
      if (!rows.length) {
        void vscode.window.showInformationMessage('No other folders with Claude Code sessions were found.');
        return;
      }
      const picks = await vscode.window.showQuickPick(
        rows.map((r) => ({
          label: folderName(r.cwd),
          description: tildify(r.cwd),
          detail: `${r.count} session${r.count === 1 ? '' : 's'} · last used ${shortAgo(r.lastModified)}${store.findContaining(r.cwd) ? ' · inside an existing project' : ''}`,
          cwd: r.cwd,
        })),
        { canPickMany: true, placeHolder: 'Folders where you used Claude Code. Pick the ones to add as projects.', matchOnDescription: true },
      );
      if (!picks?.length) return;
      const added = await store.addMany(picks.map((p) => p.cwd));
      void vscode.window.showInformationMessage(`Added ${added.length} project${added.length === 1 ? '' : 's'}.`);
    }),

    reg('claudeProjects.removeProject', async (node?: ProjectsNode) => {
      const id = node?.projectId ?? store.selection?.projectId;
      const project = id ? store.get(id) : undefined;
      if (!project) return;
      await store.remove(project.id);
      const undo = await vscode.window.showInformationMessage(`Removed “${project.name}” from Projects. The folder was not touched.`, 'Undo');
      if (undo) await store.add(project.path, project.name);
    }),

    reg('claudeProjects.removeProjects', async () => {
      if (!store.projects.length) {
        void vscode.window.showInformationMessage('There are no projects to remove.');
        return;
      }
      // Projects inside hidden folders (an app's scratch folders, worktrees) start ticked.
      const items = store.projects.map((p) => ({
        label: p.name,
        description: tildify(p.path),
        detail: !store.exists(p) ? 'Folder no longer exists' : isInHiddenFolder(p.path) ? 'Inside a hidden folder: likely made by a tool, not a project' : undefined,
        picked: !store.exists(p) || isInHiddenFolder(p.path),
        id: p.id,
      }));
      const picks = await vscode.window.showQuickPick(items, {
        canPickMany: true,
        placeHolder: 'Pick the projects to remove from the list. Their folders are not touched.',
        matchOnDescription: true,
      });
      if (!picks?.length) return;
      const removed = picks.map((p) => store.get(p.id)).filter((p): p is NonNullable<typeof p> => !!p);
      for (const p of removed) await store.remove(p.id);
      const undo = await vscode.window.showInformationMessage(
        `Removed ${removed.length} project${removed.length === 1 ? '' : 's'} from Projects. The folders were not touched.`,
        'Undo',
      );
      if (undo) for (const p of removed) await store.add(p.path, p.name);
    }),

    reg('claudeProjects.renameProject', async (node?: ProjectsNode) => {
      const id = node?.projectId ?? store.selection?.projectId;
      const project = id ? store.get(id) : undefined;
      if (!project) return;
      const name = await vscode.window.showInputBox({ prompt: 'Project name', value: project.name, valueSelection: [0, project.name.length] });
      if (name?.trim()) await store.rename(project.id, name);
    }),

    reg('claudeProjects.refresh', async () => {
      store.reload();
      tree.refresh();
      await index.scanAll();
    }),

    reg('claudeProjects.selectProject', (node?: ProjectsNode | { projectId: string; path?: string }) => {
      if (!node) return;
      store.select(node.projectId, 'path' in node ? node.path : undefined);
    }),

    reg('claudeProjects.newSession', async (arg?: unknown) => {
      const path = targetPath(arg) ?? (await pickFolder('Start a new Claude session in…'));
      if (path) await newSessionAt(path, openMode());
    }),

    reg('claudeProjects.newSessionInClaudeExtension', async (arg?: unknown) => {
      const path = targetPath(arg) ?? (await pickFolder('Start a new session in the Claude extension in…'));
      if (path) await newSessionAt(path, 'claudeExtension');
    }),

    reg('claudeProjects.openSession', async (arg?: SessionArg) => {
      const s = resolveSession(arg);
      if (!s) return;
      const project = store.findContaining(s.cwd);
      if (project) store.select(project.id, (arg as SessionNode | undefined)?.parentPath ?? s.cwd);
      // Sessions already running in this window always open here.
      if (sessions.findBySessionId(s.sessionId) || openMode() === 'here') {
        const live = attention.bySessionId(s.sessionId);
        if (live && !live.managed && live.source === 'vscode') {
          await openExternal(live);
          return;
        }
        await openHere(arg);
      } else await openInClaudeExtension(arg);
    }),

    reg('claudeProjects.openSessionHere', openHere),
    reg('claudeProjects.openSessionInClaudeExtension', openInClaudeExtension),

    reg('claudeProjects.stopSession', async (arg?: SessionArg) => {
      const s = resolveSession(arg);
      const managed = s ? sessions.findBySessionId(s.sessionId) : undefined;
      if (!managed) return;
      if (managed.status === 'running' || managed.status === 'waiting') await managed.interrupt();
      await managed.stopProcess();
    }),

    // `newTitle` renames without asking (the chat header edits the name in place).
    reg('claudeProjects.renameSession', async (arg?: SessionArg, newTitle?: string) => {
      const s = resolveSession(arg);
      if (!s) return;
      const managed = sessions.findBySessionId(s.sessionId);
      const current = managed?.title ?? index.get(s.sessionId)?.title ?? s.title ?? '';
      const title = (typeof newTitle === 'string' ? newTitle : await vscode.window.showInputBox({ prompt: 'Session name', value: current, valueSelection: [0, current.length] }))?.replace(/\s+/g, ' ').trim();
      if (!title || title === current) return;
      const path = index.get(s.sessionId)?.filePath ?? transcriptPathFor(s.cwd, s.sessionId);
      index.rememberTitle(s.sessionId, title);
      if (!existsSync(path)) {
        managed?.setTitle(title, true);
        return;
      }
      // Same record Claude Code writes for /rename.
      await appendFile(path, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: s.sessionId }) + '\n');
      managed?.setTitle(title, true);
      index.touch(path);
    }),

    // `skipConfirm` is for tests only (the dialog is modal).
    reg('claudeProjects.deleteSession', async (arg?: SessionArg, opts?: { skipConfirm?: boolean }) => {
      const s = resolveSession(arg);
      if (!s) return;
      const managed = sessions.findBySessionId(s.sessionId);
      const title = managed?.title ?? index.get(s.sessionId)?.title ?? s.title ?? 'this session';
      if (openElsewhere(s.sessionId, title)) return;
      const busy = managed && (managed.status === 'running' || managed.status === 'waiting' || managed.status === 'starting');
      const pick = opts?.skipConfirm
        ? 'Delete'
        : await vscode.window.showWarningMessage(
        `Delete "${title}"?`,
        {
          modal: true,
          detail: `${busy ? 'Claude is working in this session and will be stopped. ' : ''}The conversation is moved to the Trash, so you can still restore it from there.`,
        },
        'Delete',
      );
      if (pick !== 'Delete') return;
      await deleteSessionFiles(s);
    }),

    // Deletes several sessions after one confirmation (the hub's "Delete N trashed").
    reg('claudeProjects.deleteSessions', async (list?: { sessionId: string; cwd: string; title?: string }[], opts?: { skipConfirm?: boolean }) => {
      const targets = (list ?? []).filter((s) => s?.sessionId && s.cwd);
      if (!targets.length) return;
      const titled = targets.map((s) => ({ ...s, title: sessions.findBySessionId(s.sessionId)?.title ?? index.get(s.sessionId)?.title ?? s.title ?? 'Untitled session' }));
      const deletable = titled.filter((s) => !openElsewhere(s.sessionId, s.title));
      if (!deletable.length) return;
      const busy = deletable.filter((s) => {
        const m = sessions.findBySessionId(s.sessionId);
        return m && (m.status === 'running' || m.status === 'waiting' || m.status === 'starting');
      }).length;
      const n = deletable.length;
      const names = deletable.slice(0, 8).map((s) => `• ${s.title}`).join('\n') + (n > 8 ? `\n… and ${n - 8} more` : '');
      const pick = opts?.skipConfirm
        ? 'Delete'
        : await vscode.window.showWarningMessage(
            n === 1 ? `Delete "${deletable[0].title}"?` : `Delete ${n} sessions?`,
            {
              modal: true,
              detail: `${n > 1 ? names + '\n\n' : ''}${busy ? `Claude is working in ${busy === 1 ? 'one of them' : `${busy} of them`} and will be stopped. ` : ''}The conversations are moved to the Trash, so you can still restore them from there.`,
            },
            'Delete',
          );
      if (pick !== 'Delete') return;
      for (const s of deletable) await deleteSessionFiles(s);
    }),

    // Puts a flag (Main, Review, Waiting, Parked, Trash) on a session, or clears it.
    reg('claudeProjects.flagSession', async (arg?: SessionArg, flag?: SessionFlagName | null) => {
      const s = resolveSession(arg);
      if (!s) {
        void vscode.window.showInformationMessage('Select a session in the Projects view, or open one, to flag it.');
        return;
      }
      let next: SessionFlagName | undefined;
      if (flag !== undefined) next = flag ?? undefined;
      else {
        const current = flags.get(s.sessionId);
        type Item = vscode.QuickPickItem & { flag?: SessionFlagName };
        const items: Item[] = [
          ...SESSION_FLAGS.map((f): Item => ({ label: `$(${FLAG_INFO[f].icon}) ${FLAG_INFO[f].label}`, description: f === current ? '(current)' : undefined, detail: FLAG_INFO[f].description, flag: f })),
          ...(current ? [{ label: '$(close) Clear flag' } as Item] : []),
        ];
        const title = sessions.findBySessionId(s.sessionId)?.title ?? index.get(s.sessionId)?.title ?? s.title;
        const pick = await vscode.window.showQuickPick(items, { placeHolder: `Flag "${title ?? 'session'}"` });
        if (!pick) return;
        next = pick.flag;
      }
      flags.set(s.sessionId, next);
    }),

    reg('claudeProjects.openHub', () => panels.showHub()),

    reg('claudeProjects.openGlobalEnv', async () => {
      const path = globalEnvPath();
      if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, GLOBAL_ENV_TEMPLATE, { mode: 0o600 });
      }
      await vscode.window.showTextDocument(vscode.Uri.file(path), { preview: false });
    }),

    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== 'file' || fsPathOf(doc.uri) !== normalizeDrive(globalEnvPath())) return;
      for (const s of sessions.all) s.refreshSharedEnv();
      const env = readGlobalEnv(doc.uri.fsPath);
      const names = Object.keys(env?.vars ?? {});
      const skipped = env?.skipped.length ? ` Ignored: ${env.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}.` : '';
      void vscode.window.showInformationMessage(
        `Shared .env saved: ${names.length} variable${names.length === 1 ? '' : 's'}. New chats get them; a running chat picks them up when restarted.${skipped}`,
      );
    }),

    reg('claudeProjects.copySessionId', async (arg?: SessionArg) => {
      const s = resolveSession(arg);
      if (s) await vscode.env.clipboard.writeText(s.sessionId);
    }),

    reg('claudeProjects.revealTranscript', async (arg?: SessionArg) => {
      const s = resolveSession(arg);
      if (!s) return;
      const path = index.get(s.sessionId)?.filePath ?? transcriptPathFor(s.cwd, s.sessionId);
      if (existsSync(path)) await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
      else void vscode.window.showInformationMessage('This session has no transcript yet.');
    }),

    reg('claudeProjects.showBookmarks', async () => {
      const all = sessions.bookmarkStore.all();
      const items: (vscode.QuickPickItem & { sessionId?: string; cwd?: string; itemId?: string })[] = [];
      for (const [sessionId, list] of Object.entries(all)) {
        const info = index.get(sessionId);
        const managed = sessions.findBySessionId(sessionId);
        const cwd = managed?.cwd ?? info?.cwd;
        if (!cwd || !list.length) continue;
        const project = store.findContaining(cwd);
        const title = managed?.title ?? info?.title ?? 'Session';
        items.push({ label: `${project?.name ?? folderName(cwd)} · ${title}`, kind: vscode.QuickPickItemKind.Separator });
        for (const b of list) {
          items.push({
            label: `$(${b.kind === 'user' ? 'account' : b.kind === 'tool' ? 'tools' : 'sparkle'}) ${b.label}`,
            description: shortAgo(b.createdAt),
            sessionId,
            cwd,
            itemId: b.itemId,
          });
        }
      }
      if (!items.length) {
        void vscode.window.showInformationMessage('No bookmarks yet. Hover a message in a chat and click the bookmark icon.');
        return;
      }
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Bookmarked messages', matchOnDescription: true });
      if (pick?.sessionId && pick.cwd && pick.itemId) await panels.revealItem(pick.sessionId, pick.cwd, pick.itemId);
    }),

    reg('claudeProjects.showMoreSessions', (node: MoreNode) => tree.showMore(node)),
    reg('claudeProjects.openDashboard', () => dashboard.show()),
    reg('claudeProjects.refreshUsage', () => usage.refresh(true)),

    reg('claudeProjects.focusNextAttention', async () => {
      const next = attention.sessions.find((v) => v.attention === 'needs-input') ?? attention.sessions.find((v) => v.attention === 'error' || v.attention === 'done');
      if (!next) {
        void vscode.window.showInformationMessage('No session is waiting for you.');
        return;
      }
      if (next.managed) panels.reveal(next.key);
      else await openExternal(next);
    }),
  );
  return { disposable, openExternal };
}

export type OpenExternal = (v: LiveSessionView) => Promise<void>;

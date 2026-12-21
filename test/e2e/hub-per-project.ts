/**
 * Visual pass for the setting claudeProjects.chat.panesPerProject in Claude Chats
 * (the sessions hub): with it on, each project keeps its own panes (1 to 3) and
 * picking a project in the strip swaps the panes to that project's chats.
 * Run with `node test/e2e/run.mjs --hub-per-project`; screenshots go to $CP_E2E_SHOTS.
 * Logs which chat is in which pane after every step, and fails at the end if a
 * pane showed a chat of another project while the setting was on.
 */
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ClaudeProjectsApi } from '../../src/extension';
import type { HubToExtMessage } from '../../src/shared/protocol';
import type { ManagedSession } from '../../src/sessions/ManagedSession';
import { webviewQuery } from './probe';

const log = (...a: unknown[]) => console.log('[hub-per-project]', ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => T | Promise<T>, ms = 20_000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(100);
  }
}

async function cdp(method: string, params: object, pick = (u: string) => u.includes('workbench')): Promise<any> {
  const port = process.env.CP_E2E_CDP_PORT;
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((t) => t.type === 'page' && pick(t.url));
  if (!page) throw new Error('page not found');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  const res = await new Promise<any>((resolve) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id === 1) resolve(m.result ?? m.error);
    };
    ws.send(JSON.stringify({ id: 1, method, params }));
  });
  ws.close();
  return res;
}

async function screenshot(name: string, webview = true): Promise<void> {
  const dir = process.env.CP_E2E_SHOTS;
  if (!process.env.CP_E2E_CDP_PORT || !dir) return;
  mkdirSync(dir, { recursive: true });
  // Let the webview finish painting. A capture can still come out with the webview
  // not painted yet (an empty editor area, a tiny PNG): then wait and take it again.
  await sleep(1500);
  let png = Buffer.alloc(0);
  for (let i = 0; i < 8; i++) {
    png = Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    if (!webview || png.length > 60_000) break;
    log(`${name}: webview not painted yet (${png.length} bytes), retrying`);
    await sleep(2000);
  }
  writeFileSync(join(dir, `${name}.png`), png);
  log('saved', name);
}

/** Runs `fn(document)` in the hub webview (the frame that has the strip). */
async function inHub(fn: string): Promise<unknown> {
  const results = await webviewQuery(`(d) => d.querySelector('.hub') ? (${fn})(d) : '__not_hub__'`);
  return results.find((r) => r !== '__not_hub__');
}

function gitRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path });
}

// ---- Transcripts, so each chat opens with a few messages in it. ----

interface Tool {
  name: 'Read' | 'Edit' | 'Bash';
  input: Record<string, unknown>;
  result: string;
  toolUseResult?: unknown;
}
interface Turn {
  user: string;
  thinking?: string;
  intro?: string;
  tools?: Tool[];
  answer: string;
}

const read = (cwd: string, rel: string, body: string): Tool => {
  const lines = body.split('\n');
  return {
    name: 'Read',
    input: { file_path: join(cwd, rel) },
    result: lines.map((l, i) => `${i + 1}\t${l}`).join('\n'),
    toolUseResult: { type: 'text', file: { filePath: join(cwd, rel), numLines: lines.length, startLine: 1, totalLines: lines.length } },
  };
};
const edit = (cwd: string, rel: string, oldS: string, newS: string): Tool => ({
  name: 'Edit',
  input: { file_path: join(cwd, rel), old_string: oldS, new_string: newS },
  result: 'The file was updated.',
  toolUseResult: {
    filePath: join(cwd, rel),
    structuredPatch: [{ oldStart: 1, oldLines: oldS.split('\n').length, newStart: 1, newLines: newS.split('\n').length, lines: [...oldS.split('\n').map((l) => `-${l}`), ...newS.split('\n').map((l) => `+${l}`)] }],
  },
});
const bash = (command: string, description: string, stdout: string): Tool => ({
  name: 'Bash',
  input: { command, description },
  result: stdout,
  toolUseResult: { stdout, stderr: '', interrupted: false },
});

/** Writes a transcript into $CLAUDE_CONFIG_DIR/projects and returns its session id. */
function transcript(cwd: string, title: string, turns: Turn[], minutesAgo: number): string {
  const sessionId = randomUUID();
  const dir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const lines: object[] = [];
  let parent: string | null = null;
  let n = 0;
  let t = Date.now() - minutesAgo * 60_000;
  const ts = () => new Date((t += 20_000)).toISOString();
  const add = (o: Record<string, unknown>) => {
    const uuid = `${sessionId.slice(0, 8)}-${++n}`;
    lines.push({ sessionId, cwd, gitBranch: 'main', parentUuid: parent, uuid, timestamp: ts(), ...o });
    parent = uuid;
  };
  turns.forEach((turn, ti) => {
    const mid = (k: string) => `msg_${ti}_${k}`;
    add({ type: 'user', message: { role: 'user', content: turn.user } });
    if (turn.thinking) add({ type: 'assistant', message: { id: mid('a'), role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: turn.thinking }] } });
    if (turn.intro) add({ type: 'assistant', message: { id: mid('a'), role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: turn.intro }] } });
    (turn.tools ?? []).forEach((tool, k) => {
      const id = `toolu_${ti}_${k}_${sessionId.slice(0, 6)}`;
      add({ type: 'assistant', message: { id: mid(`t${k}`), role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name: tool.name, input: tool.input }] } });
      add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: tool.result }] }, ...(tool.toolUseResult ? { toolUseResult: tool.toolUseResult } : {}) });
    });
    add({ type: 'assistant', message: { id: mid('z'), role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: turn.answer }] } });
    add({ type: 'system', subtype: 'turn_duration', durationMs: 20_000 + ti * 7_000 });
  });
  lines.push({ type: 'ai-title', aiTitle: title, sessionId });
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return sessionId;
}

export async function run(): Promise<void> {
  const repo = process.env.CP_E2E_REPO!;
  const webApp = process.env.CP_E2E_REPO2!;
  const ext = vscode.extensions.getExtension('Sir-Olexander.claude-projects')!;
  const api = (await ext.activate()) as ClaudeProjectsApi;
  const hubPost = (m: HubToExtMessage) => (api.hub as unknown as { onMessage(m: HubToExtMessage): Promise<void> }).onMessage(m);

  // Projects: shop-api (the test repo), web-app, mobile-app.
  const mobile = join(dirname(repo), 'mobile-app');
  gitRepo(mobile);
  const pA = await api.store.add(repo);
  const pB = await api.store.add(webApp);
  const pC = await api.store.add(mobile);
  await api.store.rename(pA.id, 'shop-api');
  api.store.select(pA.id);
  await waitFor('index', () => api.index.isReady);

  // Room for three readable panes.
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('workbench.action.closePanel');

  // The chats, with some history each.
  const a1 = transcript(repo, 'Rate-limit the checkout endpoint', [
    {
      user: 'Checkout gets hammered by bots. Add rate limiting to POST /checkout, 10 requests a minute per IP.',
      thinking: 'There is already a Redis client in src/lib/redis.ts. A sliding-window limiter as Express middleware is the least intrusive option.',
      intro: "I'll look at how the checkout route is wired first.",
      tools: [
        read(repo, 'src/routes/checkout.ts', "import { Router } from 'express';\nimport { createOrder } from '../orders';\n\nexport const checkout = Router();\ncheckout.post('/', async (req, res) => {\n  res.json(await createOrder(req.body));\n});"),
        edit(repo, 'src/routes/checkout.ts', "checkout.post('/', async (req, res) => {", "checkout.post('/', rateLimit({ window: '1m', max: 10 }), async (req, res) => {"),
        bash('npm test -- checkout', 'Run the checkout tests', 'PASS  src/routes/checkout.test.ts\n  ✓ creates an order (12 ms)\n  ✓ returns 429 after 10 requests (31 ms)\n\nTests: 2 passed, 2 total'),
      ],
      answer: 'Done. `POST /checkout` now goes through a **sliding-window limiter** backed by Redis:\n\n- 10 requests per minute per IP\n- over the limit it answers `429 Too Many Requests` with a `Retry-After` header\n\nBoth checkout tests pass.',
    },
    { user: 'Can we exempt our own health checks?', answer: 'Yes: the limiter now skips requests from the `HEALTHCHECK_IPS` list in `.env`. I added `127.0.0.1` and the load balancer range there.' },
  ], 40);
  const a2 = transcript(repo, 'Fix N+1 query in the orders list', [
    {
      user: 'GET /orders is slow for accounts with lots of orders. Find out why.',
      intro: 'Let me look at the query log while the endpoint runs.',
      tools: [bash('npm run dev:trace -- GET /orders?account=42', 'Trace the SQL queries', 'SELECT * FROM orders WHERE account_id = 42      (1 query)\nSELECT * FROM order_items WHERE order_id = $1  (318 queries)\n\nTotal: 319 queries, 2.4 s')],
      answer: "It's an **N+1**: the list loads each order's items one query at a time, 318 extra queries for this account.\n\nI'll switch it to one `JOIN` with `json_agg`, which should bring it to a single query.",
    },
    {
      user: 'Go ahead.',
      tools: [edit(repo, 'src/orders/list.ts', 'const items = await db.items.forOrder(order.id);', 'const rows = await db.orders.withItems(accountId);')],
      answer: 'Now one query: **2.4 s → 38 ms** for account 42. The response shape is unchanged.',
    },
  ], 25);
  const a3 = transcript(repo, 'Tests for the refund webhook', [
    {
      user: 'Write tests for the Stripe refund webhook handler.',
      thinking: 'Cover: valid signature + full refund, partial refund, bad signature, and a duplicate event id (idempotency).',
      tools: [
        read(repo, 'src/webhooks/refund.ts', "export async function onRefund(event: Stripe.Event) {\n  if (await seen(event.id)) return;\n  const charge = event.data.object as Stripe.Charge;\n  await orders.markRefunded(charge.metadata.orderId, charge.amount_refunded);\n}"),
        bash('npm test -- webhooks/refund', 'Run the new refund tests', 'PASS  src/webhooks/refund.test.ts\n  ✓ marks a full refund (8 ms)\n  ✓ marks a partial refund (4 ms)\n  ✓ rejects a bad signature (2 ms)\n  ✓ ignores a duplicate event (3 ms)\n\nTests: 4 passed, 4 total'),
      ],
      answer: 'Added **4 tests** in `src/webhooks/refund.test.ts`:\n\n1. full refund\n2. partial refund\n3. bad signature → 400\n4. duplicate event id is ignored\n\nAll pass.',
    },
  ], 12);
  const b1 = transcript(webApp, 'Dark mode toggle in the header', [
    {
      user: 'Add a dark mode toggle to the header and remember the choice.',
      intro: "I'll check how the theme is set today.",
      tools: [
        read(webApp, 'src/components/Header.tsx', "export function Header() {\n  return (\n    <header className=\"header\">\n      <Logo />\n      <Nav />\n    </header>\n  );\n}"),
        edit(webApp, 'src/components/Header.tsx', '      <Nav />', '      <Nav />\n      <ThemeToggle />'),
      ],
      answer: 'Added a **ThemeToggle** button to the header. It sets `data-theme` on `<html>` and saves the choice in `localStorage`; on first visit it follows the system setting.',
    },
    { user: 'Use the moon/sun icons from our icon set.', answer: 'Switched to `IconMoon` / `IconSun` from `@/icons`, with a short cross-fade between them.' },
  ], 30);
  const b2 = transcript(webApp, 'Move the signup form to react-hook-form', [
    {
      user: 'Migrate the signup form from Formik to react-hook-form, keep the same validation.',
      thinking: 'The Yup schema can stay; react-hook-form takes it through @hookform/resolvers/yup.',
      tools: [bash('npm test -- SignupForm', 'Run the signup form tests', 'PASS  src/forms/SignupForm.test.tsx\n  ✓ shows an error for a bad email (41 ms)\n  ✓ submits valid data (22 ms)\n\nTests: 2 passed, 2 total')],
      answer: 'Migrated. The **Yup schema is unchanged** and plugged in with `yupResolver`. The form re-renders a lot less now (only the touched field). Tests pass.',
    },
  ], 18);
  const c1 = transcript(mobile, 'Push notification permission on iOS', [
    {
      user: "On iOS we ask for notification permission on the first launch, before the user knows what the app is. Move it after onboarding.",
      intro: "Let me find where the permission request happens.",
      tools: [
        read(mobile, 'app/_layout.tsx', "useEffect(() => {\n  Notifications.requestPermissionsAsync();\n}, []);"),
        edit(mobile, 'app/_layout.tsx', 'useEffect(() => {\n  Notifications.requestPermissionsAsync();\n}, []);', '// Asked at the end of onboarding instead (see app/onboarding/done.tsx).'),
      ],
      answer: 'The request now happens on the **last onboarding screen**, after a short explanation of what the notifications are for. Users who skip onboarding get asked the first time they turn on order updates.',
    },
  ], 8);

  // The setting, on.
  await vscode.workspace.getConfiguration('claudeProjects').update('chat.panesPerProject', true, vscode.ConfigurationTarget.Global);
  await sleep(500);
  log('setting chat.panesPerProject =', vscode.workspace.getConfiguration('claudeProjects').get('chat.panesPerProject'));

  // 0: the setting in the Settings editor.
  await vscode.commands.executeCommand('workbench.action.openSettings', 'claudeProjects.chat.panesPerProject');
  await sleep(2500);
  await screenshot('0-setting', false);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await sleep(500);

  await vscode.commands.executeCommand('claudeProjects.openHub');
  await sleep(1500);

  const titles = new Map<string, string>();
  const open = async (sessionId: string, cwd: string, title: string): Promise<ManagedSession> => {
    const s = await api.panels.openExisting(sessionId, cwd, title);
    titles.set(s.key, title);
    return s;
  };
  const repoName = (id?: string) => (id ? api.hub.snapshot.repos.find((r) => r.id === id)?.name ?? id : '(none)');
  const failures: string[] = [];

  /** Logs which chat is in which pane (from the extension and from the webview), and checks it. */
  const report = async (step: string, expect?: { repo: string; titles: string[] }) => {
    const snap = api.hub.snapshot;
    const panes = snap.panes.map((k) => {
      if (!k) return '(empty)';
      const v = snap.sessions.find((x) => x.key === k);
      return `${titles.get(k) ?? v?.title ?? k} [${repoName(v?.repoId)}]`;
    });
    const dom = (await inHub(`(d) => ({ selectedTab: d.querySelector('.rtab.is-selected')?.innerText.trim() ?? null, panes: d.querySelectorAll('.pane').length, loading: d.querySelectorAll('.pane .app-loading').length })`)) as { selectedTab: string | null; panes: number; loading: number } | undefined;
    log(`${step}: activeRepo=${repoName(snap.activeRepo)} focusedPane=${snap.focusedPane} panes=${JSON.stringify(panes)} | strip selected=${JSON.stringify(dom?.selectedTab)} panes in DOM=${dom?.panes} loading=${dom?.loading}`);
    if (!expect) return;
    const got = snap.panes.map((k) => (k ? titles.get(k) : null));
    const ok = JSON.stringify(got) === JSON.stringify(expect.titles) && repoName(snap.activeRepo) === expect.repo && !!dom?.selectedTab?.includes(expect.repo) && dom?.panes === expect.titles.length;
    log(`${step}: ${ok ? 'OK' : 'UNEXPECTED'} (expected ${expect.repo}: ${JSON.stringify(expect.titles)})`);
    if (!ok) failures.push(step);
  };
  const ready = async (keys: string[]) => {
    await waitFor('chats loaded', () => keys.every((k) => api.hub.chatReady(k)), 20_000).catch((e) => log(String(e)));
    await waitFor('no pane loading', async () => (await inHub(`(d) => d.querySelectorAll('.pane .app-loading').length === 0`)) === true, 10_000).catch((e) => log(String(e)));
    await sleep(1200);
  };

  // Set up each project's panes like a user would: open a chat, add panes, then open
  // the next chats in the new panes. Opening a chat of another project swaps the panes
  // to that project's. (show() only focuses a chat that's already in a pane.)
  // mobile-app: one chat, one pane.
  const sC1 = await open(c1, mobile, 'Push notification permission on iOS');
  await sleep(500);
  await report('setup mobile-app');
  // web-app: two chats, two panes.
  const sB1 = await open(b1, webApp, 'Dark mode toggle in the header');
  await sleep(500);
  await report('setup web-app, first chat opened');
  await hubPost({ type: 'set-pane-count', count: 2 });
  await hubPost({ type: 'focus-pane', pane: 1 });
  const sB2 = await open(b2, webApp, 'Move the signup form to react-hook-form');
  await hubPost({ type: 'focus-pane', pane: 0 });
  await report('setup web-app');
  // shop-api: three chats, three panes.
  const sA1 = await open(a1, repo, 'Rate-limit the checkout endpoint');
  await sleep(500);
  await report('setup shop-api, first chat opened');
  await hubPost({ type: 'set-pane-count', count: 3 });
  await hubPost({ type: 'focus-pane', pane: 1 });
  const sA2 = await open(a2, repo, 'Fix N+1 query in the orders list');
  await hubPost({ type: 'focus-pane', pane: 2 });
  const sA3 = await open(a3, repo, 'Tests for the refund webhook');
  await hubPost({ type: 'focus-pane', pane: 0 });

  // Project tabs in the strip in the order shop-api, web-app, mobile-app (as if dragged).
  await hubPost({ type: 'reorder-repos', ids: [pA.id, pB.id, pC.id] });

  const A = { repo: 'shop-api', titles: ['Rate-limit the checkout endpoint', 'Fix N+1 query in the orders list', 'Tests for the refund webhook'] };
  const B = { repo: 'web-app', titles: ['Dark mode toggle in the header', 'Move the signup form to react-hook-form'] };
  const C = { repo: 'mobile-app', titles: ['Push notification permission on iOS'] };
  /** Clicks a project's tab in the strip (the webview sends select-repo). */
  const clickProject = async (name: string) => {
    const r = await inHub(`(d) => { const t = [...d.querySelectorAll('.rtab')].find((e) => e.innerText.includes(${JSON.stringify(name)})); if (!t) return 'no tab'; t.click(); return 'clicked'; }`);
    log(`click ${name} tab:`, r);
    await waitFor(`${name} panes`, () => repoName(api.hub.snapshot.activeRepo) === name, 5_000).catch((e) => log(String(e)));
  };

  // 1: shop-api, three chats in three panes.
  await ready([sA1.key, sA2.key, sA3.key]);
  // Right after opening six chats in a row the webview needs a few seconds before it paints.
  await sleep(4000);
  await report('1 project A, 3 panes', A);
  await screenshot('1-project-a-three-panes');

  // 2: click web-app: its two panes.
  await clickProject('web-app');
  await ready([sB1.key, sB2.key]);
  await report('2 project B by clicking its tab, 2 panes', B);
  await screenshot('2-project-b-two-panes');

  // 3: click mobile-app: its one pane.
  await clickProject('mobile-app');
  await ready([sC1.key]);
  await report('3 project C by clicking its tab, 1 pane', C);
  await screenshot('3-project-c-one-pane');

  // 4: back to shop-api: its three panes, as they were left.
  await clickProject('shop-api');
  await ready([sA1.key, sA2.key, sA3.key]);
  await report('4 back to project A by clicking its tab', A);
  await screenshot('4-back-to-project-a');

  // 5: the setting off: the panes hold chats of different projects at once (the old behaviour).
  await vscode.workspace.getConfiguration('claudeProjects').update('chat.panesPerProject', false, vscode.ConfigurationTarget.Global);
  await sleep(800);
  await report('5a right after turning the setting off');
  api.hub.show(sA1, { pane: 0 });
  api.hub.show(sB1, { pane: 1 });
  await hubPost({ type: 'set-pane-count', count: 3 });
  api.hub.show(sC1, { pane: 2 });
  await hubPost({ type: 'focus-pane', pane: 0 });
  await ready([sA1.key, sB1.key, sC1.key]);
  // Picking another project in the strip doesn't change the panes when the setting is off.
  await inHub(`(d) => { [...d.querySelectorAll('.rtab')].find((e) => e.innerText.includes('web-app'))?.click(); return true; }`);
  await sleep(1000);
  const offPanes = api.hub.snapshot.panes.map((k) => (k ? titles.get(k) : null));
  const offOk = api.hub.snapshot.activeRepo === undefined && JSON.stringify(offPanes) === JSON.stringify(['Rate-limit the checkout endpoint', 'Dark mode toggle in the header', 'Push notification permission on iOS']);
  await report('5 setting off, mixed projects (web-app tab clicked)');
  log(`5: ${offOk ? 'OK' : 'UNEXPECTED'} (expected no activeRepo and the panes unchanged by the click)`);
  if (!offOk) failures.push('5 setting off');
  await screenshot('5-setting-off-mixed-projects');

  const toasts = await cdp('Runtime.evaluate', { returnByValue: true, expression: `[...document.querySelectorAll('.notifications-toasts .notification-list-item-message')].map((e) => e.textContent).join(' | ')` });
  log('notification toasts:', toasts?.result?.value || 'none');
  const errors = await inHub(`(d) => (window.__hubErrors || []).join('\\n')`);
  log('hub webview errors:', errors || 'none');
  if (failures.length) throw new Error(`Unexpected panes in: ${failures.join(', ')}`);
  log('HUB PER PROJECT DONE');
}

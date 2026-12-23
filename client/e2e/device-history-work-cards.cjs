'use strict';

// Real workspace, preload, SQLite worker, local history and work-card IPC.
// Only account selection and unrelated desktop services are synthetic.
const electron = require('electron');
const { isolateProfile, withTemporaryRoot } = require('./lib/isolated-profile.cjs');
if (typeof electron === 'string') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const run = withTemporaryRoot('sw-card-history-', temp => require('node:child_process').spawnSync(electron, [__filename], {
    env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp }, windowsHide: true, stdio: 'inherit', timeout: 45000 }));
  if (run.error) console.error(run.error.message);
  process.exit(run.status ?? 1);
}

const { app, BrowserWindow, ipcMain } = electron;
const { userData } = isolateProfile(app, 'device-history-work-cards');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { identity } = require('../tests/helpers/platform-session-fixture.cjs');
const { scope } = require('../main/platform-connections/runtime.cjs');
const workCards = require('../main/conversation/work-conversation-cards');
const client = path.resolve(__dirname, '..');
app.commandLine.appendSwitch('use-mock-keychain');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {}); // Keep the local store alive across renderer restarts.

let win, store, current = identity();
const js = source => win.webContents.executeJavaScript(source, true);
async function until(source) {
  for (let i = 0; i < 200; i++) {
    if (await (typeof source === 'function' ? source() : js(source))) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error('Timed out waiting for ' + source);
}

async function run() {
  store = require('../main/conversation/replica-store.cjs').createWorker(path.join(userData, 'history.sqlite'));
  const id = 'form-only', chat = 'with-transcript';
  const common = { adapterId: 'pi', historyProtection: 'account', workOwner: scope(current),
    creator: { account: 'one', hub: current.hub } };
  const [, row] = await store.register([
    { ...common, id, title: 'Saved work form', workOnly: true, count: 0 },
    { ...common, id: chat, title: 'Requirement chat', count: 2 },
  ]);
  const messages = [{ role: 'user', text: 'Original request' }, { role: 'assistant', text: 'Original reply' }];
  assert.ok((await store.saveDeviceHistory(chat, { snapshot: { messages, tools: [] }, coverage: { complete: true } },
    { expectedRevision: row.replicaRevision })).ok);
  const calls = [], actions = [], reads = [];
  const unexpectedCalls = () => calls.filter(name => /^pi-session-(open|send|work-cards|save-work|reserve-work)/.test(name));
  let releaseEdit, authorizations = 0;
  const handlers = new Map();
  const ipc = { handle(name, fn) { handlers.set(name, fn); } };
  const session = { archivedConversation: (_app, key) => store.get(key), history: async () => ({ ok: true, chats: [] }) };
  const dependencies = { app, BrowserWindow, ipcMain: ipc, session, sharedHistory: { store },
    identityOf: async () => { authorizations++; return current; } };
  const service = workCards.install(dependencies);
  for (const key of [id, chat]) {
    const saved = await service.save(key, {
      id: 'saved-' + key, actionId: key === id ? 'work.automation.create' : 'work.requirement.create',
      prompt: 'Saved prompt ' + key, seed: { transcriptAnchor: { after: key === id ? -1 : 1 } },
      state: { phase: 'draft', ownerScope: 'creator-only', draft: { title: 'Title ' + key, note: 'Note ' + key } },
      files: [{ name: 'spec.txt', type: 'text/plain', lastModified: 1, data: Buffer.alloc(300 * 1024, 65).toString('base64') }],
    });
    assert.equal(saved.ok, true, saved.reason);
  }
  // Share the large-attachment archive so both receipts also exercise its display prefix.
  const created = 1792700000000;
  const requirement = await service.save(chat, {
    id: 'requirement', actionId: 'work.requirement.create', prompt: '写一篇作文', seed: { transcriptAnchor: { after: -1 } },
    state: { phase: 'succeeded', draft: { note: '正文两百字', check: ['围绕冬天展开'], tags: ['作文', '写作'] },
      receipt: { id: 'private-task', title: '作文《冬天》', kind: 'other', priority: 'high', assigneeName: '小陈',
        createdAt: created, updatedAt: created + 60000, attachments: [{ id: 'private-file', filename: '参考.txt' }] } },
  });
  assert.ok(requirement.ok, requirement.reason);
  const automation = await service.save(chat, {
    id: 'automation', actionId: 'work.automation.create', prompt: '每天提醒', seed: { transcriptAnchor: { after: 0 } },
    state: { phase: 'succeeded', receipt: { id: 'private-schedule', title: '晨间提醒', every: 'daily',
      atHour: 9, atMinute: 15, timeZone: 'Asia/Shanghai', enabled: true } },
  });
  assert.ok(automation.ok, automation.reason);
  const receipt = async () => ({
    catalog: await store.catalogVersion(), transcript: await store.deviceHistoryVersion(chat),
    cards: [id, chat].map(key => {
      const file = workCards.location(app, key);
      return [fs.statSync(file, { bigint: true }).mtimeNs, require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    }),
  });
  const original = await receipt();
  current = null; authorizations = 0;
  require('../main/pi-session/environment-ipc').install(dependencies);
  const use = new Set(['pi-session-history', 'pi-session-read-local', 'pi-session-prefetch-local', 'pi-session-edit-work-card',
    'pi-session-save-work-card', 'pi-session-save-work-draft-selection', 'pi-session-work-cards']);
  const preload = path.join(client, 'preload.js');
  // Keep the production handlers on the tested paths, including their origin checks.
  const channels = fs.readFileSync(preload, 'utf8').matchAll(/(?:timedPageInvoke|ipcRenderer\.invoke)\('([^']+)'/g);
  for (const name of new Set(Array.from(channels, match => match[1]))) {
    ipcMain.handle(name, async (event, ...args) => {
      calls.push(name);
      if (!use.has(name)) return name.startsWith('pi-first-send-') ? [] : { ok: false };
      if (name === 'pi-session-history' && args[0]?.source === 'account') return { ok: true, chats: [] };
      const reply = await handlers.get(name)(event, ...args);
      if (name === 'pi-session-edit-work-card') {
        actions.push(reply);
        if (reply.ok) await new Promise(resolve => { releaseEdit = resolve; });
      }
      if (name === 'pi-session-read-local' && reply.workCards) reads.push(reply);
      return reply;
    });
  }
  for (const name of ['runtime-form', 'client-distribution-info', 'work-preview-suppress'])
    ipcMain.on(name, event => { event.returnValue = name === 'runtime-form' ? 'packaged' : {}; });
  async function openWorkspace() {
    win = new BrowserWindow({ show: false, width: 1280, height: 900,
      webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_request, done) => done({ cancel: true }));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadFile(path.join(client, 'desk.html'), { query: { panel: 'workspace', view: 'create' } });
    await until('document.querySelectorAll("#wsChats .ws-chat").length === 2');
    assert.equal(await js('document.querySelector("#wsChats").checkVisibility({visibilityProperty:true})'), false);
  }
  await openWorkspace();
  const signIn = async user => {
    current = identity(user);
    await js(`(() => {
      const user = { id: ${JSON.stringify(user)} }, detail = { user, state: 'active', authenticated: true };
      Object.assign(SoduWorkAPI, { clientAuthSnapshot: () => detail, taskStorageKey: key => user.id + '-' + key,
        registerClient: async () => ({ ok: true, user }), hubBase: () => 'https://fixture.invalid' });
      dispatchEvent(new CustomEvent('soduwork-data-scope-changed', { detail }));
      dispatchEvent(new CustomEvent('soduwork-device-auth', { detail }));
    })()`);
    await until('document.querySelector("#wsChats .ws-chat")?.checkVisibility({visibilityProperty:true})');
  };
  await signIn('two');
  assert.equal(authorizations, 0, 'Listing local sessions must not authorize work-card operations');
  for (const key of [id, chat]) {
    const beforeRead = authorizations;
    const location = '[data-work-card-slot="saved-' + key + '"] .nchat-work-record';
    const record = 'document.querySelector(' + JSON.stringify(location) + ')';
    await js(`document.querySelector('[data-chat-id="${key}"]').click()`);
    // The timeline uses content-visibility:auto, so layout may precede visible text.
    await until(record + '?.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true})');
    const read = reads.at(-1);
    assert.equal(read.sessionId, key);
    assert.equal(read.snapshot.devicePage, true);
    assert.equal(!!read.snapshot.workOnly, key === id);
    assert.doesNotMatch(JSON.stringify(read), /creator-only|ownerScope|"data":|submission/);
    assert.deepEqual(read.workCards.cards[0].files, [{ name: 'spec.txt' }]);
    if (key === chat) assert.ok(await js('document.querySelector("#nchatList").innerText.includes("Original reply")'));
    const details = record + '.querySelector("details")';
    assert.equal(await js(details + '.open'), key === id);
    if (key === chat) await js(details + '.querySelector("summary").click()');
    const text = await js(details + '.innerText');
    assert.ok(text.includes('Note ' + key), text);
    assert.ok(text.includes('spec.txt'));
    assert.equal(actions.length, key === id ? 0 : 1);
    assert.equal(authorizations, beforeRead, 'Opening and expanding a card must not request an identity');
    await js(record + '.querySelector("button").click()');
    await until(record + '.querySelector("[role=status]:not([hidden])")?.textContent.includes("无权操作")');
    assert.deepEqual([actions.at(-1).ok, actions.at(-1).code, actions.at(-1).card], [false, 'WORK_CARD_FORBIDDEN', undefined]);
    assert.ok(authorizations > beforeRead, 'Editing must use the current account');
    assert.equal(await js('document.querySelectorAll("#cpCreate, #wazForm").length'), 0);
    assert.deepEqual(await receipt(), original);
  }
  assert.equal(reads.length, 2);
  assert.deepEqual(unexpectedCalls(), []);
  await signIn('one');
  await js(`document.querySelector('[data-chat-id="${id}"]').click()`);
  await until('!!document.querySelector(".nchat-work-saved[open]")');
  assert.deepEqual(await receipt(), original);
  // Hold a successful owner response until another user has taken over
  // the window. The obsolete editor must not replace the saved record.
  const form = 'document.querySelector(".nchat-work-record button")';
  await js(form + '.click()');
  await until(() => !!releaseEdit);
  assert.equal(actions.at(-1).ok, true);
  assert.equal(actions.at(-1).card.id, 'saved-' + id);
  await signIn('two');
  releaseEdit();
  await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await until(form + '?.disabled === false');
  await js(form + '.click()');
  await until('document.querySelector(".nchat-work-record [role=status]:not([hidden])")?.textContent.includes("无权操作")');
  assert.equal(actions.length, 4);
  assert.equal(actions.at(-1).code, 'WORK_CARD_FORBIDDEN');
  assert.equal(await js('document.querySelectorAll("#cpCreate, #wazForm").length'), 0);

  // Switch back, then reopen a fresh renderer against the same device archive.
  for (const reopen of [false, true]) {
    if (reopen) {
      win.destroy();
      await openWorkspace();
      await signIn('two');
    }
    const beforeRead = authorizations, previousActions = actions.length;
    await js(`document.querySelector('[data-chat-id="${chat}"]').click()`);
    await until('!!document.querySelector("[data-work-card-slot=requirement]")?.childElementCount');
    const read = reads.at(-1);
    assert.equal(read.sessionId, chat);
    assert.doesNotMatch(JSON.stringify(read), /private-(task|file|schedule)/);
    const projected = read.workCards.cards.find(item => item.id === 'requirement');
    assert.equal(projected.state.draft.note, '正文两百字');
    assert.deepEqual(projected.files, [{ name: '参考.txt' }]);
    const result = 'document.querySelector("[data-work-card-slot=requirement]")';
    const card = result + '.querySelector(".wes-layer.is-complete.is-inline .cp-card.cp-ok")';
    assert.ok(await js(card + '?.checkVisibility({visibilityProperty:true})'), 'inline requirement receipt');
    assert.equal(await js('getComputedStyle(' + card + ').display'), 'grid');
    assert.match(await js(result + '.querySelector(".pui-turn-prompt-bubble").textContent'), /写一篇作文/);
    assert.equal(await js(card + '.querySelector(".cp-done-title").textContent'), '作文《冬天》');
    assert.match(await js(card + '.querySelector(".cp-receipt-meta").textContent'), /其它.*小陈.*高.*创建时间/);
    assert.equal(await js(card + '.querySelector(".cp-receipt-time").dateTime'), new Date(created).toISOString());
    const details = result + '.querySelector(".nchat-work-saved")';
    assert.equal(await js(details + '.open'), false);
    await js(details + '.querySelector("summary").click()');
    await js(details + '.scrollIntoView({block:"center"})');
    await until(details + '?.checkVisibility({visibilityProperty:true,contentVisibilityAuto:true})');
    const text = await js(details + '.innerText');
    assert.match(text, /正文两百字.*围绕冬天展开.*参考\.txt/s);
    assert.match(text, /标签.*作文.*写作/s);
    const schedule = 'document.querySelector("[data-work-card-slot=automation]")';
    assert.match(await js(schedule + '.querySelector(".pui-turn-prompt-bubble").textContent'), /每天提醒/);
    assert.match(await js(schedule + '.querySelector(".waz-saved").textContent'), /晨间提醒.*09:15/);
    assert.equal(await js('document.querySelectorAll("#cpCreate,#wazForm,[data-waz-edit],[data-waz-pause]").length'), 0);
    assert.equal(authorizations, beforeRead);
    assert.equal(actions.length, previousActions);
    for (const button of [card + '.querySelector(".cp-acts button")', schedule + '.querySelector(".waz-saved button")']) {
      const beforeClick = authorizations, count = actions.length;
      await js(button + '.click()');
      await until(() => actions.length > count);
      assert.equal(actions.at(-1).code, 'WORK_CARD_FORBIDDEN');
      assert.ok(authorizations > beforeClick);
    }
  }
  assert.deepEqual(unexpectedCalls(), []);
  assert.deepEqual(await receipt(), original);
  console.log('PASS local work-card history, receipt layout after switching and reopening, passive reading and denied edits without mutations');
}

app.whenReady().then(run).then(() => finish(0), async error => {
  console.error(error);
  if (win && !win.isDestroyed()) console.error(await js('document.body.innerText.slice(0, 1200)').catch(() => ''));
  await finish(1);
});
async function finish(code) {
  win?.destroy();
  await store?.close();
  app.exit(code);
}

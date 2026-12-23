import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const noop = () => {};
const sha = text => createHash("sha256").update(text).digest("hex");
class TFile {}
const window = { setInterval: noop, clearInterval: noop, setTimeout: noop, clearTimeout: noop };
const modules = {
  obsidian: { TFile, TFolder: class {}, normalizePath: path => path },
  "../utils/helpers": {
    dump: msg => { if (String(msg).startsWith("Sync failed")) throw Error(msg); },
    dumpError: noop, generateUUID: randomUUID, getPluginDir: noop, isPathExcluded: () => false,
    hashContent: sha, hashContentAsync: sha, getSafeCtime: () => 1, checkAndNotifyCaseConflict: noop,
    vaultDelete: (vault, file) => vault.files.delete(file.path), yieldToMain: noop,
  },
  "../../i18n/lang": { $: key => key },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => ({
    addOrUpdateLog: noop, logReceivedMessage: noop, addLog: noop,
  }) } },
  "./operator_file": { clearUploadQueue: noop },
  "../system_sync/client": { SystemSyncClient: class { disconnect() {} receive() {} } },
  "./websocket_client": { WebSocketClient: class {
    constructor(plugin, options) { this.options = options; }
    registerBinaryHandler() {}
    notifyActivity() {}
  } },
  "../../views/confirm-modal": { ConfirmModal: class {
    constructor(...args) { this.open = args.at(-1); }
  } },
};
function load(id) {
  if (id in modules) return modules[id];
  const url = new URL(`../src/lib/sync/${id}.ts`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = modules[id] = {};
  new Function("require", "exports", "window", "sleep", outputText)(
    key => modules[key] ?? (key.startsWith("./note_") ? load(key) : {}), exports, window, noop);
  return exports;
}
load("./websocket_action");
load("./operator_note");
const { handleSync, receiveOperators, cancelSync } = load("./operator");
const { WebSocketManager } = load("./websocket_manager");
const { SyncState } = load("./sync_state");
const { SyncProgressTracker } = load("./sync_progress_tracker");
const safe = 1000, boundary = 2000;
const source = Array.from({ length: 240 }, (_, i) => ({
  path: `page-${i + 1}.md`, content: `note ${i + 1}`, contentHash: sha(`note ${i + 1}`),
  mtime: safe + i + 1, lastTime: safe + i + 1,
}));

function fixture() {
  const meta = { lastNoteSyncTime: safe, lastFileSyncTime: 50 };
  const files = new Map(), acks = [], requests = [], slots = new Set();
  const vault = {
    files, adapter: { exists: () => false }, getAllLoadedFiles: () => [...files.values()],
    getFileByPath: path => files.get(path), read: file => file.content,
    create(path, content, stat) {
      assert(!files.has(path));
      files.set(path, Object.assign(new TFile(), { path, content, stat, extension: "md" }));
    },
    modify(file, content, stat) { Object.assign(file, { content, stat }); },
    rename(file, path) { files.delete(file.path); file.path = path; files.set(path, file); },
  };
  const tracker = new SyncProgressTracker();
  const p = Object.assign(new SyncState(), {
    app: { vault }, progressTracker: tracker, syncPageStateMap: new Map(),
    settings: { vault: "test", syncEnabled: true, cloudPreviewEnabled: true },
    menuManager: { ribbonIconStatus: true }, syncDownChunkNum: 20, syncUpChunkNum: 500,
    localStorageManager: {
      getMetadata: key => meta[key], setMetadata: (key, value) => meta[key] = value,
      clearPending: noop, savePending: noop,
    },
    fileHashManager: {
      getAllPaths: () => files.keys(), getPathHash: () => null, getValidHash: () => null,
      setFileHash: noop, removeFileHash: noop, setFileHashes: noop, removeFileHashes: noop,
      bulkSetFromScanned: noop, flush: noop,
    },
    concurrencyLimiter: {
      waitForSlot: path => slots.add(path), releaseSlot: path => slots.delete(path),
      clear: () => slots.clear(), releaseFifoSlot: noop,
    },
    lockManager: { withLock: (_, fn) => fn() }, updateStatusBar: noop,
    addIgnoredFile: noop, removeIgnoredFile: noop,
    resetSyncTasks() { this.resetSession(); },
    recordSyncCompleted(type, index) { this.pendingCompletionPageIndex = index; this.noteSyncTasks.completed++; },
    onCompletedChange(type) { tracker.recordCompleted(type, p.pendingCompletionPageIndex); },
    sendSyncPageAck: (_, index) => acks.push([p.activeSyncContext, index]),
  });
  p.syncState = p;
  tracker.onPageComplete = p.sendSyncPageAck;
  const ws = p.websocket = new WebSocketManager(p);
  ws.SendMessage = (action, data, _, callback) => {
    if (action === "NoteSync") requests.push(data);
    callback?.();
  };
  const receive = (action, data) => receiveOperators.get(action)({ context: p.activeSyncContext, ...data }, p);
  return {
    p, ws, meta, vault, files, acks, slots, receive,
    async start() {
      const count = requests.length;
      await handleSync(p, true, "note");
      assert.equal(requests.length, count + 1);
      return requests.at(-1);
    },
    end: (count, extra) => receive("NoteSyncEnd", {
      needModifyCount: count, needUploadCount: 0, needDeleteCount: 0, needSyncMtimeCount: 0,
      lastTime: boundary, ...extra,
    }),
    page: (pageIndex, totalCount, isLast) => receive("NoteSyncPage", { pageIndex, totalCount, isLast }),
    modify: (i, pageIndex) => receive("NoteSyncModify", { ...source[i], pageIndex }),
    wire: (action, context, data, code = 1, vault = "test") =>
      ws.client.options.onMessage(ws.client, action, { code, vault, context, data }),
    close: () => ws.client.options.onClose(ws.client),
  };
}

test("restart after pages 0–3 uses the safe request cursor and recovers 240 distinct notes", async () => {
  const f = fixture();
  const sessions = new Map();
  async function serve(request, limit = Infinity) {
    const rows = source.filter(note => note.lastTime > request.lastTime);
    sessions.set(request.context, rows);
    await f.end(rows.length);
    for (let i = 0; i < Math.min(rows.length, limit); i += 20) {
      const pageIndex = i / 20;
      assert.deepEqual(f.acks.at(-1), [request.context, pageIndex - 1]);
      const page = sessions.get(request.context).slice(i, i + 20);
      await f.page(pageIndex, page.length, i + 20 >= rows.length);
      for (const note of page) await f.receive("NoteSyncModify", { ...note, pageIndex });
    }
  }
  const first = await f.start();
  await serve(first, 80);
  assert.equal(f.files.size, 80);
  f.close();
  sessions.clear();
  assert.equal(f.p.activeSyncContext, null);
  f.wire("NoteModifyAck", first.context, { path: "stale.md", lastTime: 3000 });
  assert.equal(f.meta.lastNoteSyncTime, safe);
  const oldAcks = f.acks.length;
  f.p.progressTracker.onStagnationTimeout("note");
  assert.equal(f.acks.length, oldAcks);
  const next = await f.start();
  assert.notEqual(next.context, first.context);
  await serve(next);
  assert.equal(next.lastTime, safe);
  assert(f.acks.slice(oldAcks).every(([context]) => context === next.context));
  assert.deepEqual(new Map([...f.files].map(([path, file]) => [path, sha(file.content)])),
    new Map(source.map(note => [note.path, note.contentHash])));
  assert.equal(f.p.conflictedPaths.size, 0);
  assert.equal(f.meta.lastNoteSyncTime, boundary);
});

test("interleaved events and receipts clear pending state without advancing the cursor", async () => {
  const f = fixture();
  await f.start();
  const lastTime = boundary + 50;
  const path = "local.md";
  await f.receive("NoteSyncModify", { ...source[0], path, lastTime });
  await f.receive("NoteSyncMtime", { path, mtime: 20, lastTime });
  await f.receive("NoteSyncRename", { oldPath: path, path: "renamed.md", lastTime });
  assert(f.files.has("renamed.md"));
  await f.receive("NoteSyncDelete", { path: "renamed.md", lastTime });
  assert.equal(f.files.size, 0);
  assert.equal(f.meta.lastNoteSyncTime, safe);
  await f.end(2);
  f.p.pendingNoteModifies.set(path, "hash");
  f.p.pendingNoteRenames.set(path, { oldPath: "old.md", newPath: path, contentHash: "hash" });
  f.p.pendingNoteDeleteAcks.add(path);
  for (const action of ["NoteModifyAck", "NoteRenameAck", "NoteDeleteAck"]) {
    await f.receive(action, { path, lastTime });
    assert.equal(f.meta.lastNoteSyncTime, safe);
  }
  assert.equal(f.p.pendingNoteModifies.size + f.p.pendingNoteRenames.size + f.p.pendingNoteDeleteAcks.size, 0);
});

for (const legacy of [false, true]) {
  test(`duplicate page, repeated detail and unrelated ACK cannot fill a page (legacy=${legacy})`, async () => {
    const f = fixture();
    f.p.negotiated = !legacy;
    const { context } = await f.start();
    await f.end(3);
    await f.page(0, 2, false);
    const index = legacy ? undefined : 0;
    await f.modify(0, index);
    await f.page(0, 2, false);
    await f.modify(0, index);
    f.p.pendingNoteModifies.set("other.md", "hash");
    await f.receive("NoteModifyAck", { path: "other.md", lastTime: 3000 });
    assert.equal(f.p.pendingNoteModifies.size, 0);
    assert.equal(f.p.noteSyncTasks.completed, 1);
    assert.deepEqual(f.acks, [[context, -1]]);
    assert.equal(f.meta.lastNoteSyncTime, safe);
    await f.modify(1, index);
    assert.deepEqual(f.acks.at(-1), [context, 0]);
    await f.page(1, 1, true);
    const gate = Promise.withResolvers();
    const create = f.vault.create;
    f.vault.create = async (...args) => { await gate.promise; create(...args); };
    const pending = f.modify(2, legacy ? undefined : 1);
    assert.equal(f.meta.lastNoteSyncTime, safe);
    gate.resolve();
    await pending;
    assert.equal(f.meta.lastNoteSyncTime, boundary);
    assert.equal((await f.start()).lastTime, boundary);
  });
}

test("missing intermediate page prevents completion even when the final page arrived", async () => {
  const f = fixture();
  await f.start();
  await f.end(3);
  await f.page(0, 1, false);
  await f.modify(0, 0);
  await f.page(2, 1, true);
  await f.modify(2, 2);
  assert.equal(f.p.progressTracker.isTypeFullyDone("note"), false);
  assert.equal(f.meta.lastNoteSyncTime, safe);
  await f.page(1, 1, false);
  await f.modify(1, 1);
  assert.equal(f.meta.lastNoteSyncTime, boundary);
});

test("write failure keeps the cursor blocked even after later receipts", async () => {
  const f = fixture();
  await f.start();
  await f.end(1);
  await f.page(0, 1, true);
  f.vault.create = () => { throw Error("disk full"); };
  await f.modify(0, 0);
  await f.receive("NoteDeleteAck", { lastTime: 5000 });
  assert.equal(f.p.noteSyncTasks.failed, 1);
  assert.equal((await f.start()).lastTime, safe);
});

test("standalone events, empty rounds and explicit reset preserve other cursors", async () => {
  const f = fixture();
  await f.modify(0);
  assert.equal(f.meta.lastNoteSyncTime, source[0].lastTime);
  await f.start();
  await f.end(0);
  assert.equal(f.meta.lastNoteSyncTime, boundary);
  assert(f.p.progressTracker.isTypeFullyDone("note"));
  assert.equal(f.acks.length, 0);
  await f.start();
  await f.end(0, { lastTime: NaN });
  assert.equal(f.meta.lastNoteSyncTime, boundary);
  await f.start();
  await f.end(0, { lastTime: 0 });
  assert.equal(f.meta.lastNoteSyncTime, 0);
  assert.equal(f.meta.lastFileSyncTime, 50);
});

test("same-path old conflict, stale final page and delayed write cannot settle the new upload", async () => {
  const f = fixture();
  const path = "push.md";
  f.vault.create(path, "upload", { mtime: 20 });
  const first = await f.start();
  await f.end(1, { needUploadCount: 1 });
  await f.page(0, 2, false);
  await f.receive("NoteSyncNeedPush", { path, pageIndex: 0 });
  assert(f.slots.has(path));
  const gate = Promise.withResolvers();
  f.vault.create = () => gate.promise;
  const pending = f.modify(1, 0);
  f.close();
  const next = await f.start();
  await f.end(0, { needUploadCount: 1 });
  await f.page(0, 1, true);
  await f.receive("NoteSyncNeedPush", { path, pageIndex: 0 });
  const before = [...f.acks];
  let conflicts = 0;
  f.ws.handleConflictError = () => conflicts++;
  f.wire("NoteSyncNeedPush", first.context, { path }, 530);
  f.wire("NoteSyncNeedPush", next.context, { path }, 530, "other");
  f.wire("NoteModifyAck", first.context, { path, lastTime: 5000 });
  f.wire("NoteSyncPage", first.context, { pageIndex: 1, totalCount: 0, isLast: true });
  gate.resolve();
  await pending;
  assert.equal(conflicts, 0);
  assert.equal(f.p.pendingNotePushPageIndex.get(path), 0);
  assert(f.slots.has(path));
  assert(f.p.pendingNoteModifies.has(path));
  assert.equal(f.p.noteSyncTasks.completed, 0);
  assert.deepEqual(f.acks, before);
  assert.equal(f.meta.lastNoteSyncTime, safe);
  f.wire("NoteModifyAck", next.context, { path, lastTime: 4000 });
  assert.equal(f.p.noteSyncTasks.completed, 1);
  assert.equal(f.slots.size, 0);
  assert.equal(f.meta.lastNoteSyncTime, boundary);
});

test("cancelled tombstone guard cannot turn uploads into a successful empty round", async () => {
  const f = fixture();
  f.meta.lastSyncSuccessTime = 1;
  await f.start();
  await f.end(0, { needUploadCount: 1 });
  assert.equal(f.p.noteSyncTasks.needUpload, 0);
  assert(f.p.offlineGuardSkippedThisRound);
  assert.equal(f.acks.length, 0);
  assert.equal((await f.start()).lastTime, safe);
  f.meta.lastSyncSuccessTime = Date.now();
  await f.end(0, { needUploadCount: 1 });
  assert.equal(f.p.noteSyncTasks.needUpload, 1);
  assert.equal(f.acks.at(-1)[1], -1);
});

test("cancel (also used by unload) and session reset invalidate in-flight writes", async () => {
  for (const reset of [cancelSync, p => p.resetSyncTasks()]) {
    const f = fixture();
    await f.start();
    await f.end(1);
    await f.page(0, 1, true);
    const gate = Promise.withResolvers();
    f.vault.create = () => gate.promise;
    const pending = f.modify(0, 0);
    reset(f.p);
    gate.resolve();
    await pending;
    assert.equal(f.p.noteSyncTasks.completed, 0);
    assert.equal((await f.start()).lastTime, safe);
  }
});

test("cache-miss zero End resets missing pages but cannot invalidate fully delivered pages", async () => {
  for (const delivered of [false, true]) {
    const f = fixture();
    await f.start();
    await f.end(2);
    await f.page(0, 1, false);
    await f.modify(0, 0);
    if (delivered) await f.page(1, 1, true);
    await f.end(0, { lastTime: 0 });
    if (delivered) {
      assert.equal(f.meta.lastNoteSyncTime, safe);
      await f.modify(1, 1);
      assert.equal(f.meta.lastNoteSyncTime, boundary);
    } else {
      const count = f.acks.length;
      f.p.progressTracker.onStagnationTimeout("note");
      assert.equal(f.acks.length, count);
      assert.equal((await f.start()).lastTime, 0);
    }
  }
});

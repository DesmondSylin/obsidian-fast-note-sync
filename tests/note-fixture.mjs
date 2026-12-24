import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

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
    app: { vault, saveLocalStorage: noop }, progressTracker: tracker, syncPageStateMap: new Map(),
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

export {cancelSync, fixture, source, safe, boundary, sha, load, modules, TFile};

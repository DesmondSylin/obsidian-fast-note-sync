import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
const source = fs.readFileSync(new URL("../src/lib/sync/operator_config.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const exports = {};
vm.runInNewContext(compiled, { exports, require: () => ({ hashContent: value => `hash:${value}` }), Date, Promise });
const sent = [], applied = [], completed = [];
const plugin = {
    settings: { pdfSyncEnabled: true, readonlySyncEnabled: false, vault: "test" },
    pendingConfigModifies: new Map(),
    localStorageManager: { getItemValue: () => "local", savePending() {}, async getStorageConfigs() { return [{ path: "_localStorage/pdfjs.history", mtime: 10 }]; }, async handleReceivedUpdate(path, content) { applied.push({ path, content }); } },
    concurrencyLimiter: { async waitForSlot() {} },
    websocket: { SendMessage(action, data) { sent.push({ action, data }); } },
    pdfHashManager: { setFileHash() {} },
    recordSyncCompleted(type, page) { completed.push({ type, page }); },
    app: { vault: { adapter: new Proxy({}, { get() { throw new Error("PDF channel accessed filesystem"); } }) } }
};
await exports.configModify(".obsidian/app.json", plugin, true, "{}");
await exports.configModify("_localStorage/other", plugin, false, "{}");
assert.equal(sent.length, 0);
await exports.configModify("_localStorage/pdfjs.history", plugin, false, "local");
assert.equal(sent.length, 1);
assert.ok(sent.every(message => message.data.path.startsWith("_localStorage/")));
plugin.settings.readonlySyncEnabled = true;
await exports.configModify("_localStorage/pdfjs.history", plugin, false, "new");
assert.equal(sent.length, 1);
await exports.receiveConfigSyncModify({ path: "_localStorage/pdfjs.history", content: "remote", contentHash: "hash", mtime: 20, pageIndex: 3 }, plugin);
assert.equal(applied.length, 1);
await exports.receiveConfigSyncModify({ path: ".obsidian/app.json", content: "{}", mtime: 30 }, plugin);
assert.equal(applied.length, 1);
plugin.settings.pdfSyncEnabled = false;
await exports.configModify("_localStorage/pdfjs.history", plugin, false, "new");
await exports.receiveConfigSyncModify({ path: "_localStorage/pdfjs.history", content: "ignored", mtime: 40 }, plugin);
assert.equal(applied.length, 1);
assert.equal(sent.length, 1);
assert.equal(completed.length, 3);
console.log("PDF switch, readonly receive and filesystem isolation passed");

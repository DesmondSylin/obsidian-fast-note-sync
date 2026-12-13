import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import React from "react";
import Renderer, { act } from "react-test-renderer";
const require = createRequire(import.meta.url);
const bundle = await build({
    stdin: { contents: 'export { SystemSyncPanel } from "./src/views/system-sync-view"; export { SystemSyncClient } from "./src/lib/system_sync/client";', resolveDir: new URL("../", import.meta.url).pathname },
    bundle: true, write: false, platform: "node", format: "cjs", external: ["react", "react-dom/client"],
    plugins: [{ name: "host", setup(b) {
        b.onResolve({ filter: /^(obsidian)$|\/i18n\/lang$|\/utils\/helpers$|\/sync\/sync_log_manager$|\/system_sync\/operations$/ }, args => ({ path: args.path, namespace: "host" }));
        b.onLoad({ filter: /.*/, namespace: "host" }, ({ path }) => ({ contents:
            path === "obsidian" ? `export class App {} export class ItemView {} export class WorkspaceLeaf {} export const Platform={isMobile:false}; export class Notice {constructor(message){globalThis.notices.push(message)}} export class Modal { constructor(){this.titleEl={setText(){}};this.contentEl={createEl:()=>({value:globalThis.dialogValue,setAttribute(){},focus(){}}),createDiv:()=>({createEl:()=>({addEventListener:(_,fn)=>{if(!this.first)this.first=fn}})}),empty(){}}} open(){this.onOpen(); this.first()} close(){this.onClose()} }` :
            path.endsWith("/lang") ? 'export const $ = key => key;' :
            path.endsWith("/helpers") ? 'export const getConfigSyncCustomDirs=()=>[]; export const parseRules=()=>[];' :
            path.endsWith("/sync_log_manager") ? 'export const SyncLogManager={getInstance:()=>({addLog(){}})};' :
            'export class SystemOperations {constructor(client,adapter,host){globalThis.operationHost=host}}', loader: "js" }));
    }}],
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
const { SystemSyncPanel, SystemSyncClient } = module.exports;
globalThis.window = globalThis;
globalThis.notices = [];
globalThis.dialogValue = "P1";
let profiles = [{ id: 1, name: "P1" }, { id: 2, name: "P2" }];
let historyDeferred;
let listRequests = 0;
const client = new SystemSyncClient({ send(){}, binary(){} }, () => "acceptance");
client.request = async (action) => {
    if (action === "SysProfileList") { listRequests++; return { profiles }; }
    if (action === "SysUnitList") return { units: [{ category: "snippets", unit_key: "snippets/a.css", event: "upload", current_version_id: 1, unit_hash: "hash", size: 1 }] };
    if (action === "SysHistoryList") return historyDeferred ? historyDeferred.promise : { versions: [{ id: 1, event: "backup", created_at: "2026-12-11", client_name: "A" }] };
    if (action === "SysProfileCreate" || action === "SysProfileRename") throw new Error("system_profile_name_exists");
    throw Error(action);
};
let themeCalls = 0;
const storage = new Map();
const plugin = {
    websocket: { systemSync: client }, settings: { api: "test", vault: "acceptance" },
    localStorageManager: { getMetadata: () => "A" },
    app: {
        loadLocalStorage: key => storage.get(key) ?? 1, saveLocalStorage: (key, value) => storage.set(key, value),
        vault: { configDir: ".obsidian", adapter: { async stat(){return null}, async exists(){return false}, async list(){return {files:[],folders:[]}} } },
        plugins: { enabledPlugins: new Set() },
        customCss: { theme: "Foo", setTheme(){themeCalls++}, async readSnippets(){} },
    },
};
let tree;
const button = label => tree.root.findAllByType("button").find(n => n.children.join("") === `system_sync.${label}`);
const text = () => JSON.stringify(tree.toJSON());
await act(async () => { tree = Renderer.create(React.createElement(SystemSyncPanel, { plugin })); });
assert.match(text(), /system_sync.unsupported/);
assert.equal(listRequests, 0);
await act(async () => client.negotiate({ systemFileSync: true }));
assert.doesNotMatch(text(), /system_sync.unsupported/);
assert.ok(listRequests > 0);
await act(async () => button("snippets").props.onClick());
assert.ok(button("history"), text());
await act(async () => button("history").props.onClick());
assert.ok(button("restore"));
assert.match(text(), /system_sync.backup/);
// Successful theme hot apply must not require optional onConfigChange.
await globalThis.operationHost.apply([{ category: "themes", unit_key: "themes/Foo" }]);
assert.equal(themeCalls, 1);
for (const action of ["create_profile", "rename_profile"]) {
    await act(async () => button(action).props.onClick());
    assert.match(text(), /system_sync.profile_name_exists/);
    assert.doesNotMatch(text(), /system_profile_name_exists/);
}
// Selected profile deleted on another device: clear history and all restore actions.
profiles = [{ id: 2, name: "P2" }];
await act(async () => button("recalculate").props.onClick());
assert.equal(button("restore"), undefined);
assert.equal(storage.values().next().value, null);
await act(async () => tree.root.findByType("select").props.onChange({ target: { value: "2" } }));
let resolve;
historyDeferred = { promise: new Promise(r => { resolve = r; }) };
await act(async () => button("history").props.onClick());
await act(async () => client.disconnect());
await act(async () => resolve({ versions: [{ id: 99, event: "upload" }] }));
assert.match(text(), /system_sync.unsupported/);
historyDeferred = undefined;
await act(async () => client.negotiate({ systemFileSync: true }));
assert.equal(button("restore"), undefined, "old history must not reappear after reconnect");
await act(async () => tree.unmount());
client.negotiate({ systemFileSync: true });
console.log("System sync React view: late negotiation, reconnect, deleted profile, stale history, duplicate messages, and theme adapter passed");

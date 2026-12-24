import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { customTag, compareCustom } from "../src/lib/plugin_version.ts";

for (const [a,b,expected] of JSON.parse(readFileSync("tests/plugin-version.json"))) {
    assert.equal(Boolean(customTag(a)), expected !== null, a);
    assert.equal(compareCustom(a,b), expected, a);
    if (expected !== null) assert.equal(compareCustom(b,a), -expected || 0);
}

import ts from "typescript";
import * as versions from "../src/lib/plugin_version.ts";
function load(file, deps) {
    const {outputText} = ts.transpileModule(readFileSync("src/lib/"+file+".ts","utf8"), {
        compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    });
    const out = {};
    new Function("exports","require",outputText)(out, name => deps[name] ?? {});
    return out;
}
const {VersionManager} = load("utils/version_manager", {
    "../plugin_version": versions, "./helpers": {isVersionNew: (a,b) => a < b}
});
const {WebSocketManager} = load("sync/websocket_manager", {
    "./websocket_action": load("sync/websocket_action",{}),
    "./websocket_client": { WebSocketClient: class { registerBinaryHandler() {} isConnected(){return true} } },
    "../system_sync/client": {SystemSyncClient: class {receive(){return false}}},
    "./sync_log_manager": {SyncLogManager:{getInstance:()=>({logReceivedMessage(){}})}}
});
const metadata = {pluginVersionNewName:"3.0.0",pluginVersionNewLink:"old",serverVersion:"1.0.0"};
const plugin = {manifest:{version:"2.4.0-dv-2"},runWsApi:"ws://one",
    localStorageManager:{getMetadata:k=>metadata[k],setMetadata:(k,v)=>metadata[k]=v}};
const ws = plugin.websocket = new WebSocketManager(plugin);
const manager = plugin.versionManager = new VersionManager(plugin);
assert.equal(metadata.pluginVersionNewLink,"");
const update = {pluginVersionNewName:"2.4.0-dv-11",pluginVersionIsNew:true,pluginVersionNewLink:"https://invalid",
    versionNewName:"2.0.0",versionIsNew:true,
    pluginVersionHistory:["9","10","9","2","11","12","0"].map(n=>({version:"2.4.0-dv-"+n}))};
const send = (client,data) => client.handleStructuredMessage("ClientInfo",{code:200,data});
send(ws,update);
assert.equal(manager.isPluginNew(),true);
assert.equal(manager.isServerNew(),true);
assert.deepEqual(manager.getVersionData().plugin.history.map(h=>h.version),["2.4.0-dv-10","2.4.0-dv-9"]);
assert.ok(!manager.getVersionData().plugin.link.includes("invalid"));
plugin.runWsApi = "ws://two";
assert.equal(manager.isPluginNew(),false);
const next = plugin.websocket = new WebSocketManager(plugin);
manager.clearPluginUpdate();
send(ws,update);
assert.equal(manager.isPluginNew(),false);
for(const value of [{},null,{...update,pluginVersionNewName:"3.0.0"},{...update,pluginVersionIsNew:undefined}]){
    send(next,update);
    send(next,value);
    assert.equal(manager.isPluginNew(),false);
    assert.equal(metadata.pluginVersionNewName+metadata.pluginVersionNewLink,"");
    assert.equal(metadata.pluginVersionHistory,"[]");
}

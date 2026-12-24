import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as fflate from "fflate";
import * as versions from "../src/lib/plugin_version.ts";
import { build } from "esbuild";

const bundle = await build({entryPoints:["src/lib/system_sync/scanner.ts"],bundle:true,write:false,format:"esm"});
const {SystemScanner} = await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const id = "fast-note-sync", old = "2.4.0-dv-2", tag = "2.4.0-dv-3";
const dir = ".custom/plugins/"+id, backup = dir+"/update-backup/"+old;
const zip = "fast-note-sync-v"+tag+".zip";
const requests = ["https://api.github.com/repos/"+versions.releaseRepo+"/releases/tags/"+tag,
    "https://github.com/"+versions.releaseRepo+"/releases/download/"+tag+"/"+zip];
const encode = s => new TextEncoder().encode(s);
const manifest = {id,version:tag,minAppVersion:"1.8.7"};
const pack = (changes={}, override={}) => fflate.zipSync({
    "main.js":encode("new js"), "styles.css":encode("new css"),
    "manifest.json":encode(JSON.stringify({...manifest,...override})), ...changes
});
function load(path,deps) {
    const out = {};
    const {outputText} = ts.transpileModule(readFileSync("src/lib/"+path+".ts","utf8"),{
        compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    });
    new Function("exports","require",outputText)(out,k=>deps[k]??{});
    return out;
}
function fixture() {
    const controller = new AbortController();
    const state = {confirm:true,requests:[],writes:[],notices:[],archive:pack(),controller,
        release:{tag_name:tag,draft:false,prerelease:false,assets:[{name:zip,state:"uploaded"}]}};
    const deps = {
        obsidian:{
            requireApiVersion:v=>v==="1.8.7",
            requestUrl:async ({url})=>{
                state.requests.push(url);
                if(url===requests[0])return {status:state.status??200,json:state.release};
                assert.equal(url,requests[1]);
                if(state.downloadError)throw Error("offline");
                return {status:200,arrayBuffer:state.archive.buffer};
            }
        },
        "../views/confirm-modal":{ConfirmModal:class {
            constructor(app,title,message,yes,a,b,c,no){this.open=()=>state.confirm?yes():no()}
        }},
        "../i18n/lang":{$:k=>k},
        "./utils/helpers":{getPluginDir:()=>dir,showSyncNotice:v=>state.notices.push(v)},
        "./plugin_version":versions,"../plugin_version":versions,fflate
    };
    deps["../plugin_install"]=load("plugin_install",deps);
    const {VersionManager}=load("utils/version_manager",deps);
    const files = state.files = new Map(Object.entries({
        "main.js":"old js","styles.css":"old css","manifest.json":JSON.stringify({...manifest,version:old}),
        "data.json":"identity and settings","cursor.json":"pending","mirror":"local"
    }).map(([key,value])=>[dir+"/"+key,encode(value).buffer]));
    state.hashes=()=>[...files].map(([k,v])=>[k,createHash("sha256").update(new Uint8Array(v)).digest("hex")]);
    state.original=state.hashes();
    const folders=new Set([".custom",".custom/plugins",dir]);
    const adapter={
        exists:async p=>folders.has(p),
        mkdir:async p=>{state.writes.push(p);folders.add(p)},
        rmdir:async p=>{for(const k of files.keys())if(k.startsWith(p+"/"))files.delete(k);folders.delete(p)},
        write:async(p,v)=>adapter.writeBinary(p,encode(v).buffer),
        writeBinary:async(p,v)=>{
            state.writes.push(p);
            files.set(p,v.slice(0));
            await state.onWrite?.(p);
        },
        readBinary:async p=>state.badRead===p?new ArrayBuffer(0):files.get(p).slice(0),
        stat:async p=>folders.has(p)?{type:"folder"}:null,
        list:async p=>{
            const direct=k=>k.slice(0,k.lastIndexOf("/"))===p;
            return {folders:[...folders].filter(direct),files:[...files.keys()].filter(direct)};
        }
    };
    const metadata = {};
    const plugin={app:{vault:{adapter}},manifest:{id,version:old},settings:{updateSource:"cnb"},
        websocket:{isConnected:()=>true},runWsApi:"ws://example",
        localStorageManager:{getMetadata:k=>metadata[k],setMetadata:(k,v)=>metadata[k]=v}};
    const plugins=state.plugins=plugin.app.plugins={
        enabledPlugins:new Set([id]),plugins:{[id]:plugin},
        disablePlugin:async()=>{delete plugins.plugins[id];plugins.enabledPlugins.delete(id)},
        loadManifests:async()=>{if(state.failReload){state.failReload=false;throw Error("reload")}},
        enablePlugin:async()=>{
            const active=JSON.parse(new TextDecoder().decode(files.get(dir+"/manifest.json")));
            if(state.wrong && active.version===tag)active.version="incorrect";
            plugins.plugins[id]={manifest:active};plugins.enabledPlugins.add(id);
        }
    };
    const manager=new VersionManager(plugin);
    manager.updateFromClientInfo({pluginVersionNewName:tag,pluginVersionIsNew:true,pluginVersionNewLink:"https://example.invalid"});
    state.run=target=>manager.upgradePlugin(()=>{},controller.signal,target);
    state.scan=()=>new SystemScanner(adapter,{}).scan(".custom",[]);
    state.unchanged=()=>{
        assert.deepEqual(state.hashes(),state.original);
        assert.equal(plugins.plugins[id].manifest.version,old);
        assert.ok(plugins.enabledPlugins.has(id));
        assert.deepEqual(state.notices,[]);
    };
    return state;
}
for(const target of [old,"2.4.0-dv-1","2.5.0","v"+tag,"dv-3","../bad"]){
    const s=fixture();await assert.rejects(s.run(target));assert.deepEqual(s.requests,[]);s.unchanged();
}
for(const target of [undefined,tag]){
    const s=fixture();s.confirm=false;
    assert.equal(await s.run(target),false);assert.deepEqual(s.requests,[]);assert.deepEqual(s.writes,[]);s.unchanged();
    s.confirm=true;
    const first=s.run(target);
    await assert.rejects(s.run(tag));
    assert.equal(await first,true);
    assert.deepEqual(s.requests,requests);
    assert.equal(s.plugins.plugins[id].manifest.version,tag);
    assert.ok(s.notices[0].includes(tag));
    assert.deepEqual(s.hashes().slice(3),s.original.slice(3));
}
for(const change of [{status:404},{draft:true},{prerelease:true},{assets:[]},{tag_name:old}]){
    const s=fixture();Object.assign(s.release,change);s.status=change.status;
    await assert.rejects(s.run());assert.deepEqual(s.requests,requests.slice(0,1));assert.deepEqual(s.writes,[]);s.unchanged();
}
const duplicate=pack({"copy.js":encode("x")});
const rename=pack({"copy.js":encode("x")});
const raw=fflate.unzipSync(rename);
delete raw["main.js"];
raw["main.js"]=encode("x");
delete raw["styles.css"];
const repeated=Buffer.from(fflate.zipSync(raw));
for(let i=repeated.indexOf("copy.js");i>=0;i=repeated.indexOf("copy.js"))repeated.write("main.js",i);
const corrupt=pack();corrupt[37]^=1;
for(const archive of [duplicate, repeated, corrupt, new Uint8Array([1]),fflate.zipSync({"main.js":encode("x")}),
    pack({"main.js":encode("")}),pack({"data.json":encode("x")}),pack({"manifest.json":encode("{")}),
    ...["../main.js","/main.js","sub/","./main.js"].map(path=>pack({[path]:encode("x")})),
    ...[{id:"wrong"},{version:old},{minAppVersion:"99.0.0"},{minAppVersion:""}].map(m=>pack({},m))]){
    const s=fixture();s.archive=Uint8Array.from(archive);
    await assert.rejects(s.run());assert.deepEqual(s.writes,[]);s.unchanged();
}
for(const change of [{downloadError:true},{failReload:true},{wrong:true},{badRead:backup+"/main.js"}]){
    const s=Object.assign(fixture(),change);
    await assert.rejects(s.run());s.unchanged();
    if(change.badRead)assert.ok(s.writes.every(p=>p.startsWith(dir+"/update-backup")));
}
for(const path of [backup+"/styles.css",...["main.js","styles.css","manifest.json"].map(f=>dir+"/"+f),"cancel"]){
    const s=fixture();
    s.onWrite=async p=>{
        if(p===path){s.onWrite=null;throw Error("write")}
        if(path==="cancel" && p===dir+"/main.js")s.controller.abort();
    };
    await assert.rejects(s.run());s.unchanged();
    if(path.startsWith(backup))assert.ok(s.writes.every(p=>p.startsWith(dir+"/update-backup")));
}
{
    const s=fixture();
    s.onWrite=p=>{if(p===dir+"/main.js")throw Error("disk")};
    const recovery=e=>e.message.includes(backup)&&e.message.includes("version_recovery");
    await assert.rejects(s.run(),recovery);
    assert.equal(s.hashes().filter(([k])=>k.startsWith(backup+"/")).length,4);
    assert.deepEqual(await s.scan(),[]);
    const before=s.hashes();s.writes=[];s.onWrite=null;
    await assert.rejects(s.run(),recovery);
    assert.deepEqual(s.writes,[]);assert.deepEqual(s.hashes(),before);
    await s.plugins.plugins[id].app.vault.adapter.rmdir(backup,true);
    assert.equal(await s.run(),true);
}
console.log("Plugin install tests passed");

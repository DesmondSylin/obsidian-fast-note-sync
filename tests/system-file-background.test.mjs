import assert from "node:assert/strict";
import { fakeServer, loadView, memoryVault, mount, encode, decode, resetGlobals } from "./helpers/system-view-harness.mjs";
const lib=await loadView({realOperations:true});
let now=0;
Object.defineProperty(globalThis,"performance",{value:{now:()=>now},configurable:true});
const key="snippets/a.css",path=".obsidian/"+key;
for(const mode of ["restore","edit","equal","conflict","off","readonly"]){
    resetGlobals();now=0;
    const server=fakeServer(lib);
    const unit=await server.unit(key,{"a.css":"v5"});
    const older=await server.version(unit.id,{"a.css":mode==="equal"?"v5":"v3"},{id:3});
    const current=server.versions.get(unit.current_version_id);
    server.versions.set(5,current);current.version.id=5;unit.current_version_id=5;
    server.historyHash=true;
    server.overrides.SysUnitAutoCommit=async m=>{
        assert.equal(m.expected_version_id,5);
        const content=decode(server.blobs.get(m.files[0].blob_hash));
        assert.equal(content,mode==="edit"?"edit":"v3");
        const version=await server.version(unit.id,{"a.css":content},{id:6});
        unit.unit_hash=version.unit_hash;unit.current_version_id=6;
        return {version};
    };
    const view=await mount(lib,{server,vault:memoryVault({[path]:"v5"}),auto:true,readOnly:mode==="readonly"});
    const auto=view.plugin.systemCoordinator;
    await view.unmount();
    await auto.enable(key,async()=>undefined);
    if(mode==="off")auto.off(key);
    const reading=await auto.read(key);
    const row={local:reading.local,remote:unit,unit_key:key,category:"snippets",state:"equal"};
    auto.background.host.confirm=async()=>"continue";
    await auto.ops.execute(1,[row],"download",{versionId:older.id});
    await auto.completed(1,row,"restore",older);
    await auto.refresh();
    if(mode==="edit"){now=40000;view.vault.disk.set(path,encode("edit"));auto.raw(path);await auto.refresh();}
    if(mode==="conflict"){unit.unit_hash="other";unit.current_version_id=7;}
    now+=59999;await auto.refresh();assert.equal(server.actions("SysUnitAutoCommit").length,0);
    now++;await auto.refresh();
    assert.equal(server.actions("SysUnitAutoCommit").length,Number(["restore","edit"].includes(mode)),mode);
    if(mode==="conflict")assert.equal(auto.units.get(key).phase,"conflict");
    if(mode==="restore")assert.equal(auto.units.get(key).base.version,6);
    auto.dispose();
}
{
    resetGlobals();
    const server=fakeServer(lib);
    const unit=await server.unit(key,{"a.css":"v1"});
    const view=await mount(lib,{server,vault:memoryVault({[path]:"v1"}),auto:true});
    const auto=view.plugin.systemCoordinator;
    await view.unmount();
    const events=new Set();
    view.plugin.app.vault.on=(event,fn)=>{assert.equal(event,"raw");events.add(fn);return fn;};
    view.plugin.app.vault.offref=fn=>events.delete(fn);
    const intervals=new Map(),set=window.setInterval,clear=window.clearInterval;
    window.setInterval=(fn,ms)=>{assert.equal(ms,300000);intervals.set(1,fn);return 1;};
    window.clearInterval=id=>intervals.delete(id);
    auto.start();auto.start();
    const tick=()=>new Promise(resolve=>setTimeout(resolve,160));
    await tick();assert.equal(events.size,1);
    await auto.enable(key,async()=>undefined);
    assert.equal(server.actions("SysUnitList").filter(x=>x.watch).length,1);
    const update=async text=>{
        const v=await server.version(unit.id,{"a.css":text});
        unit.unit_hash=v.unit_hash;unit.current_version_id=v.id;
    };
    server.historyHash=true;
    await update("v2");
    const push=id=>view.client.receive("SysUnitChanged","",true,{units:[{profile_id:1,unit_key:key,current_version_id:id}]},"","","acceptance");
    push(7);push(6);push(7);await tick();
    assert.equal(decode(view.vault.disk.get(path)),"v2");assert.equal(view.vault.writes.length,1);
    view.plugin.settings.manualSyncEnabled=true;auto.settingsChanged();await tick();
    await update("v3");push(8);intervals.get(1)();await tick();assert.equal(view.vault.writes.length,1);
    view.plugin.settings.manualSyncEnabled=false;auto.settingsChanged();await tick();assert.equal(view.vault.writes.length,2);
    await update("v4");intervals.get(1)();await tick();assert.equal(view.vault.writes.length,3);
    view.client.disconnect();await update("v5");push(9);await tick();assert.equal(view.vault.writes.length,3);
    view.client.negotiate({systemFileSync:true});await tick();assert.equal(view.vault.writes.length,3);
    view.client.negotiate({systemFileSync:true,systemFileAutoSync:1,systemFileAccountId:"1"});await tick();assert.equal(view.vault.writes.length,4);
    const calls=server.actions("SysProfileList").length;
    auto.resume();auto.resume();await tick();assert.equal(server.actions("SysProfileList").length,calls+1);
    auto.dispose();assert.equal(events.size,0);assert.equal(intervals.size,0);
    auto.start();await tick();assert.equal(events.size,1);auto.dispose();
    window.setInterval=set;window.clearInterval=clear;
}

for (const mode of ["created", "remote", "switch", "edit-after-write"]) {
    resetGlobals(); now = 0;
    const server = fakeServer(lib, { profiles: [{ id: 1, name: "P1" }, { id: 2, name: "P2" }] });
    const unit = await server.unit(key, { "a.css": "v1" });
    const vault = memoryVault(mode === "edit-after-write" ? { [path]: "v1" } : {});
    const view = await mount(lib, { server, vault, auto: true });
    await view.unmount();
    const auto = view.plugin.systemCoordinator;
    auto.ops.host.completed = auto.completed;
    if (mode === "edit-after-write") {
        await auto.enable(key, async () => undefined);
        const version = await server.version(unit.id, { "a.css": "v2" });
        unit.current_version_id = version.id;
        unit.unit_hash = version.unit_hash;
        server.historyHash = true;
        const write = vault.adapter.writeBinary;
        vault.adapter.writeBinary = async (...args) => { await write(...args); vault.disk.set(path, encode("user")); };
    }
    const { local, remote } = await auto.read(key);
    const row = { local, remote, unit_key: key, category: "snippets", state: local ? "different" : "remote-only" };
    const download = view.client.downloadBlob;
    let switching;
    view.client.downloadBlob = async (...args) => {
        if (mode === "created") vault.disk.set(path, encode("user"));
        if (mode === "remote") unit.current_version_id++;
        if (mode === "switch") switching = auto.select(2);
        return download(...args);
    };
    const operation = auto.ops.execute(1, [row], "download");
    if (mode === "edit-after-write") {
        await operation;
        await auto.refresh();
        assert.equal(auto.units.get(key).base.local, unit.unit_hash);
        assert.equal(auto.units.get(key).phase, "waiting");
        assert.ok(auto.units.get(key).pending);
    } else {
        await assert.rejects(operation, /unstable|cancelled/, mode);
        await switching;
        if (mode === "switch") assert.equal(auto.profile, 2);
        assert.equal(vault.writes.length, 0);
        if (mode === "created") assert.equal(decode(vault.disk.get(path)), "user");
    }
    auto.dispose();
}

for (const mode of ["lost-ack", "partial-write"]) {
    resetGlobals(); now = 0;
    const server = fakeServer(lib);
    const storage = new Map();
    const theme = "themes/X", file = ".obsidian/themes/X/a.css";
    const vault = memoryVault({ [file]: "original" });
    const unit = await server.unit(theme, { "a.css": "original" });
    const view = await mount(lib, { server, vault, storage, auto: true });
    await view.unmount();
    const auto = view.plugin.systemCoordinator;
    await auto.enable(theme, async () => undefined);
    const publish = async contents => {
        const version = await server.version(unit.id, contents);
        unit.current_version_id = version.id;
        unit.unit_hash = version.unit_hash;
        server.history.get(theme).push(version);
    };
    if (mode === "lost-ack") {
        auto.start();
        server.overrides.SysUnitAutoCommit = async data => {
            assert.equal(data.expected_version_id, unit.current_version_id);
            await publish({ "a.css": decode(server.blobs.get(data.files[0].blob_hash)) });
            view.client.disconnect();
            throw new Error("ACK lost");
        };
        vault.disk.set(file, encode("edited"));
        await auto.refresh();
        now = 60000;
        await auto.refresh();
        assert.equal(server.history.get(theme).length, 2);
        view.client.negotiate({ systemFileSync: true, systemFileAutoSync: 1, systemFileAccountId: "1" });
        await auto.refresh();
        now += 300000;
        await auto.refresh();
        assert.equal(auto.units.get(theme).base.version, unit.current_version_id);
        assert.equal(auto.units.get(theme).phase, "idle");
        assert.equal(server.actions("SysUnitAutoCommit").length, 1);
        assert.equal(server.history.get(theme).length, 2);
        auto.dispose();
    } else {
        server.historyHash = true;
        await publish({ "a.css": "new", "b.css": "second" });
        const write = vault.adapter.writeBinary;
        vault.adapter.writeBinary = async (...args) => {
            if (vault.writes.length) throw new Error("disk full");
            await write(...args);
        };
        await auto.refresh();
        assert.equal(vault.writes.length, 1);
        auto.dispose();
        vault.adapter.writeBinary = write;
        const restarted = await mount(lib, { server, vault, storage: structuredClone(storage), auto: true });
        await restarted.unmount();
        const fresh = restarted.plugin.systemCoordinator;
        now += 300000;
        await fresh.refresh();
        assert.equal(fresh.units.get(theme).phase, "incomplete");
        assert.equal(vault.writes.length, 1);
        assert.equal(server.actions("SysUnitPrepare").length, 0);
        assert.equal(server.history.get(theme).length, 2);
        fresh.dispose();
    }
}

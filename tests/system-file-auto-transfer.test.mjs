import assert from "node:assert/strict";
import { build } from "esbuild";
const source = ["client","locks","operations","auto-check","auto-queue","hasher"].map(name=>'export * from "./src/lib/system_sync/'+name+'";').join("\n");
const built=await build({stdin:{contents:source,resolveDir:process.cwd()},bundle:true,write:false,format:"esm"});
const {SystemSyncClient,AutoCheck,Stability,AutoQueue,SystemOperations,locksFor,hashFile,unitHash}=await import("data:text/javascript;base64,"+Buffer.from(built.outputFiles[0].contents).toString("base64"));
globalThis.window=globalThis;
const enc=s=>new TextEncoder().encode(s);
async function setup(key="themes/X"){
    let now=0;
    const root=".cfg/"+key.split("#")[0];
    const disk=new Map([[root+"/a.css","a"]]);
    const adapter={
        async stat(p){return disk.has(p)?{type:"file",size:enc(disk.get(p)).length,mtime:1}:[...disk.keys()].some(x=>x.startsWith(p+"/"))?{type:"folder"}:null;},
        async list(p){return {files:[...disk.keys()].filter(x=>x.startsWith(p+"/")),folders:[]};},
        async readBinary(p){return enc(disk.get(p)).buffer;},async mkdir(){},async rmdir(){},
        async writeBinary(p,v){h.writes++;disk.set(p,new TextDecoder().decode(v));},async remove(p){disk.delete(p);}
    };
    const session="0".repeat(36), calls=[];
    const h={disk,root,calls,writes:0,remote:[],readonly:false,adapter};
    const client=new SystemSyncClient({
        send(action,data){
            calls.push(action);
            let reply={};
            if(action==="SysUnitPrepare"){h.prepare?.();reply={missing:data.files.map(f=>f.blob_hash),session_id:session};}
            if(action==="SysUnitAutoCommit"){
                assert.equal(data.expected_version_id,h.expected??0);
                reply={version:{id:8,event:"upload",unit_hash:data.unit_hash}};
                if(h.stale){client.receive(action+"Ack",data.context,false,{},"localized","system_version_changed");return;}
                if(h.disconnect){client.disconnect();return;}
            }
            if(action==="SysUnitManifest")reply=h.manifest;
            if(action==="SysHistoryHash")reply={exists:!h.backup};
            if(action==="SysBlobDownload"){
                const bytes=h.bytes.get(data.hash);
                const frame=new Uint8Array(104+bytes.length);
                frame.set(enc(data.session_id));frame.set(enc(data.hash),40);frame.set(bytes,104);
                void client.receiveBinary(frame);h.download?.();
            }
            client.receive(action+"Ack",data.context,true,reply);
        },
        binary(frame){
            calls.push("blob");
            client.receive("SysBlobUploadAck",session,true,{hash:new TextDecoder().decode(frame.slice(40,104))});
        }
    },()=>"v");
    client.negotiate({systemFileSync:true,systemFileAutoSync:1,systemFileAccountId:"1"});
    const check=new AutoCheck(adapter);
    const read=()=>check.read(key,".cfg",[],false,h.limit??1000,h.remote);
    const ops=new SystemOperations(client,adapter,{readOnly:()=>h.readonly,configDir:()=>".cfg",otherDirs:()=>[],mobile:()=>false,enabledPlugins:()=>new Set(["fast-note-sync"]),log(){},async apply(){},async confirm(){return "continue";}});
    const unit={};
    const queue=new AutoQueue(new Map([[key,unit]]),{active:()=>true,read,save(){},lock:(k,work)=>locksFor(adapter).run(k,work),
        transfer:async(k,u,r,d,guard)=>{await ops[d==="upload"?"autoUpload":"autoDownload"](1,u,r,{guard,read,save(){}});}
    },new Stability(()=>now,()=>now));
    return Object.assign(h,{queue,client,unit,read,ops,run:async t=>{now=t;await queue.run(key);}});
}
for(const mode of ["ok","readonly","modify","add","remove","stale","disconnect","oversize","missing","program"]){
    const h=await setup(mode==="program"?"plugins/x#data":undefined);
    if(mode==="program"){
        h.disk.clear();h.disk.set(h.root+"/manifest.json",'{"id":"x"}');h.disk.set(h.root+"/main.js","code");
    }
    if(mode==="missing"){h.unit.base=(await h.read()).pair;h.disk.clear();}
    if(mode==="oversize")h.limit=0;
    h[mode]=true;
    h.prepare=()=>{
        if(mode==="modify")h.disk.set(h.root+"/a.css","b");
        if(mode==="add")h.disk.set(h.root+"/b.css","b");
        if(mode==="remove")h.disk.clear();
    };
    await h.run(0);await h.run(59000);assert.deepEqual(h.calls,[]);
    if(mode==="program")h.disk.set(h.root+"/main.js","new");
    await h.run(60000);
    if(["ok","stale","disconnect"].includes(mode))assert.deepEqual(h.calls,["SysUnitPrepare","blob","SysUnitAutoCommit"]);
    else if(["modify","add","remove"].includes(mode))assert.ok(!h.calls.includes("SysUnitAutoCommit"));
    else assert.deepEqual(h.calls,[]);
    assert.equal(h.unit.base?.version===8,mode==="ok");
    h.queue.dispose();
}
for(const mode of ["single","batch","restore"]){
    const h=await setup();
    const {local}=await h.read();
    const row={...local,local,state:"local-only"};
    await h.run(0);
    let unlock,started;
    const gate=new Promise(resolve=>unlock=resolve);
    const entered=new Promise(resolve=>started=resolve);
    const upload=h.ops.autoUpload.bind(h.ops);
    h.ops.autoUpload=async(...args)=>{started();await gate;await upload(...args);};
    const pending=h.run(60000);await entered;
    const manual=h.ops.execute(1,[row],mode==="restore"?"download":"upload",{batch:mode==="batch",versionId:mode==="restore"?3:undefined}).catch(()=>{});
    await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(h.calls,[]);
    unlock();await Promise.all([manual,pending]);
    assert.deepEqual(h.calls.slice(0,3),["SysUnitPrepare","blob","SysUnitAutoCommit"]);
    assert.equal(h.calls[3],mode==="restore"?"SysUnitManifest":"SysUnitPrepare");
    h.queue.dispose();
}
async function remote(h,contents,key="themes/X",category="themes"){
    const files=[];h.bytes=new Map();
    for(const [rel_path,text] of Object.entries(contents)){
        const bytes=enc(text),hashes=await hashFile(rel_path,bytes);
        h.bytes.set(hashes.blob_hash,bytes);
        files.push({...hashes,rel_path,size:bytes.length,mtime:1});
    }
    const unit_hash=await unitHash(files);
    h.remote=[{id:1,unit_key:key,category,current_version_id:2,event:"upload",unit_hash,size:files.reduce((n,f)=>n+f.size,0)}];
    h.manifest={version:{id:2,unit_id:1,event:"upload",unit_hash},files};
}
for(const mode of ["ok","local","remote","backup","escape","size","corrupt","manifest","missing","readonly","incomplete"]){
    const h=await setup();
    h.unit.base={...(await h.read()).pair,remote:"old",version:1};
    await remote(h,{"a.css":"new","b.css":"second"});
    if(mode==="escape")h.manifest.files[0].rel_path="../escape";
    if(mode==="size")h.limit=2;
    if(mode==="corrupt")h.bytes.set(h.manifest.files[0].blob_hash,enc("bad"));
    if(mode==="manifest")h.manifest.version.unit_id=2;
    if(mode==="backup")h.backup=true;
    if(mode==="readonly")h.readonly=true;
    if(mode==="missing")h.disk.clear();
    if(mode==="incomplete"){
        const write=h.adapter.writeBinary;
        h.adapter.writeBinary=async(p,v)=>{if(h.writes)throw Error("io");await write(p,v);};
    }
    h.download=()=>{
        if(mode==="local")h.disk.set(h.root+"/a.css","user");
        if(mode==="remote")h.remote[0].current_version_id++;
    };
    await h.run(0);
    if(["ok","readonly"].includes(mode)){
        assert.equal(h.writes,2);assert.equal(h.unit.base.version,2);
        await h.run(300000);assert.equal(h.writes,2);
    }else if(mode==="incomplete"){
        assert.ok(h.unit.incomplete);assert.equal(h.writes,1);
        await h.run(300000);assert.equal(h.unit.phase,"incomplete");
    }else assert.equal(h.writes,0,mode);
    if(mode==="backup")assert.equal(h.unit.phase,"backup");
    if(["size","missing","backup"].includes(mode))assert.ok(!h.calls.includes("SysBlobDownload"));
    assert.ok(!h.calls.includes("SysUnitPrepare"));h.queue.dispose();
}
for(const mode of ["single","batch","restore"]){
    const h=await setup();
    const {local,pair}=await h.read();
    h.unit.base={...pair,remote:"old",version:1};
    await remote(h,{"a.css":"new"});
    let unlock,started;
    const gate=new Promise(resolve=>unlock=resolve),entered=new Promise(resolve=>started=resolve);
    const download=h.ops.autoDownload.bind(h.ops);
    h.ops.autoDownload=async(...args)=>{started();await gate;await download(...args);};
    const pending=h.run(0);await entered;
    const manual=h.ops.execute(1,[{...local,local,state:"different",remote:h.remote[0]}],"download",{batch:mode==="batch",versionId:mode==="restore"?2:undefined}).catch(()=>{});
    await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(h.calls,[]);
    unlock();await Promise.all([manual,pending]);assert.equal(h.writes,1);h.queue.dispose();
}
{
    const key="root/community-plugins.json",h=await setup(key);
    h.disk.clear();
    await remote(h,{"community-plugins.json":'["other"]'},key,"system");
    await h.run(0);
    assert.deepEqual(JSON.parse(h.disk.get(".cfg/community-plugins.json")),["other","fast-note-sync"]);
    await h.run(1);assert.equal(h.writes,1);
    h.disk.set(".cfg/community-plugins.json",'["new","fast-note-sync"]');
    h.expected=2;
    await h.run(2);await h.run(60002);
    assert.equal(h.calls.filter(a=>a==="SysUnitAutoCommit").length,1);
    h.queue.dispose();
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, safe, boundary, sha, load, modules } from "./note-fixture.mjs";

const path = "a.md";
const remote = {path, content:"V3", contentHash:sha("V3"), mtime:3000, lastTime:3000};
function setup() {
  const f = fixture();
  const bases = f.bases = new Map([[path,sha("V1")]]);
  f.vault.create(path,"V1",{mtime:1500,size:2,ctime:10});
  Object.assign(f.p.fileHashManager,{
    getPathHash:key=>bases.get(key) ?? null,
    setFileHash:(key,hash)=>bases.set(key,hash),
    removeFileHash:key=>bases.delete(key),
  });
  const store=f.store=new Map();
  f.p.app.loadLocalStorage=k=>store.get(k);
  f.p.app.saveLocalStorage=(k,v)=>store.set(k,v);
  f.p.statusBarManager={updateConflictBadge(){}};
  f.p.localStorageManager.setConflictedPaths=()=>{};
  Object.assign(f.vault.adapter,{mkdir(){},write(k,v){store.set(k,v)},exists:k=>store.has(k),remove:k=>store.delete(k)});
  return f;
}
test("batch distinguishes unchanged, edited and unbased notes",async()=>{
  const f=setup();
  for(const key of ["b.md","c.md"]) f.vault.create(key,"edited",{mtime:1600,size:6});
  f.bases.set("b.md",sha("old"));
  assert.equal((await f.start()).notes.length,3);
  assert.deepEqual([...f.p.pendingNoteModifies.keys()].sort(),["b.md","c.md"]);
});
test("unscoped broadcast is skipped and the next page delivers V3",async()=>{
  const f=setup();
  await f.start();
  f.wire("NoteSyncModify","",remote);
  await f.end(0);
  assert.equal(f.files.get(path).content,"V1");
  assert.equal(f.meta.lastNoteSyncTime,boundary);
  assert(boundary<remote.lastTime);
  f.close();
  await f.start();
  await f.end(1);
  await f.page(0,1,true);
  await f.receive("NoteSyncModify",{...remote,pageIndex:0});
  assert.equal(f.files.get(path).content,"V3");
  assert.equal(f.bases.get(path),remote.contentHash);
  assert.equal(f.p.conflictedPaths.size,0);
});

async function upload(f){
  await f.start();
  await f.end(0,{needUploadCount:1});
  await f.page(0,1,true);
  await f.receive("NoteSyncNeedPush",{path,pageIndex:0});
  assert(f.slots.has(path));
}
async function rejected(f,newer=false){
  await upload(f);
  f.p.pendingNoteModifies.set(path,sha(newer?"V4":"V1"));
  await f.receive("NoteModifyAck",{path,rejected:true,contentHash:sha("V1"),lastTime:0});
  assert.equal(f.bases.get(path),sha("V1"));
  assert.equal(f.slots.size,0);
  assert.equal(f.p.pendingNoteModifies.get(path),newer?sha("V4"):undefined);
  assert.equal(f.p.noteSyncTasks.completed,0);
  assert.equal(f.meta.lastNoteSyncTime,safe);
}
test("rejection waits for same-context delivery",async()=>{
  const f=setup();
  await rejected(f);
  f.wire("NoteSyncModify","other",remote);
  assert.equal(f.p.noteSyncTasks.completed,0);
  await f.receive("NoteSyncModify",remote);
  assert.equal(f.bases.get(path),remote.contentHash);
  assert.equal(f.files.get(path).content,"V3");
  assert.equal(f.p.noteSyncTasks.completed,1);
  assert.equal(f.meta.lastNoteSyncTime,boundary);
});
test("disconnect between rejection and delivery recovers from safe cursor",async()=>{
  const f=setup();
  await rejected(f);
  f.close();
  assert.equal(f.p.rejectedNotes.size,0);
  const req=await f.start();
  assert.equal(req.lastTime,safe);
  assert.equal(req.notes[0].path,path);
  await f.end(1);
  await f.page(0,1,true);
  await f.receive("NoteSyncModify",{...remote,pageIndex:0});
  assert.equal(f.files.get(path).content,"V3");
  assert.equal(f.p.pendingNoteModifies.size+f.p.conflictedPaths.size,0);
});
for(const action of ["NoteSyncModify","NoteSyncDelete"]){
  for(const newer of [true,false])test(action+" preserves edits or reports I/O failure "+newer,async()=>{
    const f=setup();
    await rejected(f,newer);
    if(newer) f.files.get(path).content="V4";
    else f.p.lockManager.withLock=()=>{throw Error("busy")};
    await f.receive(action,remote);
    assert.equal(f.files.get(path).content,newer?"V4":"V1");
    assert.equal(f.p.conflictedPaths.has(path),newer);
    assert.equal(f.meta.lastNoteSyncTime,safe);
    assert.equal(f.p.noteSyncTasks.failed,1);
    assert.equal(f.p.pendingNotePushPageIndex.size+f.p.rejectedNotes.size,0);
  });
}
test("old ack without pending leaves base and list alone",async()=>{
  const f=setup();
  for(const h of ["1","2","4"]) f.p.sentNotes.add(f.p,path,h);
  await f.receive("NoteModifyAck",{path});
  assert.equal(f.bases.get(path),sha("V1"));
  assert.deepEqual(f.p.sentNotes.hashes(path),["1","2","4"]);
  f.p.pendingNoteModifies.set(path,"2");
  await f.receive("NoteModifyAck",{path});
  assert.equal(f.bases.get(path),"2");
  assert.deepEqual(f.p.sentNotes.hashes(path),["4"]);
});

const {noteModify,noteRename,noteDelete,resolveNote}=load("./operator_note");
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function capture(f){
  const sends=[];
  const send=f.ws.SendMessage;
  f.ws.SendMessage=(action,...args)=>{
    if(action==="NoteModify") sends.push(args[0]);
    return send(action,...args);
  };
  f.p.isIgnoredFile=()=>false;
  return sends;
}
test("sent window persists and follows rename, deletion and reset",async()=>{
  const f=setup(), sent=f.p.sentNotes;
  for(let i=1;i<=21;i++) sent.add(f.p,path,String(i));
  const next=new (load("./note_sent").SentNotes)();
  next.load(f.p);
  assert.deepEqual(next.hashes(path),Array.from({length:20},(_,i)=>String(i+2)));
  const file=f.files.get(path);
  f.vault.rename(file,"b.md");
  await noteRename(file,path,f.p);
  assert.equal(sent.hashes(path).length,0);
  assert.equal(sent.hashes(file.path).length,20);
  await noteDelete(file,f.p);
  next.load(f.p);
  assert.equal(next.hashes(file.path).length,0);
  sent.add(f.p,path,"a");
  sent.clear(f.p);
  next.load(f.p);
  assert.equal(next.hashes(path).length,0);
});
for(const event of [true,false])for(const wait of [true,false]){
  test("paired receipts, event="+event+" blocked="+wait,async()=>{
    const f=setup(), sends=capture(f), file=f.files.get(path);
    const send=()=>event?noteModify(file,f.p):f.receive("NoteSyncNeedPush",{path});
    file.content="V2";
    await send();
    file.content="V4";
    const gate=Promise.withResolvers();
    if(wait)f.p.concurrencyLimiter.waitForSlot=()=>gate.promise;
    const second=send();
    await tick();
    await f.receive("NoteModifyAck",{path,contentHash:sha("V2")});
    gate.resolve();
    await second;
    assert.equal(f.bases.get(path),sha("V2"));
    assert.equal(f.p.pendingNoteModifies.get(path),sha("V4"));
    assert.deepEqual(f.p.sentNotes.hashes(path),[sha("V4")]);
    assert.equal(sends[1].sentHashesSupported,true);
    assert.equal(sends[1].baseHash,sha(wait?"V2":"V1"));
    assert.deepEqual(sends[1].sentHashes,wait?[]:[sha("V2")]);
  });
}
for(const mtime of [true,false])test("repair only the listed prefix, mtime="+mtime,async()=>{
  const f=setup();
  f.bases.clear();
  f.p.sentNotes.add(f.p,path,"old");
  const req=await f.start();
  assert.equal(req.sentHashesSupported,true);
  assert.deepEqual(req.notes[0].sentHashes,["old"]);
  f.p.sentNotes.add(f.p,path,"old");
  await f.end(0,{needSyncMtimeCount:Number(mtime)});
  if(mtime){
    assert.equal(f.bases.size,0);
    await f.page(0,1,true);
    await f.receive("NoteSyncMtime",{path,mtime:1600,pageIndex:0});
  }
  assert.equal(f.bases.get(path),sha("V1"));
  assert.deepEqual(f.p.sentNotes.hashes(path),["old"]);
});
test("lost receipt recovers via next batch, historical restore is not a sent edit",async()=>{
  const f=setup(),file=f.files.get(path);
  file.content="V2";
  await noteModify(file,f.p);
  const first=await f.start();
  f.wire("NoteModifyAck","",{path,contentHash:sha("V2")});
  assert.deepEqual(first.notes[0].sentHashes,[sha("V2")]);
  assert.equal(f.bases.get(path),sha("V1"));
  await f.end(0);
  assert.equal(f.bases.get(path),sha("V2"));
  assert.deepEqual(f.p.sentNotes.hashes(path),[]);
  f.close();
  await f.receive("NoteSyncModify",{...remote,content:"V9",contentHash:sha("V9")});
  file.stat.mtime=4000;
  const req=await f.start();
  assert.deepEqual(req.notes[0].sentHashes,[]);
  assert.equal(req.notes[0].baseHash,sha("V9"));
  await f.end(1);
  await f.page(0,1,true);
  await f.receive("NoteSyncModify",{...remote,content:"V2",contentHash:sha("V2"),pageIndex:0});
  assert.equal(file.content,"V2");
});
for(const cause of ["failure","close","guard"])test("no repair on "+cause,async()=>{
  const f=setup();
  f.bases.clear();
  if(cause==="guard")f.meta.lastSyncSuccessTime=1;
  await f.start();
  if(cause==="close")f.close();
  else if(cause==="guard")await f.end(0,{needUploadCount:1});
  else{
    await f.end(1);
    await f.page(0,1,true);
    f.vault.create=()=>{throw Error("busy")};
    await f.receive("NoteSyncModify",{...remote,path:"other.md",pageIndex:0});
  }
  assert.equal(f.bases.size,0);
});
const conflict={path,serverHash:sha(""),serverContent:"",baseContent:"V0"};
for(const fail of [true,false])test("530 with empty remote, persistence failure="+fail,async()=>{
  const f=setup();
  await upload(f);
  if(fail) f.vault.adapter.write=()=>{throw Error("disk")};
  f.wire("NoteSyncNeedPush",f.p.activeSyncContext,conflict,530);
  await tick();
  assert.equal(f.files.get(path).content,"V1");
  assert.equal(f.p.conflictedPaths.has(path),!fail);
  assert.equal(f.slots.size,0);
  assert.equal(f.meta.lastNoteSyncTime,fail?safe:boundary);
  if(!fail)assert.equal([...f.store.entries()].find(([k])=>k.endsWith(".remote.md"))[1],"");
});
test("old async backup cannot release a new upload",async()=>{
  const f=setup(),gate=Promise.withResolvers();
  await upload(f);
  f.vault.adapter.write=()=>gate.promise;
  f.wire("NoteSyncNeedPush",f.p.activeSyncContext,conflict,530);
  await tick();
  f.close();
  await upload(f);
  gate.resolve();
  await tick();
  assert(f.slots.has(path));
  assert.equal(f.p.noteSyncTasks.completed,0);
});
for(const delay of [0,2000])test("resolution event deduplication, delay="+delay,async()=>{
  const f=setup(),sends=capture(f),file=f.files.get(path);
  f.p.settings.syncUpdateDelay=delay;
  f.p.sentNotes.add(f.p,path,"earlier");
  let event;
  f.vault.modify=(_,content)=>{
    file.content=content;
    event=new Promise(resolve=>setTimeout(()=>resolve(noteModify(file,f.p,true)),delay));
  };
  await resolveNote(f.p,file,"resolved","server");
  await event;
  assert.equal(sends.length,1);
  assert.equal(sends[0].isConflictResolved,true);
  assert.equal(sends[0].baseHash,"server");
  assert(sends[0].sentHashesSupported);
  assert.deepEqual(sends[0].sentHashes,["earlier"]);
  assert.equal(f.p.sentNotes.hashes(path).at(-1),sha("resolved"));
  f.p.resolvedNotes.set(path,sha("resolved"));
  file.content="edit";
  await noteModify(file,f.p,true);
  assert.equal(sends[1].content,"edit");
  f.p.resolvedNotes.set(path,"x");
  f.close();
  assert.equal(f.p.resolvedNotes.size,0);
});
test("ack releases before cleanup lock and permits merged content",async()=>{
  const f=setup();
  await upload(f);
  f.wire("NoteSyncNeedPush",f.p.activeSyncContext,conflict,530);
  await tick();
  assert(f.p.conflictedPaths.has(path));
  f.files.get(path).content="V2";
  await noteModify(f.files.get(path),f.p);
  const lock=Promise.withResolvers();
  f.p.lockManager.withLock=async(_,fn)=>{await lock.promise;return fn()};
  const ack=f.receive("NoteModifyAck",{path,contentHash:sha("V2")});
  assert.equal(f.slots.size,0);
  lock.resolve();
  await ack;
  await f.receive("NoteSyncModify",remote);
  assert.equal(f.files.get(path).content,"V3");
  assert.equal(f.p.conflictedPaths.size,0);
  assert(![...f.store.keys()].some(k=>k.endsWith(".md")));
});
test("old server requests an unchanged upload and sends a legacy receipt",async()=>{
  const f=setup();
  await upload(f);
  assert.equal(f.p.pendingNoteModifies.size,0);
  await f.receive("NoteModifyAck",{path,lastTime:1500});
  assert.equal(f.meta.lastNoteSyncTime,boundary);
  assert.equal(f.slots.size,0);
});

const {updateSyncTarget,updateVaultName}=load("../settings/vault_name");
function storage(){
  const f=setup();
  Object.assign(modules["../utils/helpers"],{
    LocalStateFileMirror:class {scheduleWrite(){} flush(){}},
    debounce:()=>()=>{},showSyncNotice:()=>({setMessage(){},hide(){}}),
    isLargeBinarySyncRisk:()=>false,hashFileAsync:()=>"attachment",logMemorySnapshot(){},
  });
  f.vault.getFiles=()=>[...f.files.values()];
  f.p.settings.api="https://example.org";
  f.p.settings.apiToken="first";
  f.p.fileHashManager=new (load("../storage/file_hash_manager").FileHashManager)(f.p);
  f.p.localStorageManager=new (load("../storage/local_storage_manager").LocalStorageManager)(f.p);
  f.p.fileHashManager.setFileHash(path,sha("V9"));
  f.p.fileHashManager.setFileHash("a.png","original");
  f.p.sentNotes.add(f.p,path,"earlier");
  f.files.get(path).content="V9";
  return f;
}
for(const field of ["api","apiToken","vault","modal","same","time"])test("target reset "+field,async()=>{
  const f=storage(), p=f.p;
  const changed=!["same","time"].includes(field);
  function check(){
    assert.equal(p.fileHashManager.getPathHash("a.png"),"original");
    assert.equal(p.fileHashManager.getPathHash(path),changed?null:sha("V9"));
    assert.deepEqual(p.sentNotes.hashes(path),changed?[]:["earlier"]);
  }
  p.saveAndReloadServices=async()=>check();
  if(field==="modal")await updateVaultName(p,"next");
  else if(field==="time")p.localStorageManager.clearSyncTime();
  else updateSyncTarget(p,field==="same"?{api:p.settings.api+"/",vault:"test",apiToken:"first"}:{[field]:"next"});
  check();
});
test("new target keeps local V9 on conflict and repairs identical peer",async()=>{
  const f=storage(), p=f.p;
  updateSyncTarget(p,{vault:"next"});
  f.vault.create("same.md","same",{mtime:1500,ctime:1,size:4});
  const req=await f.start();
  assert(req.notes.every(n=>n.baseHashMissing));
  await f.end(0,{needUploadCount:1});
  await f.page(0,1,true);
  await f.receive("NoteSyncNeedPush",{path,pageIndex:0});
  f.wire("NoteSyncNeedPush",p.activeSyncContext,{path,serverHash:sha("V2"),serverContent:"V2"},530,"next");
  await tick();
  assert.equal(f.files.get(path).content,"V9");
  assert(p.conflictedPaths.has(path));
  assert([...f.store.values()].includes("V2"));
  assert.equal(p.fileHashManager.getPathHash(path),null);
  assert.equal(p.fileHashManager.getPathHash("same.md"),sha("same"));
});
test("rebuild retains known and missing bases, keeps sent entries and uploads edit",async()=>{
  const f=storage(),p=f.p,m=p.fileHashManager,sends=capture(f);
  m.setFileHash(path,sha("V1"));
  m.setFileHash("gone.md","old");
  f.files.get(path).content="V2";
  f.vault.create("new.md","new",{mtime:1,size:3});
  f.vault.create("a.png","png",{mtime:1,size:3});
  f.files.get("a.png").extension="png";
  await m.rebuildHashMap();
  assert.equal(m.getValidHash(path,1500,2),sha("V2"));
  assert.equal(m.getPathHash(path),sha("V1"));
  assert.equal(m.getPathHash("gone.md"),null);
  assert.equal(m.getPathHash("new.md"),null);
  assert.equal(m.getPathHash("a.png"),"attachment");
  await noteModify(f.files.get(path),p);
  assert.equal(sends[0].baseHash,sha("V1"));
  assert.deepEqual(sends[0].sentHashes,["earlier"]);
  await f.receive("NoteModifyAck",{path,contentHash:sha("V2")});
  assert.equal(m.getPathHash(path),sha("V2"));
  p.sentNotes.add(p,path,"new");
  m.clearAll();
  assert.deepEqual(p.sentNotes.hashes(path),[]);
});
test("successful empty round skips changed, removed, deleted, renamed and missing paths",async()=>{
  const f=storage(),p=f.p,m=p.fileHashManager;
  for(const key of ["b.md","c.md","d.md","e.md"])f.vault.create(key,"text",{mtime:1500,ctime:1,size:4});
  await f.start();
  await noteDelete(f.files.get(path),p);
  m.removeFileHash(path);
  const b=f.files.get("b.md");
  f.vault.rename(b,"renamed.md");
  await noteRename(b,"b.md",p);
  m.setFileHash("c.md","later");
  m.removeFileHash("d.md");
  f.files.delete("e.md");
  await f.end(0);
  for(const key of [path,"b.md","d.md","e.md"])assert.equal(m.getPathHash(key),null,key);
  assert.equal(m.getPathHash("c.md"),"later");
});
test("failed conflict path persistence blocks the cursor",async()=>{
  const f=setup();
  await upload(f);
  f.p.localStorageManager.setConflictedPaths=()=>false;
  f.wire("NoteSyncNeedPush",f.p.activeSyncContext,conflict,530);
  await tick();
  assert.equal(f.meta.lastNoteSyncTime,safe);
  assert.equal(f.p.noteSyncTasks.failed,1);
});
test("rejected delete completes once and clears the conflict",async()=>{
  const f=setup();
  await rejected(f);
  f.p.conflictedPaths.add(path);
  await f.receive("NoteSyncDelete",remote);
  assert.equal(f.files.has(path),false);
  assert.equal(f.p.conflictedPaths.size,0);
  assert.equal(f.p.noteSyncTasks.completed,1);
  assert.equal(f.meta.lastNoteSyncTime,boundary);
});

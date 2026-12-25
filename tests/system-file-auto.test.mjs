import assert from "node:assert/strict";
import { build } from "esbuild";
async function load(name) {
    const built = await build({entryPoints:["src/lib/system_sync/"+name+".ts"],bundle:true,write:false,format:"esm"});
    return import("data:text/javascript;base64,"+Buffer.from(built.outputFiles[0].contents).toString("base64"));
}
const { AutoStore } = await load("auto-state");
const storage = new Map([["fns-system-profile:a:v",5]]);
const app = {loadLocalStorage:key=>structuredClone(storage.get(key)),saveLocalStorage:(key,value)=>storage.set(key,structuredClone(value))};
const store = new AutoStore(app,"a","1","v");
assert.equal(store.validate([{id:5}]),5);
assert.equal(store.load(5).size,0);
store.save(5,new Map([["x",{phase:"conflict"}],["y",{phase:"idle"}]]));
for(const args of [["b","1","v"],["a","2","v"],["a","1","z"],["a","","v"]]){
    const other=new AutoStore(app,...args);
    assert.equal(other.selected,0);
    assert.equal(other.load(5).size,0);
}
const restarted=new AutoStore(app,"a","1","v");
assert.equal(restarted.validate([{id:5,name:"renamed"}]),5);
assert.equal(restarted.load(5).get("x").phase,"conflict");
assert.equal(restarted.load(5).get("y").phase,"idle");
assert.equal(restarted.validate([{id:6,name:"renamed"}]),0);
assert.equal(restarted.load(6).size,0);
const { decide }=await load("auto-state");
const pair=(local,remote,version=1)=>({local,remote,version,raw:local??"",deleted:false});
const base=pair("a","a");
for(const [local,remote,first,normal] of [
    [null,null,"idle","missing"],["a","a","idle","idle"],["b","b","idle","idle"],
    ["b","a","first","upload"],["a","b","first","download"],["b","c","first","conflict"],
    [null,"a","download","missing"],["a",null,"upload","failed"]
]){
    const now=pair(local,remote,2);
    assert.equal(decide({},now),first);
    assert.equal(decide({base},now),normal);
    assert.equal(decide({base,confirm:"switch"},now),local===remote?"idle":"switch");
}
const choice={pair:pair("a","b"),direction:"upload"};
assert.equal(decide({choice,confirm:"conflict"},choice.pair),"upload");
assert.equal(decide({choice,confirm:"conflict"},pair("a","b",2)),"conflict");
assert.equal(decide({base:pair("a","b")},pair("a","b",3)),"idle");
assert.equal(decide({base},{...pair("a",null,2),deleted:true}),"off");
assert.equal(decide({base,incomplete:true},pair("b","a")),"incomplete");
const {AutoCheck,Stability}=await load("auto-check");
const root=".custom/plugins/a", key="plugins/a#data";
const files=new Map([["manifest.json",'{"id":"a","isDesktopOnly":true}'],["main.js","code"]]);
const adapter={
    async stat(path){return path===root?{type:"folder"}:files.has(path.slice(root.length+1))?{type:"file",mtime:1,size:files.get(path.slice(root.length+1)).length}:null;},
    async list(){return {files:[...files.keys()].map(f=>root+"/"+f),folders:[]};},
    async readBinary(path){return new TextEncoder().encode(files.get(path.slice(root.length+1))).buffer;}
};
const check=new AutoCheck(adapter);
const read=(mobile=false,max=100)=>check.read(key,".custom",[],mobile,max,[]);
assert.equal((await read()).pair.local,null);
await assert.rejects(read(true),/desktop/);
files.set("cache.db","abc");files.set("data.json","{}");
await assert.rejects(read(false,2),/size/);
const original=await read();
files.set("main.js","other");
assert.deepEqual((await read()).pair,original.pair);
files.delete("cache.db");
assert.notEqual((await read()).pair.local,original.pair.local);
files.delete("main.js");
assert.ok((await read()).uninstalled);
let now=0;
const stable=new Stability(()=>now,()=>now);
const unit={base};
const missing={pair:pair(null,"a")};
assert.equal(stable.evaluate(unit,missing),"wait");
now=59000;
assert.equal(stable.evaluate(unit,missing),"wait");
assert.equal(stable.evaluate(unit,{pair:pair("b","a")}),"wait");
now=60000;
assert.equal(stable.evaluate(unit,missing),"wait");
now=120000;
assert.equal(stable.evaluate(unit,missing),"off");
await assert.rejects(check.read("other/.custom",".custom",[],false,100,[]),/overlap/);
await assert.rejects(check.read("other/.x",".custom",[".x/y"],false,100,[]),/overlap/);
await assert.rejects(new AutoCheck({...adapter,stat:async()=>{throw Error("io");}}).read(key,".custom",[],false,100,[]),/io/);
globalThis.window=globalThis;
const {AutoQueue}=await load("auto-queue");
const units=new Map(["a","b","c"].map(k=>[k,{base}]));
const uploads=[];
let snapshot=pair("b","a");
const host={active:()=>true,save(){},lock:(_,work)=>work(),read:async()=>({pair:snapshot}),transfer:async k=>{uploads.push(k);}};
const queue=new AutoQueue(units,host,stable);
host.read=async k=>{if(k==="a")throw Error("size");return {pair:snapshot};};
await Promise.all([...units.keys()].map(k=>queue.run(k)));
assert.equal(units.get("a").reason,"size");
queue.off("a");
assert.ok(!units.has("a"));
queue.off("c");
assert.ok(!units.has("c"));
queue.dispose();
const state=new Map(["a","b","c","d"].map(k=>[k,{base}]));
host.read=async k=>({pair:k==="d"?base:snapshot});
host.transfer=async(k,u,r)=>{uploads.push(k);u.base=r.pair;};
const scheduled=new AutoQueue(state,host,stable);
const poll=()=>Promise.all(["a","b","c","d"].map(k=>scheduled.run(k)));
now=0;await poll();
now=50000;scheduled.off("a");scheduled.changed("c");await poll();
now=59000;await poll();assert.deepEqual(uploads,[]);
now=60000;await poll();await poll();assert.deepEqual(uploads,["b"]);
for(let i=0;i<5;i++){now+=40000;scheduled.changed("c");await poll();}
assert.deepEqual(uploads,["b"]);
assert.ok(state.get("c").pending.due>=now+60000);
scheduled.dispose();
const after=new AutoQueue(structuredClone(state),host,new Stability(()=>now,()=>now));
await after.run("c");
now+=59999;await after.run("c");assert.deepEqual(uploads,["b"]);
snapshot=base;now++;await after.run("c");assert.deepEqual(uploads,["b"]);
after.dispose();

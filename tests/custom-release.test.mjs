import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";

const cwd = mkdtempSync(join(tmpdir(),"fns-release-"));
const file = name=>join(cwd,name);
const write = (name,text)=>writeFileSync(file(name),text,{mode:0o755});
const read = name=>readFileSync(file(name),"utf8");
const tag = JSON.parse(readFileSync("manifest.json")).version;
const zip = "fast-note-sync-v"+tag+".zip";
const names = ["main.js","manifest.json","styles.css"];
const hash = bytes=>createHash("sha256").update(bytes).digest("hex");
const calls = ()=>read("calls").trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
function run(phase,mode="",target=tag,success=false){
    write("calls","");
    const result=spawnSync(process.execPath,["scripts/custom-release.mjs",phase,target,"out"],{
        cwd,encoding:"utf8",env:{PATH:cwd,mode,tag}
    });
    assert.equal(result.status===0,success,mode+result.stderr);
    assert.equal(calls().some(args=>args.includes("PATCH")),phase==="publish" && success);
}
try {
    for (const folder of ["scripts","src/lib"]) mkdirSync(file(folder),{recursive:true});
    for (const name of ["manifest.json","package.json","versions.json","scripts/custom-release.mjs","src/lib/plugin_version.ts","scripts/check-release.sh"]) copyFileSync(name,file(name));
    symlinkSync(resolve("node_modules"),file("node_modules"));
    symlinkSync("/bin/bash",file("bash"));
    write("node","#!/bin/sh\nexit 0\n");
    write("pnpm",`#!/bin/sh
if [ "$1" = test:auth ] && [ "$mode" = test ]; then exit 1; fi
if [ "$1" = build ]; then
  if [ "$mode" = build ]; then exit 1; fi
  if [ "$mode" != missing ]; then echo 'plugin' >main.js; fi
  echo 'style' >styles.css
fi
`);
    write("gh",`#!${process.execPath}
import fs from "node:fs"; const args=process.argv.slice(2),{mode,tag}=process.env;
fs.appendFileSync("calls",JSON.stringify(args)+"\\n");
if(args.includes("--paginate") && mode==="existing") console.log(tag);
if(args[1]==="view"){
 const assets=fs.readdirSync("out").map(name=>({name,state:"uploaded",size:fs.statSync("out/"+name).size}));
 if(mode==="incomplete")assets.pop();
 console.log(JSON.stringify({databaseId:123,isDraft:true,isPrerelease:false,tagName:tag,assets}));
}
`);
    for(const bad of ["v"+tag,"dv-2","2.4.0-dv-0","2.4.0-dv-02","2.5.0","2.4.0-dv-4"])run("build","",bad);
    for(const name of ["manifest.json","package.json","versions.json"]){
        const source=read(name);
        write(name,source.replace(tag,"bad"));
        run("build");
        write(name,source);
    }
    for(const mode of ["test","build","missing"])run("build",mode);
    run("build","",tag,true);
    const data=unzipSync(readFileSync(file("out/"+zip)));
    assert.deepEqual(Object.keys(data).sort(),names);
    for(const name of names)assert.equal(hash(data[name]),hash(readFileSync(file("out/"+name))));
    run("publish","existing");
    assert.equal(calls().length,1);
    run("publish","incomplete");
    assert.equal(calls().length,3);
    run("publish","",tag,true);
    const [lookup,create,view,patch]=calls();
    assert.ok(lookup.includes("--paginate"));
    assert.ok(create.includes("--draft") && create.includes("--verify-tag"));
    assert.deepEqual(create.slice(-4),[...names,zip].map(n=>"out/"+n));
    assert.equal(view[1],"view");
    assert.ok(patch.includes("draft=false") && patch.includes("prerelease=false"));
    console.log("Release simulation passed",tag);
} finally { rmSync(cwd,{recursive:true,force:true}); }

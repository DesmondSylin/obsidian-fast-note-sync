import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const cwd = mkdtempSync(join(tmpdir(), "fns-version-"));
const names = ["manifest.json","package.json","versions.json"];
const read = file => JSON.parse(readFileSync(join(cwd,file)));
const history = {"2.4.0":"1.8.7","0.6.0":"1.4.5"};
try {
    [{id:"fast-note-sync",version:"2.4.0-dv-1",minAppVersion:"1.8.7"},{version:"2.4.0"},history]
        .forEach((data,i)=>writeFileSync(join(cwd,names[i]),JSON.stringify(data)));
    // Revisions within one base only have to increase (dv-5 skips dv-4); a new base starts at 1.
    for (const target of ["2.4.0-dv-2","2.4.0-dv-3","2.4.0-dv-5","2.5.0-dv-1"]) {
        for (const bad of ["v"+target,"dv-2","patch","2.4.0-dv-0","2.4.0-dv-05","2.4.0-dv-1","2.6.0-dv-2","2.3.0-dv-1"]) {
            const before = names.map(read);
            assert.notEqual(spawnSync(process.execPath,[resolve("scripts/update-version.js"),bad],{cwd}).status,0,bad);
            assert.deepEqual(names.map(read),before);
        }
        const run=spawnSync(process.execPath,[resolve("scripts/update-version.js"),target],{cwd});
        assert.equal(run.status,0,String(run.stderr));
        history[target]="1.8.7";
        assert.deepEqual(names.map(read),[{id:"fast-note-sync",version:target,minAppVersion:"1.8.7"},{version:target},history]);
    }
} finally { rmSync(cwd,{recursive:true,force:true}); }

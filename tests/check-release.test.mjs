import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const cwd=mkdtempSync(join(tmpdir(),"fns-check-"));
try {
    for (const cmd of ["node","pnpm"]) {
        writeFileSync(join(cwd,cmd),'#!/bin/sh\necho "$1" >>calls\nif [ "$1" = "test:mirror" ]; then exit 42; fi\n',{mode:0o755});
    }
    const run=spawnSync("bash",[resolve("scripts/check-release.sh")],{cwd,env:{PATH:cwd+":/usr/bin:/bin"}});
    assert.equal(run.status,42);
    const calls=readFileSync(join(cwd,"calls"),"utf8").trim().split("\n");
    assert.equal(calls.at(-1),"test:mirror");
    assert.ok(!calls.includes("build"));
} finally { rmSync(cwd,{recursive:true,force:true}); }

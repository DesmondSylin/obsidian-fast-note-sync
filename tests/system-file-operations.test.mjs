import assert from "node:assert/strict";
import { build } from "esbuild";
const bundle = await build({ stdin: { contents: 'export * from "./src/lib/system_sync/locks"; export * from "./src/lib/system_sync/operations"; export * from "./src/lib/system_sync/hasher"; export * from "./src/lib/system_sync/scanner"; export * from "./src/lib/system_sync/comparison";', resolveDir: new URL("../", import.meta.url).pathname }, bundle: true, write: false, format: "esm", platform: "browser" });
const { locksFor, SystemOperations, SystemScanner, SystemHashCache, hashFile, unitHash, compareUnits, preserveSelfPlugin, referencedUnits, destination } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);
const encode = s => new TextEncoder().encode(s);
const decode = b => new TextDecoder().decode(b);
function harness(initial = {}, configDir = ".obsidian", archived = false) {
    const disk = new Map(Object.entries(initial).map(([p, v]) => [p, encode(v)]));
    const changes = [], calls = [], logs = [], versions = new Map(), blobs = new Map(), dirs = [];
    let choice = "continue", readOnly = false, dependencyChoice = "include", corrupt = false;
    const adapter = {
        async stat(p) { return disk.has(p) ? { type: "file", size: disk.get(p).length, mtime: 1 } : [...disk.keys()].some(k => k.startsWith(p + "/")) ? { type: "folder", size: 0, mtime: 1 } : null; },
        async list(p) { const paths = [...disk.keys()].filter(k => k.startsWith(p + "/")); return { files: paths.filter(k => !k.slice(p.length + 1).includes("/")), folders: [...new Set(paths.filter(k => k.slice(p.length + 1).includes("/")).map(k => p + "/" + k.slice(p.length + 1).split("/")[0]))] }; },
        async readBinary(p) { return disk.get(p).slice().buffer; }, async mkdir() {}, async rmdir() {},
        async writeBinary(p, b) { changes.push(p); disk.set(p, new Uint8Array(b)); }, async remove(p) { changes.push("delete:" + p); disk.delete(p); }
    };
    let units = [];
    const client = { unitMaxSize: 1e7, async request(action, data) {
        calls.push([action, data]);
        if (action === "SysUnitList") return { units };
        if (action === "SysUnitManifest") return versions.get(data.version_id);
        if (action === "SysHistoryHash") return { exists: archived };
        if (action === "SysUnitPrepare") return { session_id: "test", missing: data.files.map(f => f.blob_hash) };
        return {};
    }, async uploadBlob(session, hash, content) { blobs.set(hash, content); }, async downloadBlob(id, hash) { return corrupt ? encode("bad") : blobs.get(hash); } };
    const host = { configDir: () => configDir, otherDirs: () => dirs, readOnly: () => readOnly, mobile: () => false, enabledPlugins: () => new Set(["foo", "fast-note-sync"]), async disablePlugin(id) { changes.push("disable:" + id); }, async addOtherDir(p) { dirs.push(p); }, async confirm(plan) { calls.push(["confirm", plan]); return choice; }, async dependencies(missing) { calls.push(["dependencies", missing]); return dependencyChoice; }, async apply(units) { calls.push(["apply", units]); }, log(...args) { logs.push(args); } };
    let next = 1;
    async function remote(key, category, contents, event = "upload") {
        const id = next++, files = [];
        for (const [rel_path, content] of Object.entries(contents)) { const bytes = encode(content), hashes = await hashFile(rel_path, bytes); files.push({ rel_path, ...hashes, size: bytes.length, mtime: 1 }); blobs.set(hashes.blob_hash, bytes); }
        const hash = await unitHash(files);
        versions.set(id, { version: { id, unit_id: id, event, unit_hash: hash }, files });
        return { id, category, unit_key: key, event, current_version_id: event === "backup" ? null : id, unit_hash: hash, size: files.reduce((n, f) => n + f.size, 0) };
    }
    return { disk, changes, calls, logs, versions, dirs, remote, adapter, client, host, ops: new SystemOperations(client, adapter, host), setChoice: c => choice = c, setReadOnly: v => readOnly = v, setCorrupt: () => corrupt = true,
        async rows(remotes, otherDirs = []) { units = remotes; return compareUnits(await new SystemScanner(adapter, new SystemHashCache()).scan(configDir, otherDirs), remotes, configDir, 1e7, true); } };
}
{
    const h = harness({ ".custom/themes/Foo/old.css": "old", ".custom/themes/LocalOnly/theme.css": "keep" }, ".custom");
    const r = await h.remote("themes/Foo", "themes", { "theme.css": "new\r\n" });
    h.setChoice("backup"); await h.ops.execute(1, await h.rows([r]), "download", { batch: true });
    assert.equal(decode(h.disk.get(".custom/themes/Foo/theme.css")), "new\r\n"); assert.ok(!h.disk.has(".custom/themes/Foo/old.css")); assert.ok(h.disk.has(".custom/themes/LocalOnly/theme.css"));
    const backup = h.calls.find(([a]) => a === "SysUnitCommit")[1]; assert.equal(backup.event, "backup"); assert.equal(backup.files[0].rel_path, "old.css");
    assert.equal(h.calls.filter(([a]) => a === "confirm").length, 1);
}
for (const mode of ["cancel", "corrupt", "path"]) {
    const h = harness({ ".obsidian/snippets/a.css": "local" }); const r = await h.remote("snippets/a.css", "snippets", { "a.css": "remote" });
    if (mode === "cancel") h.setChoice("cancel");
    if (mode === "corrupt") h.setCorrupt();
    if (mode === "path") h.versions.get(r.current_version_id).files[0].rel_path = "../../escape";
    if (mode === "cancel") await h.ops.execute(1, await h.rows([r]), "download"); else await assert.rejects(h.ops.execute(1, await h.rows([r]), "download"));
    assert.equal(h.changes.length, 0);
}
{
    const h = harness({ ".obsidian/snippets/a.css": "local" }); h.setChoice("backup");
    const units = [];
    const request = h.client.request;
    h.client.request = async (action, data) => {
        if (action === "SysUnitCommit" && data.event === "backup") {
            units.push({ id: 1, unit_key: data.unit_key, category: data.category, current_version_id: null, event: null });
        }
        return request(action, data);
    };
    await h.ops.execute(1, await h.rows(units), "download");
    assert.equal(units.length, 1);
    assert.equal(h.disk.size, 0); assert.equal(h.calls.find(([a]) => a === "SysUnitCommit")[1].event, "backup");
}
for (const mode of ["single", "batch", "delete", "restore"]) {
    const h = harness({ ".obsidian/snippets/a.css": "local" }); h.setReadOnly(true);
    const r = await h.remote("snippets/a.css", "snippets", { "a.css": "remote" }, mode === "restore" ? "backup" : "upload");
    await h.ops.execute(1, await h.rows(mode === "delete" ? [] : [r]), "download", { batch: mode === "batch", versionId: mode === "restore" ? r.id : undefined });
    assert.ok(h.calls.every(([a]) => !["SysUnitPrepare", "SysUnitCommit"].includes(a)));
    assert.equal(h.disk.has(".obsidian/snippets/a.css"), mode !== "delete");
}
{
    const h = harness({ ".settings/app.json": "keep" }, ".settings"); const r = await h.remote("other/.settings", "other", { "app.json": "bad" });
    for (const versionId of [undefined, r.id]) await assert.rejects(h.ops.execute(1, await h.rows([r]), "download", { versionId }));
    assert.equal(h.changes.length, 0); assert.deepEqual(h.dirs, []);
}
{
    const h = harness(); const p = await h.remote("plugins/foo#program", "plugins", { "manifest.json": "{}", "main.js": "code" }); const c = await h.remote("root/community-plugins.json", "system", { "community-plugins.json": '["foo"]' });
    const rows = await h.rows([p, c]); await h.ops.execute(1, rows.filter(r => r.unit_key === c.unit_key), "download", { allRows: rows });
    assert.ok(h.changes.indexOf(".obsidian/plugins/foo/main.js") < h.changes.indexOf(".obsidian/community-plugins.json"));
    assert.deepEqual(JSON.parse(decode(h.disk.get(".obsidian/community-plugins.json"))), ["foo", "fast-note-sync"]);
    assert.equal((await h.rows([c])).find(r => r.unit_key === c.unit_key).state, "different");
}
{
    const h = harness(); const r = await h.remote("other/.tools", "other", { "run.bin": "binary" }); await h.ops.execute(1, await h.rows([r]), "download"); assert.deepEqual(h.dirs, [".tools"]);
    const row = (await h.rows([r], h.dirs))[0]; await h.ops.execute(1, [row], "upload"); assert.equal(h.calls.at(-1)[1].event, "upload");
}
for (const input of ['["foo", "fast-note-sync"]', '["fast-note-sync", "foo"]', '["fast-note-sync"]']) assert.ok(!JSON.parse(decode(preserveSelfPlugin(encode(input), false))).includes("fast-note-sync"));
assert.deepEqual(referencedUnits("root/appearance.json", encode('{"cssTheme":"Foo","enabledCssSnippets":["a"]}')), ["themes/Foo", "snippets/a.css"]);
assert.throws(() => destination("plugins/foo#program", "plugins", "data.json", ".obsidian"));
console.log("System operations: mirror, backup, readonly, restore, dependency and path guards passed");
{
    const h = harness({ ".obsidian/plugins/foo/main.js": "local" });
    const r = await h.remote("plugins/foo#program", "plugins", {}, "delete");
    await h.ops.execute(1, await h.rows([r]), "download", { versionId: r.id });
    assert.equal(h.changes[0], "disable:foo"); assert.ok(!h.disk.size);
    assert.ok(h.calls.every(([a]) => a !== "SysUnitCommit"));
}
{
    const h = harness(); const r = await h.remote("snippets/a.css", "snippets", { "a.css": "old" });
    r.event = "delete"; await h.ops.execute(1, await h.rows([r]), "download", { versionId: r.id });
    assert.equal((await h.rows([r]))[0].state, "local-only");
    assert.ok(h.calls.every(([a]) => a !== "SysUnitCommit"));
}
{
    const h = harness(); const r = await h.remote("snippets/a.css", "snippets", { "a.css": "remote" });
    await h.ops.execute(1, await h.rows([r]), "upload");
    const commit = h.calls.find(([a]) => a === "SysUnitCommit")[1]; assert.equal(commit.event, "delete"); assert.deepEqual(commit.files, []);
}
{
    const h = harness(); h.host.mobile = () => true;
    const r = await h.remote("plugins/foo#program", "plugins", { "manifest.json": '{"isDesktopOnly":true}', "main.js": "code" });
    await assert.rejects(h.ops.execute(1, await h.rows([r]), "download"), /Desktop-only/); assert.equal(h.changes.length, 0); assert.equal(h.logs.length, 1);
}
{
    const h = harness(); const a = await h.remote("other/.tools", "other", { "a.txt": "a" }); const b = await h.remote("other/.tools/scripts", "other", { "b.txt": "b" }, "backup");
    const rows = await h.rows([a, b]);
    for (const direction of ["upload", "download"]) await assert.rejects(h.ops.execute(1, rows, direction), /overlapping/);
    await h.ops.execute(1, rows, "download", { batch: true }); assert.equal(h.changes.length, 0);
}
console.log("System operations: deletion restore, desktop-only, overlap and logs passed");
{
    const h = harness({ ".tools/old.txt": "local" }); const r = await h.remote("other/.tools", "other", { "new.txt": "remote" });
    h.setChoice("backup"); await h.ops.execute(1, await h.rows([r]), "download");
    assert.ok(!h.disk.has(".tools/old.txt")); assert.ok(h.disk.has(".tools/new.txt"));
    assert.equal(h.calls.find(([a]) => a === "SysUnitCommit")[1].files[0].rel_path, "old.txt");
}
{
    const h = harness({ ".obsidian/snippets/a.css": "local" }); h.setReadOnly(true);
    await assert.rejects(h.ops.execute(1, await h.rows([]), "upload"), /Read-only/);
    assert.ok(h.calls.every(([a]) => !["SysUnitPrepare", "SysUnitCommit"].includes(a)));
}
{
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('["foo"]\r\n')]);
    const preserved = preserveSelfPlugin(bytes, true);
    assert.deepEqual([...preserved.slice(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(decode(preserved).endsWith("\r\n"));
}
for (const archived of [true, false]) for (const restore of [true, false]) {
    const path = ".obsidian/snippets/a.css";
    const h = harness({ [path]: "local" }, ".obsidian", archived);
    const r = await h.remote("snippets/a.css", "snippets", { "a.css": "old" });
    h.setChoice("cancel");
    await h.ops.execute(1, await h.rows([r]), "download", restore ? {versionId:r.id, versionTime:"2026-12-01"} : {});
    const confirms = h.calls.filter(([action]) => action === "confirm");
    const prompted = restore || !archived;
    assert.equal(confirms.length, Number(prompted));
    if (prompted) {
        assert.deepEqual(confirms[0][1].restore, restore ? {id:r.id,time:"2026-12-01"} : undefined);
        assert.deepEqual(confirms[0][1].backup, archived ? [] : [r.unit_key]);
        assert.deepEqual(h.changes, []);
    }
    assert.equal(decode(h.disk.get(path)), prompted ? "local" : "old");
}
// Oversized local units cannot be backed up; they still require a confirmation before being overwritten.
{
    const big = ".obsidian/snippets/big.css", small = ".obsidian/snippets/small.css";
    const limit = 8;
    async function oversizedHarness(initial) {
        const h = harness(initial);
        const remotes = [];
        for (const path of Object.keys(initial)) {
            const name = path.split("/").at(-1);
            remotes.push(await h.remote(`snippets/${name}`, "snippets", { [name]: "new" }));
        }
        const rows = await h.rows(remotes);
        h.client.unitMaxSize = limit;
        return { h, rows, remotes };
    }
    const commits = h => h.calls.filter(([action]) => action === "SysUnitCommit").map(([, data]) => data);
    const confirms = h => h.calls.filter(([action]) => action === "confirm").map(([, plan]) => plan);

    // Single, non-batch, non-delete download: one confirmation, cancel writes nothing, continue overwrites without a backup.
    for (const choice of ["cancel", "continue", "backup"]) {
        const { h, rows } = await oversizedHarness({ [big]: "far too large" });
        h.setChoice(choice);
        await h.ops.execute(1, rows, "download");
        assert.equal(confirms(h).length, 1);
        assert.deepEqual(confirms(h)[0].backup, []);
        assert.deepEqual(confirms(h)[0].oversized, ["snippets/big.css"]);
        assert.equal(confirms(h)[0].unitMaxSize, limit);
        assert.equal(commits(h).length, 0);
        assert.equal(decode(h.disk.get(big)), choice === "cancel" ? "far too large" : "new");
    }
    // Batch with one oversized unit: only the other unit is backed up and both are downloaded.
    for (const choice of ["cancel", "backup"]) {
        const { h, rows } = await oversizedHarness({ [big]: "far too large", [small]: "tiny" });
        h.setChoice(choice);
        await h.ops.execute(1, rows, "download", { batch: true });
        assert.equal(confirms(h).length, 1);
        assert.deepEqual(confirms(h)[0].backup, ["snippets/small.css"]);
        assert.deepEqual(confirms(h)[0].oversized, ["snippets/big.css"]);
        assert.deepEqual(commits(h).map(c => [c.event, c.unit_key]), choice === "cancel" ? [] : [["backup", "snippets/small.css"]]);
        assert.equal(decode(h.disk.get(big)), choice === "cancel" ? "far too large" : "new");
        assert.equal(decode(h.disk.get(small)), choice === "cancel" ? "tiny" : "new");
    }
    // Restoring over an oversized local unit follows the same rule.
    {
        const { h, rows, remotes } = await oversizedHarness({ [big]: "far too large" });
        h.setChoice("cancel");
        await h.ops.execute(1, rows, "download", { versionId: remotes[0].current_version_id });
        assert.equal(confirms(h).length, 1);
        assert.deepEqual(confirms(h)[0].oversized, ["snippets/big.css"]);
        assert.ok(confirms(h)[0].restore);
        assert.equal(h.changes.length, 0);
    }
    // A unit exactly at the limit can still be backed up.
    {
        const { h, rows } = await oversizedHarness({ [big]: "12345678" });
        h.setChoice("backup");
        await h.ops.execute(1, rows, "download");
        assert.deepEqual(confirms(h)[0].backup, ["snippets/big.css"]);
        assert.deepEqual(confirms(h)[0].oversized, []);
        assert.deepEqual(commits(h).map(c => c.event), ["backup"]);
        assert.equal(decode(h.disk.get(big)), "new");
    }
    // Read-only mode never writes to the server, even when part of the batch could be backed up.
    {
        const { h, rows } = await oversizedHarness({ [big]: "far too large", [small]: "tiny" });
        h.setReadOnly(true); h.setChoice("continue");
        await h.ops.execute(1, rows, "download", { batch: true });
        assert.equal(confirms(h)[0].readOnly, true);
        assert.ok(h.calls.every(([a]) => !["SysUnitPrepare", "SysUnitCommit"].includes(a)));
        assert.equal(decode(h.disk.get(big)), "new"); assert.equal(decode(h.disk.get(small)), "new");
    }
}
console.log("System operations: oversized units are confirmed and excluded from backup");
for(const mode of ["single","batch","parent","restore","dependency"]){
    const h=harness();
    const data=await h.remote("plugins/foo#data","plugins",{"data.json":"{}"});
    const code=await h.remote("plugins/foo#program","plugins",{"main.js":"a","manifest.json":"{}"});
    const config=await h.remote("root/community-plugins.json","system",{"community-plugins.json":'["foo"]'});
    const rows=await h.rows([data,code,config]);
    const release=await locksFor(h.adapter).acquire([mode==="dependency"?code.unit_key:data.unit_key]);
    const pending=h.ops.execute(1,mode==="dependency"?[rows[2]]:rows.slice(0,mode==="parent"?2:1),"download",{allRows:rows,batch:mode==="batch",versionId:mode==="restore"?data.id:undefined});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.calls.length,0);
    release();await pending;assert.ok(h.changes.length);
}
// The host learns what a download really altered, although the whole unit is rewritten.
{
    const root = ".obsidian/plugins/foo/";
    const h = harness({ [root + "data.json"]: "old", [root + "same.json"]: "same", [root + "gone.json"]: "x" });
    const r = await h.remote("plugins/foo#data", "plugins", { "data.json": "new", "same.json": "same", "added.json": "y" });
    await h.ops.execute(1, await h.rows([r]), "download");
    assert.ok(h.changes.includes(root + "same.json"));
    assert.deepEqual(h.calls.find(([a]) => a === "apply")[1], [{ category: "plugins", unit_key: "plugins/foo#data", changed: ["data.json", "added.json"], removed: ["gone.json"] }]);
}
for (const [before, after, startupOnly] of [
    ['{"cssTheme":"A"}', '{"cssTheme":"B"}', false],
    ['{"enabledCssSnippets":["a"]}', '{"enabledCssSnippets":["b"]}', true],
    ["broken", "{}", true],
    [undefined, '{"enabledCssSnippets":["b"]}', true],
]) {
    const h = harness(before === undefined ? {} : { ".obsidian/appearance.json": before });
    const r = await h.remote("root/appearance.json", "system", { "appearance.json": after });
    await h.ops.execute(1, await h.rows([r]), "download");
    assert.deepEqual(h.calls.find(([a]) => a === "apply")[1], [{ category: "system", unit_key: "root/appearance.json", changed: ["appearance.json"], removed: [], startupOnly }]);
}
console.log("System operations: altered files reported to the host");

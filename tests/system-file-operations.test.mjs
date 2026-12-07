import assert from "node:assert/strict";
import { build } from "esbuild";
const bundle = await build({ stdin: { contents: 'export * from "./src/lib/system_sync/operations"; export * from "./src/lib/system_sync/hasher"; export * from "./src/lib/system_sync/scanner"; export * from "./src/lib/system_sync/comparison";', resolveDir: new URL("../", import.meta.url).pathname }, bundle: true, write: false, format: "esm", platform: "browser" });
const { SystemOperations, SystemScanner, SystemHashCache, hashFile, unitHash, compareUnits, preserveSelfPlugin, referencedUnits, destination } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);
const encode = s => new TextEncoder().encode(s);
const decode = b => new TextDecoder().decode(b);
function harness(initial = {}, configDir = ".obsidian") {
    const disk = new Map(Object.entries(initial).map(([p, v]) => [p, encode(v)]));
    const changes = [], calls = [], logs = [], versions = new Map(), blobs = new Map(), dirs = [];
    let choice = "continue", readOnly = false, dependencyChoice = "include", corrupt = false;
    const adapter = {
        async stat(p) { return disk.has(p) ? { type: "file", size: disk.get(p).length, mtime: 1 } : [...disk.keys()].some(k => k.startsWith(p + "/")) ? { type: "folder", size: 0, mtime: 1 } : null; },
        async list(p) { const paths = [...disk.keys()].filter(k => k.startsWith(p + "/")); return { files: paths.filter(k => !k.slice(p.length + 1).includes("/")), folders: [...new Set(paths.filter(k => k.slice(p.length + 1).includes("/")).map(k => p + "/" + k.slice(p.length + 1).split("/")[0]))] }; },
        async readBinary(p) { return disk.get(p).slice().buffer; }, async mkdir() {}, async rmdir() {},
        async writeBinary(p, b) { changes.push(p); disk.set(p, new Uint8Array(b)); }, async remove(p) { changes.push("delete:" + p); disk.delete(p); }
    };
    const client = { unitMaxSize: 1e7, async request(action, data) {
        calls.push([action, data]);
        if (action === "SysUnitManifest") return versions.get(data.version_id);
        if (action === "SysHistoryHash") return { exists: false };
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
    return { disk, changes, calls, logs, versions, dirs, remote, adapter, host, ops: new SystemOperations(client, adapter, host), setChoice: c => choice = c, setReadOnly: v => readOnly = v, setCorrupt: () => corrupt = true,
        async rows(remotes, otherDirs = []) { return compareUnits(await new SystemScanner(adapter, new SystemHashCache()).scan(configDir, otherDirs), remotes, configDir, 1e7, true); } };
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
    await h.ops.execute(1, await h.rows([]), "download");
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

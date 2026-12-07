import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
const [url, token, directory] = process.argv.slice(2);
if (!url || !token || !directory) throw new Error("Run through Go TestSysCrossStack with an isolated server and vaults");
const result = await build({ stdin: { contents: 'export * from "./src/lib/system_sync/client"; export * from "./src/lib/system_sync/operations"; export * from "./src/lib/system_sync/scanner"; export * from "./src/lib/system_sync/hasher"; export * from "./src/lib/system_sync/comparison";', resolveDir: new URL("../../", import.meta.url).pathname }, bundle: true, format: "esm", write: false });
const { SystemSyncClient, SystemOperations, SystemScanner, SystemHashCache, compareUnits } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
globalThis.window = globalThis;
async function device(name) {
    const root = path.join(directory, name); await fs.mkdir(root, { recursive: true });
    const socket = new WebSocket(url); socket.binaryType = "arraybuffer";
    const client = new SystemSyncClient({ send: (action, payload) => socket.send(action + "|" + JSON.stringify(payload)), binary: (bytes, prefix) => { const frame = new Uint8Array(bytes.length + 2); frame.set(new TextEncoder().encode(prefix)); frame.set(bytes, 2); socket.send(frame); } }, () => "A");
    const ready = new Promise((resolve, reject) => {
        socket.addEventListener("error", reject);
        socket.addEventListener("open", () => socket.send("Authorization|" + token));
        socket.addEventListener("message", async event => {
            if (typeof event.data !== "string") { await client.receiveBinary(new Uint8Array(event.data).slice(2)); return; }
            const split = event.data.indexOf("|"); const action = event.data.slice(0, split); const response = JSON.parse(event.data.slice(split + 1));
            if (action === "Authorization") { client.negotiate(response.data); resolve(); }
            else client.receive(action, response.context ?? "", response.status, response.data ?? {}, response.details ?? response.message);
        });
    });
    await ready; assert.equal(client.supported, true);
    const adapter = {
        async stat(p) { try { const s = await fs.stat(path.join(root, p)); return { type: s.isDirectory() ? "folder" : "file", size: s.size, mtime: s.mtimeMs }; } catch (e) { if (e.code === "ENOENT") return null; throw e; } },
        async list(p) { const entries = await fs.readdir(path.join(root, p), { withFileTypes: true }); return { files: entries.filter(e => e.isFile()).map(e => p + "/" + e.name), folders: entries.filter(e => e.isDirectory()).map(e => p + "/" + e.name) }; },
        async readBinary(p) { return Uint8Array.from(await fs.readFile(path.join(root, p))).buffer; },
        async writeBinary(p, bytes) { await fs.writeFile(path.join(root, p), Buffer.from(bytes)); },
        async remove(p) { await fs.unlink(path.join(root, p)); }, async mkdir(p) { await fs.mkdir(path.join(root, p), { recursive: true }); }, async rmdir(p) { await fs.rmdir(path.join(root, p)); },
    };
    let backup = "continue", readOnly = false;
    const host = { configDir: () => ".custom", clientName: () => name, otherDirs: () => [], readOnly: () => readOnly, mobile: () => false, enabledPlugins: () => new Set(["fast-note-sync"]), async disablePlugin() {}, async addOtherDir() {}, async confirm() { return backup; }, async dependencies() { return "include"; }, async apply() {}, log() {} };
    const operations = new SystemOperations(client, adapter, host);
    return { root, client, operations, setBackup: v => backup = v, setReadOnly: v => readOnly = v, close: () => { client.disconnect(); socket.close(); },
        async put(p, content) { await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true }); await fs.writeFile(path.join(root, p), content); },
        async rows(profile) { const remote = await client.request("SysUnitList", { profile_id: profile, include_deleted: true }); return compareUnits(await new SystemScanner(adapter, new SystemHashCache()).scan(".custom", []), remote.units ?? [], ".custom", client.unitMaxSize, true); }
    };
}
const a = await device("vault-A"), b = await device("vault-B");
try {
    const { profile } = await a.client.request("SysProfileCreate", { name: "desktop" });
    await a.put(".custom/plugins/foo/main.js", "module.exports = {};"); await a.put(".custom/plugins/foo/manifest.json", '{"id":"foo"}');
    await a.put(".custom/plugins/foo/data.json", '{"value":1}'); await a.put(".custom/community-plugins.json", '["foo","fast-note-sync"]');
    await a.put(".custom/themes/Foo/theme.css", "a { color: red; }\r\n");
    let rows = await a.rows(profile.id); await a.operations.execute(profile.id, rows, "upload", { batch: true, allRows: rows });
    rows = await b.rows(profile.id); await b.operations.execute(profile.id, rows, "download", { batch: true, allRows: rows });
    assert.ok((await b.rows(profile.id)).every(row => row.state === "equal"));
    await a.put(".custom/plugins/foo/data.json", '{"value":2}');
    rows = await a.rows(profile.id); const programVersion = rows.find(r => r.unit_key === "plugins/foo#program").remote.current_version_id;
    await a.operations.execute(profile.id, rows.filter(r => r.unit_key === "plugins/foo#data"), "upload");
    rows = await a.rows(profile.id); assert.equal(rows.find(r => r.unit_key === "plugins/foo#program").remote.current_version_id, programVersion);
    b.setBackup("backup"); await b.put(".custom/plugins/foo/data.json", '{"value":3}'); rows = await b.rows(profile.id);
    await b.operations.execute(profile.id, rows.filter(r => r.unit_key === "plugins/foo#data"), "download");
    const history = await b.client.request("SysHistoryList", { profile_id: profile.id, unit_key: "plugins/foo#data", limit: 50 }); assert.equal(history.versions[0].event, "backup");
    const theme = (await a.rows(profile.id)).find(r => r.category === "themes"); await fs.rm(path.join(a.root, ".custom/themes/Foo"), { recursive: true });
    await a.operations.execute(profile.id, (await a.rows(profile.id)).filter(r => r.category === "themes"), "upload");
    const deletedTheme = (await b.rows(profile.id)).find(r => r.category === "themes");
    b.setBackup("continue"); await b.operations.execute(profile.id, [deletedTheme], "download", { versionId: deletedTheme.remote.current_version_id });
    assert.equal(await fs.stat(path.join(b.root, ".custom/themes/Foo")).then(() => true, () => false), false);
    a.setReadOnly(true); await a.operations.execute(profile.id, (await a.rows(profile.id)).filter(r => r.category === "themes"), "download", { versionId: theme.remote.current_version_id });
    assert.equal((await a.rows(profile.id)).find(r => r.category === "themes").state, "local-only");
    assert.equal(await fs.readFile(path.join(a.root, ".custom/themes/Foo/theme.css"), "utf8"), "a { color: red; }\r\n");
    await a.client.request("SysProfileDelete", { profile_id: profile.id }); assert.deepEqual((await b.client.request("SysProfileList")).profiles ?? [], []);
    console.log("Cross-stack live WebSocket: two filesystem vaults, bulk transfer, data-only upload, backup, delete, readonly restore and last-profile deletion passed");
} finally { a.close(); b.close(); }

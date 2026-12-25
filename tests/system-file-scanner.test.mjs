import assert from "node:assert/strict";
import { build } from "esbuild";
import { loadSystemFileVectors } from "./helpers/system-file-vectors.mjs";
const result = await build({ entryPoints: [new URL("../src/lib/system_sync/scanner.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "browser" });
const { classify, SystemScanner } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
for (const v of loadSystemFileVectors().classification) {
    const actual = classify(v.path, v.config_dir, v.other_dir);
    assert.equal(actual?.category ?? null, v.category, v.path);
    assert.equal(actual?.unit_key ?? null, v.unit_key, v.path);
}
const files = { ".custom/app.json": "{}", ".custom/workspace-custom.json": "{}", ".custom/workspace.json": "{}", ".custom/themes/Foo/a.css": "a", ".custom/themes/Foo/fonts/a.bin": "b" };
const folders = [".custom", ".custom/themes", ".custom/themes/Foo", ".custom/themes/Foo/fonts"];
const adapter = {
    async stat(path) { return files[path] !== undefined ? { type: "file", size: files[path].length, mtime: path.endsWith("bin") ? 200 : 100 } : folders.includes(path) ? { type: "folder", size: 0, mtime: 0 } : null; },
    async list(path) { const direct = item => item.startsWith(path + "/") && !item.slice(path.length + 1).includes("/"); return { files: Object.keys(files).filter(direct), folders: folders.filter(direct) }; },
    async readBinary(path) { return new TextEncoder().encode(files[path]).buffer; }
};
const cache = { async get(path, size, mtime, read) { await read(); return { blob_hash: "a".repeat(64), norm_hash: "b".repeat(64) }; } };
const units = await new SystemScanner(adapter, cache).scan(".custom", []);
assert.equal(units.length, 3);
assert.equal(units.find(u => u.unit_key === "root/workspace-custom.json").category, "core");
const theme = units.find(u => u.unit_key === "themes/Foo");
assert.equal(theme.mtime, 200);
assert.equal(theme.size, 2);
assert.deepEqual(theme.files.map(f => f.rel_path), ["a.css", "fonts/a.bin"]);
console.log("System file classification and scanner tests passed");
await assert.rejects(() => new SystemScanner(adapter, cache).scan(".custom", [".tools", ".tools/scripts"]), /Overlapping other directories/);
folders.push(".custom/plugins/foo",".custom/snippets",".extra");
Object.assign(files,{".custom/plugins/foo/main.js":"code",".custom/plugins/foo/cache.db":"1",".custom/snippets/a.css":"a",".extra/data.bin":"a"});
const targeted = new SystemScanner(adapter,cache);
for(const key of ["root/app.json","root/workspace-custom.json","plugins/foo#data","snippets/a.css","themes/Foo","other/.extra"]){
    const unit=await targeted.scanUnit(".custom",[],key);
    assert.equal(unit.unit_key,key);
    assert.equal(unit.files.length,key==="themes/Foo"?2:1);
}
for(const key of ["root/workspace.json","plugins/fast-note-sync#data","other/.custom","other/.extra/sub"]){
    await assert.rejects(targeted.scanUnit(".custom",[".extra"],key));
}

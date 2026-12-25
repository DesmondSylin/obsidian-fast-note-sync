import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { loadSystemFileVectors } from "./helpers/system-file-vectors.mjs";
const source = fs.readFileSync(new URL("../src/lib/system_sync/hasher.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { hashFile, unitHash, SystemHashCache } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const vectors = loadSystemFileVectors();
for (const file of vectors.files) {
    assert.deepEqual(await hashFile(file.rel_path, Buffer.from(file.bytes_hex, "hex")), { blob_hash: file.blob_hash, norm_hash: file.norm_hash }, file.id);
}
for (const unit of vectors.units) assert.equal(await unitHash(unit.files), unit.unit_hash);
const cache = new SystemHashCache();
let data = "a";
let reads = 0;
const read = async () => { reads++; return new TextEncoder().encode(data).buffer; };
const initial = await cache.get("a.txt", 1, 123, read);
data = "b";
assert.deepEqual(await cache.get("a.txt", 1, 123, read), initial);
assert.equal(reads, 1);
cache.clear();
assert.notDeepEqual(await cache.get("a.txt", 1, 123, read), initial);
assert.equal(reads, 2);
console.log("System file hash vectors and cache invalidation passed");
data = "a";
assert.deepEqual(await cache.get("a.txt",1,123,read,true),initial);
assert.equal(reads,3);

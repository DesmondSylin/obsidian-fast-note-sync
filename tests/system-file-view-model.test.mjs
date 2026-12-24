import assert from "node:assert/strict";
import { build } from "esbuild";
const bundle = await build({ entryPoints: ["src/views/system-sync/model.ts"], bundle: true, write: false, format: "esm" });
const { groupRows, batch } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const unit = (key, extra) => ({ category: key.split("/")[0], unit_key: key, state: "different", local: {mtime:1,size:3}, remote: {event:"upload",current_version_id:1,updated_at:"2026-01-01",size:5}, ...extra });
const { overview, deleted, backups } = groupRows([
    unit("plugins/a#program"), unit("plugins/a#data", {local:{mtime:2,size:5}}),
    unit("plugins/b#program", {state:"equal"}), unit("plugins/b#data", {state:"history-only",remote:{event:"backup"}}),
    unit("snippets/a.css", {tooLarge:true}), unit("snippets/b.css", {state:"history-only",remote:{event:"delete"}}),
    unit("plugins/c#program", {desktopOnly:true}), unit("other/.a/b",{writeBlocked:"overlapping-directories"}),
]);
const [plugins,,snippets,,,other] = overview;
assert.equal(overview.length,6);
assert.deepEqual(plugins.all.map(i=>i.name),["a","b","c"]);
assert.deepEqual(plugins.differences.map(i=>i.name),["a","c"]);
assert.deepEqual(plugins.all[0].local,{time:2,size:8});
assert.equal(plugins.all[1].rows.length,1);
assert.equal(deleted[0].unit_key,"snippets/b.css");
assert.equal(backups[0].unit_key,"plugins/b#data");
assert.equal(snippets.all[0].name,"a.css");
assert.equal(other.all[0].name,".a/b");
assert.equal(batch(other.all,"upload").count,0);
assert.equal(batch(plugins.all,"download").count,1);
assert.equal(batch(plugins.all,"download").rows.length,2);
assert.equal(batch(plugins.all,"upload").count,2);
assert.equal(batch(snippets.all,"upload").count,0);
assert.equal(batch(snippets.all,"download").count,1);

// The page driving the real SystemOperations: which units are actually sent or written.
import assert from "node:assert/strict";
import { decode, dialog, fakeServer, loadView, memoryVault, mount, resetGlobals } from "./helpers/system-view-harness.mjs";

const lib = await loadView({ realOperations: true });

/**
 * dataview: program and data differ. calendar: local only. templater: remote only.
 * desk: remote-only desktop plugin. huge: local only, over the limit. same: identical.
 */
async function scenario({ mobile = false, readOnly = false, files = {}, seed } = {}) {
    const vault = memoryVault({
        ".obsidian/plugins/dataview/main.js": "local program",
        ".obsidian/plugins/dataview/manifest.json": '{"id":"dataview"}',
        ".obsidian/plugins/dataview/data.json": "local data",
        ".obsidian/plugins/calendar/main.js": "calendar",
        ".obsidian/plugins/same/main.js": "same",
        ...files,
    });
    const server = fakeServer(lib);
    await server.unit("plugins/dataview#program", { "main.js": "remote program", "manifest.json": '{"id":"dataview"}' });
    await server.unit("plugins/dataview#data", { "data.json": "remote data" });
    await server.unit("plugins/templater#program", { "main.js": "templater" });
    await server.unit("plugins/same#program", { "main.js": "same" });
    await seed?.(server);
    resetGlobals();
    globalThis.mobile = mobile;
    const view = await mount(lib, { server, vault, readOnly });
    await view.click("category:plugins");
    return view;
}
const sent = view => view.server.actions("SysUnitCommit").map(data => `${data.event}:${data.unit_key}`).sort();
const written = view => [...view.vault.writes].sort();
const listed = () => dialog().modal.contentEl.children.filter(el => el.tag === "ul").flatMap(el => el.children.map(item => item.text));

// Upload: different and local-only only; a plugin is one item but each sub-unit is transferred.
{
    const view = await scenario();
    assert.match(view.textOf("batch:upload"), /upload_count\{"n":2\}/);
    assert.match(view.textOf("batch:download"), /download_count\{"n":2\}/);
    await view.click("batch:upload");
    assert.deepEqual(listed().sort(), ["plugins/calendar#program", "plugins/dataview#data", "plugins/dataview#program"]);
    assert.deepEqual(sent(view), [], "nothing is sent before confirmation");
    await dialog().choose("system_sync.continue");
    assert.deepEqual(sent(view), ["upload:plugins/calendar#program", "upload:plugins/dataview#data", "upload:plugins/dataview#program"]);
    assert.deepEqual(written(view), []);
    await view.unmount();
}
// Download: different and remote-only; local-only units stay.
{
    const view = await scenario();
    await view.click("batch:download");
    await dialog().choose("system_sync.without_backup");
    assert.deepEqual(written(view), [".obsidian/plugins/dataview/data.json", ".obsidian/plugins/dataview/main.js", ".obsidian/plugins/dataview/manifest.json", ".obsidian/plugins/templater/main.js"]);
    assert.equal(decode(view.vault.disk.get(".obsidian/plugins/calendar/main.js")), "calendar");
    assert.deepEqual(sent(view), [], "no backup was chosen");
    await view.unmount();
}
// Search narrows the batch to the visible items.
{
    const view = await scenario();
    await view.type("search", "data");
    assert.match(view.textOf("batch:upload"), /upload_count\{"n":1\}/);
    await view.click("batch:upload");
    await dialog().choose("system_sync.continue");
    assert.deepEqual(sent(view), ["upload:plugins/dataview#data", "upload:plugins/dataview#program"]);
    await view.type("search", "templater");
    assert.match(view.textOf("batch:upload"), /upload_count\{"n":0\}/);
    assert.equal(view.get("batch:upload").props.disabled, true, "nothing to upload");
    await view.click("batch:download");
    await dialog().choose("system_sync.continue");
    assert.deepEqual(written(view), [".obsidian/plugins/templater/main.js"]);
    await view.unmount();
}
// Direction limits: an oversized unit is not uploaded, a desktop-only plugin is not downloaded on mobile.
{
    const view = await scenario({
        mobile: true,
        files: { ".obsidian/plugins/huge/main.js": "x".repeat(64) },
        seed: server => server.unit("plugins/desk#program", { "manifest.json": '{"isDesktopOnly":true}', "main.js": "desk" }),
    });
    view.client.unitMaxSize = 48;
    await view.click("back");
    await view.click("recalculate");
    await view.click("category:plugins");
    assert.match(view.textOf("batch:upload"), /upload_count\{"n":2\}/, "huge is excluded");
    assert.match(view.textOf("batch:download"), /download_count\{"n":2\}/, "desk is excluded");
    assert.match(view.textOf("row:plugins/desk"), /reason_desktop/);
    assert.match(view.textOf("row:plugins/huge"), /reason_too_large/);
    await view.click("batch:upload");
    assert.ok(!listed().some(unit => unit.includes("huge")));
    await dialog().choose("system_sync.cancel");
    assert.deepEqual(sent(view), []);
    await view.click("batch:download");
    assert.ok(!listed().some(unit => unit.includes("desk")));
    await dialog().choose("system_sync.cancel");
    assert.deepEqual(written(view), []);
    await view.unmount();
}
// A category with only a local-only item offers upload only; read-only mode never uploads.
{
    const view = await scenario({ files: { ".obsidian/snippets/only.css": "a" } });
    await view.click("back");
    await view.click("category:snippets");
    assert.match(view.textOf("batch:upload"), /upload_count\{"n":1\}/);
    assert.equal(view.get("batch:download").props.disabled, true);
    await view.unmount();
    const locked = await scenario({ readOnly: true });
    assert.equal(locked.get("batch:upload").props.disabled, true);
    assert.equal(locked.get("batch:download").props.disabled, false);
    await locked.unmount();
}

// Only differences are listed by default; the panel can send the program sub-unit alone.
{
    const view = await scenario();
    assert.match(view.textOf("filter:differences"), /view_differences\{"n":3\}/);
    assert.match(view.textOf("filter:all"), /view_all\{"n":4\}/);
    assert.equal(view.query("row:plugins/same"), undefined);
    await view.click("row:plugins/dataview");
    await view.click("scope:program");
    await view.click("upload");
    assert.equal(dialog(), null, "a single upload needs no confirmation");
    assert.deepEqual(sent(view), ["upload:plugins/dataview#program"]);
    await view.unmount();
}

// ---- 4.2 confirmation dialogs ----
/** Snippets only, so applying never asks for a reload. */
async function snippets({ local = { "a.css": "local" }, readOnly = false, unitMaxSize, seed, historyHash = false } = {}) {
    const vault = memoryVault(Object.fromEntries(Object.entries(local).map(([name, content]) => [`.obsidian/snippets/${name}`, content])));
    const server = fakeServer(lib);
    server.historyHash = historyHash;
    for (const name of Object.keys(local)) await server.unit(`snippets/${name}`, { [name]: "remote" });
    await seed?.(server);
    resetGlobals();
    const view = await mount(lib, { server, vault, readOnly, unitMaxSize });
    await view.click("category:snippets");
    return view;
}
const text = (view, name = "a.css") => decode(view.vault.disk.get(`.obsidian/snippets/${name}`));
const styles = () => dialog().buttons.map(button => button.cls);
const remoteWrites = view => view.server.calls.filter(([action]) => ["SysUnitPrepare", "SysUnitCommit"].includes(action));
const download = async view => { await view.click("row:snippets/a.css"); await view.click("download"); };

for (const [choice, content, commits] of [["cancel", "local", []], ["backup_continue", "remote", ["backup:snippets/a.css"]], ["without_backup", "remote", []]]) {
    const view = await snippets();
    await download(view);
    assert.deepEqual(dialog().choices, ["system_sync.backup_continue", "system_sync.without_backup", "system_sync.cancel"]);
    assert.deepEqual(styles(), ["mod-cta", "", ""]);
    assert.equal(globalThis.focused, dialog().buttons.at(-1), "Enter cancels by default");
    assert.match(dialog().text, /backup_warning/);
    await dialog().choose(`system_sync.${choice}`);
    assert.equal(dialog(), null, "one dialog only");
    assert.equal(text(view), content, choice);
    assert.deepEqual(sent(view), commits, choice);
    await view.unmount();
}
// Dismissing the dialog (Escape, close button) is the same as cancelling.
{
    const view = await snippets();
    await download(view);
    await dialog().dismiss();
    assert.equal(text(view), "local");
    assert.deepEqual(written(view), []);
    assert.deepEqual(remoteWrites(view), []);
    await view.unmount();
}
// Deleting the local copy is destructive and styled as such.
{
    const view = await snippets({ local: { "a.css": "local" }, historyHash: true, seed: server => { server.units.length = 0; } });
    await view.click("row:snippets/a.css");
    await view.click("download");
    assert.match(dialog().text, /delete_warning/);
    assert.deepEqual(styles(), ["mod-warning", ""]);
    await dialog().choose("system_sync.continue");
    assert.equal(view.vault.disk.size, 0);
    await view.unmount();
}
// Dependencies of a settings file: include, download anyway, cancel.
for (const [choice, expected] of [["include_dependencies", [".obsidian/appearance.json", ".obsidian/themes/Bar/theme.css"]], ["download_anyway", [".obsidian/appearance.json"]], ["cancel", []]]) {
    const vault = memoryVault({ ".obsidian/appearance.json": "{}" });
    const server = fakeServer(lib);
    await server.unit("root/appearance.json", { "appearance.json": '{"cssTheme":"Bar"}' });
    await server.unit("themes/Bar", { "theme.css": "bar" });
    resetGlobals();
    const view = await mount(lib, { server, vault });
    await view.click("category:system");
    await view.click("row:root/appearance.json");
    await view.click("download");
    assert.deepEqual(dialog().choices, ["system_sync.include_dependencies", "system_sync.download_anyway", "system_sync.cancel"]);
    await dialog().choose(`system_sync.${choice}`);
    if (choice !== "cancel") {
        await dialog().choose("system_sync.without_backup");
        assert.deepEqual(dialog().choices, ["system_sync.reload_app", "system_sync.later"], "apply step is still offered");
        await dialog().choose("system_sync.later");
    }
    assert.equal(dialog(), null);
    assert.deepEqual(written(view), expected, choice);
    assert.deepEqual(remoteWrites(view), []);
    await view.unmount();
}
// Read-only mode: no backup option and nothing is written remotely.
{
    const view = await snippets({ readOnly: true });
    await download(view);
    assert.deepEqual(dialog().choices, ["system_sync.without_backup", "system_sync.cancel"]);
    await dialog().choose("system_sync.without_backup");
    assert.equal(text(view), "remote");
    assert.deepEqual(remoteWrites(view), []);
    await view.unmount();
}
// Everything oversized: no backup option, the limit is stated.
{
    const view = await snippets({ local: { "a.css": "far too large" }, unitMaxSize: 8 });
    await download(view);
    assert.deepEqual(dialog().choices, ["system_sync.without_backup", "system_sync.cancel"]);
    assert.match(dialog().text, /oversized_warning\{"limit":"8 B"\}/);
    assert.match(dialog().text, /snippets\/a\.css/);
    assert.doesNotMatch(dialog().text, /oversized_partial|backup_warning/);
    await dialog().choose("system_sync.cancel");
    assert.equal(text(view), "far too large");
    await view.unmount();
}
// Partly oversized batch: the dialog names what is not backed up.
for (const readOnly of [false, true]) {
    const view = await snippets({ local: { "a.css": "far too large", "b.css": "tiny" }, unitMaxSize: 8, readOnly });
    await view.click("batch:download");
    assert.deepEqual(listed(), ["snippets/a.css", "snippets/b.css", "snippets/b.css", "snippets/a.css"], "affected units, then backup, then oversized");
    assert.match(dialog().text, /oversized_warning/);
    if (readOnly) {
        assert.deepEqual(dialog().choices, ["system_sync.without_backup", "system_sync.cancel"]);
        await dialog().choose("system_sync.without_backup");
        assert.deepEqual(remoteWrites(view), []);
    } else {
        assert.deepEqual(dialog().choices, ["system_sync.backup_continue", "system_sync.without_backup", "system_sync.cancel"]);
        assert.match(dialog().text, /oversized_partial/);
        await dialog().choose("system_sync.backup_continue");
        assert.deepEqual(sent(view), ["backup:snippets/b.css"]);
    }
    assert.equal(text(view, "a.css"), "remote");
    assert.equal(text(view, "b.css"), "remote");
    await view.unmount();
}
// Restoring shows one dialog that also asks about the backup, with the version time.
for (const historyHash of [false, true]) {
    const view = await snippets({ historyHash });
    await view.click("row:snippets/a.css");
    await view.click("history");
    await view.click(`version:${view.keys("version:")[0]}`);
    assert.match(dialog().title, /confirm_restore\{"time":"[\d/]*12\/05 07:06"\}/);
    assert.match(dialog().text, /restore_replace/);
    assert.deepEqual(dialog().choices, historyHash ? ["system_sync.restore", "system_sync.cancel"] : ["system_sync.backup_restore", "system_sync.restore_without_backup", "system_sync.cancel"]);
    await dialog().choose("system_sync.cancel");
    assert.equal(dialog(), null);
    assert.equal(text(view), "local");
    assert.deepEqual(sent(view), []);
    await view.unmount();
}
// A replaced version beyond the loaded page is confirmed with its own time.
{
    const view = await snippets({ seed: async server => {
        const unit = server.units[0], versions = server.history.get("snippets/a.css");
        versions.length = 0;
        versions.push(await server.version(unit.id, { "a.css": "before deletion" }, { id: 1, created_at: "2026-11-28T18:20:00" }));
        for (let id = 2; id <= 60; id++) versions.push(await server.version(unit.id, { "a.css": `v${id}` }, { id, created_at: "2026-11-29T00:00:00" }));
        versions.push(await server.version(unit.id, {}, { id: 61, event: "delete", replaced_version_id: 1, created_at: "2026-12-01T09:40:00" }));
        Object.assign(unit, { event: "delete", current_version_id: 61 });
    } });
    // The local file still exists, so the unit is listed as local only.
    await view.click("row:snippets/a.css");
    await view.click("history");
    await view.click("version:61");
    await view.click("restore-previous");
    assert.match(dialog().title, /confirm_restore\{"time":"[\d/]*11\/28 18:20"\}/);
    await dialog().choose("system_sync.restore_without_backup");
    assert.equal(text(view), "before deletion");
    await view.unmount();
}

// ---- history restores end to end ----
/** Restores through the page and returns the row status afterwards. */
async function restore({ local, seed, open, auto }) {
    const vault = memoryVault(local ? { ".obsidian/snippets/a.css": local } : {});
    const server = fakeServer(lib);
    await seed(server);
    resetGlobals();
    const view = await mount(lib, { server, vault, auto });
    await open(view);
    return view;
}
const viaDeleted = async view => { await view.click("entry:deleted"); await view.click("deleted:snippets/a.css"); };
const deletedUnit = async server => {
    const unit = await server.unit("snippets/a.css", { "a.css": "before deletion" });
    const versions = server.history.get("snippets/a.css");
    versions.push(await server.version(unit.id, {}, { id: 900, event: "delete", replaced_version_id: versions[0].id, created_at: "2026-12-01T09:40:00" }));
    Object.assign(unit, { event: "delete", current_version_id: 900 });
};
// Content before a deletion comes back and the item becomes local only.
{
    const view = await restore({ seed: deletedUnit, open: viaDeleted });
    await view.click("version:900");
    await view.click("restore-previous");
    await dialog().choose("system_sync.restore");
    assert.equal(decode(view.vault.disk.get(".obsidian/snippets/a.css")), "before deletion");
    assert.deepEqual(sent(view), []);
    await view.click("history-back");
    await view.click("back");
    await view.click("category:snippets");
    assert.match(view.textOf("row:snippets/a.css"), /system_sync\.local-only/);
    await view.unmount();
}
// Choosing "delete local" on a deletion version removes only the local file.
{
    const view = await restore({ auto:true, local: "local", seed: deletedUnit, open: async view => {
        await view.click("category:snippets");
        await view.click("row:snippets/a.css");
        await view.click("history");
    } });
    await view.click("version:900");
    const sync=view.plugin.systemCoordinator;
    await sync.enable("snippets/a.css",async()=>"upload");
    assert.ok(sync.units.has("snippets/a.css"));
    await view.click("delete-local");
    assert.match(dialog().text, /restore_delete/);
    await dialog().choose("system_sync.restore_without_backup");
    assert.equal(view.vault.disk.size, 0);
    assert.deepEqual(sent(view), []);
    assert.equal(view.server.units[0].current_version_id, 900, "remote is unchanged");
    assert.ok(!sync.units.has("snippets/a.css"));sync.dispose();
    await view.unmount();
}
// A backup-only unit can be brought back.
{
    const view = await restore({ seed: server => server.unit("snippets/a.css", { "a.css": "from backup" }, { event: "backup" }), open: viaDeleted });
    await view.click(`version:${view.keys("version:")[0]}`);
    await dialog().choose("system_sync.restore");
    assert.equal(decode(view.vault.disk.get(".obsidian/snippets/a.css")), "from backup");
    await view.click("history-back");
    await view.click("back");
    await view.click("category:snippets");
    assert.match(view.textOf("row:snippets/a.css"), /system_sync\.local-only/);
    await view.unmount();
}
// Restoring an older version leaves the remote current version alone and shows a difference.
{
    let older;
    const view = await restore({ local: "current", seed: async server => {
        const unit = await server.unit("snippets/a.css", { "a.css": "current" });
        older = await server.version(unit.id, { "a.css": "older" }, { id: 5, created_at: "2026-11-01T00:00:00" });
        server.history.get("snippets/a.css").push(older);
        server.historyHash = true;
    }, open: async view => {
        await view.click("category:snippets");
        await view.click("filter:all");
        await view.click("row:snippets/a.css");
        await view.click("history");
    } });
    await view.click(`version:${older.id}`);
    await dialog().choose("system_sync.restore");
    assert.equal(decode(view.vault.disk.get(".obsidian/snippets/a.css")), "older");
    assert.deepEqual(sent(view), []);
    await view.click("history-back");
    assert.match(view.textOf("row:snippets/a.css"), /system_sync\.different/);
    await view.unmount();
}

console.log("System sync view operations: batches, confirmation dialogs and restores passed");
for (const mode of ["upload","download","readonly","stale"]){
    resetGlobals();
    const server=fakeServer(lib),key="snippets/a.css",path=".obsidian/"+key;
    const vault=memoryVault({[path]:"local"});
    await server.unit(key,{"a.css":"remote"});
    const view=await mount(lib,{server,vault,auto:true,readOnly:mode==="readonly"});
    const auto=view.plugin.systemCoordinator;
    auto.units.set(key,{phase:"idle",base:{local:"base",remote:"base",version:1}});
    await auto.refresh();await auto.refresh();
    await view.click("auto-later");
    assert.equal(globalThis.dialogs.length,0);
    assert.equal(globalThis.notices.filter(n=>n.includes("auto_conflict")).length,1);
    await view.click("auto-later");
    if(mode==="upload"){
        await view.click("keep:"+key);assert.equal(auto.units.get(key).phase,"waiting");
    }else{
        if(mode==="readonly")assert.ok(view.get("keep:"+key).props.disabled);
        await view.click("take:"+key);
        assert.equal(auto.units.get(key).phase,"backup");
        await auto.refresh();await view.click("auto-later");await view.click("auto-later");
        assert.equal(globalThis.notices.filter(n=>n.includes("auto_backup")).length,1);
        if(mode==="stale")vault.disk.set(path,new TextEncoder().encode("later"));
        await view.click("skip:"+key);
        assert.equal(decode(vault.disk.get(path)),mode==="stale"?"later":"remote");
    }
    await view.unmount();auto.dispose();
}

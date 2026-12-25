import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const source = fs.readFileSync(new URL("../src/lib/system_sync/applier.ts", import.meta.url), "utf8");
const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { SystemApplier, ReloadQueue } = await import(`data:text/javascript;base64,${Buffer.from(output).toString("base64")}`);
const calls = [];
let broken = false;
const host = { hotReloads: () => false, currentTheme: () => "Foo", enabledPlugins: () => new Set(["foo", "bar"]), readSnippets() { if (broken) throw Error("unsupported"); calls.push("snippets"); }, setTheme(name) { calls.push(name); }, disablePlugin(id) { calls.push(`disable:${id}`); }, enablePlugin(id) { calls.push(`enable:${id}`); }, reloadApp() { calls.push("reload"); } };
const prompts = [];
const applier = new SystemApplier(host, async (plugins, appReload) => { prompts.push({ plugins, appReload }); return { plugins, reloadApp: false }; });
await applier.apply([{ category: "snippets", unit_key: "snippets/a.css" }, { category: "themes", unit_key: "themes/Foo" }]);
assert.deepEqual(calls, ["snippets", "Foo"]);
await applier.apply([{ category: "plugins", unit_key: "plugins/foo#program" }, { category: "plugins", unit_key: "plugins/foo#data" }, { category: "plugins", unit_key: "plugins/bar#program" }, { category: "plugins", unit_key: "plugins/disabled#program" }]);
assert.equal(prompts.length, 1);
assert.deepEqual(prompts[0].plugins, ["foo", "bar"]);
assert.deepEqual(calls.slice(2), ["disable:foo", "enable:foo", "disable:bar", "enable:bar"]);
broken = true;
await applier.apply([{ category: "snippets", unit_key: "snippets/a.css" }]);
assert.equal(prompts[1].appReload, true);
await applier.apply([{ category: "system", unit_key: "root/app.json" }, { category: "core", unit_key: "root/graph.json" }]);
assert.equal(prompts.length, 3);
console.log("System file apply batching and API fallback passed");
for(const mode of ["reload","disable","uninstall"]){
    const updates=[],instances={a:{},b:{}},enabled=new Set(["a","b"]);
    const queue=new ReloadQueue((keys,added)=>updates.push([keys,added]));
    queue.add("plugins/a#data",instances.a);
    queue.add("plugins/a#data",instances.a);
    queue.add("plugins/b#data",instances.b);
    assert.deepEqual(updates,[[["plugins/a#data"],true],[["plugins/a#data","plugins/b#data"],true]]);
    if(mode==="reload")instances.a={};
    if(mode==="disable")enabled.delete("a");
    if(mode==="uninstall")delete instances.a;
    queue.reconcile(enabled,instances);
    assert.deepEqual(updates.at(-1),[["plugins/b#data"],false]);
    queue.clear();assert.deepEqual(updates.at(-1),[[],false]);
}
{
    const load = async file => {
        const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../src/lib/system_sync/${file}.ts`, import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
        return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
    };
    const { hotReloads, changesStartupAppearance } = await load("hot-reload");
    const { reloadGroups } = await load("applier");
    const fn = () => { throw Error("capabilities are only inspected"); };
    const watcher = { onConfigFileChange: fn, onExternalSettingsChange: fn };
    const core = { bookmarks: { ...watcher, enabled: true, instance: watcher }, slides: { ...watcher, enabled: true, instance: {} }, graph: { enabled: false, instance: {} } };
    const app = () => ({
        vault: { reloadConfig: fn }, customCss: { reloadTheme: fn }, hotkeyManager: { onConfigFileChange: fn }, metadataTypeManager: { onConfigFileChange: fn },
        internalPlugins: { getPluginById: id => core[id] ?? null }, plugins: { plugins: { hooked: watcher, plain: { onConfigFileChange: fn } } },
    });
    const unit = (unit_key, changed = [unit_key.split("/").at(-1)], extra = {}) => ({
        category: unit_key.startsWith("plugins/") ? "plugins" : "system", unit_key, changed, removed: [], ...extra });
    for (const [subject, expected] of [
        ...["app", "appearance", "hotkeys", "types", "bookmarks", "graph"].map(name => [unit(`root/${name}.json`), true]),
        ...["core-plugins", "community-plugins", "slides", "unknown", "constructor"].map(name => [unit(`root/${name}.json`), false]),
        [unit("root/appearance.json", undefined, { startupOnly: true }), false],
        [unit("root/hotkeys.json", [], { removed: ["hotkeys.json"] }), false],
        [unit("root/hotkeys.json", undefined, { changed: undefined }), false],
        [unit("plugins/hooked#data", ["data.json"]), true],
        [unit("plugins/hooked#data", ["data.json", "cache.json"]), false],
        [unit("plugins/hooked#data", ["data.json"], { removed: ["cache.json"] }), false],
        [unit("plugins/hooked#program", ["main.js"]), false],
        [unit("plugins/plain#data", ["data.json"]), false],
        [unit("plugins/missing#data", ["data.json"]), false],
    ]) assert.equal(hotReloads(app(), subject), expected, JSON.stringify(subject));
    // An Obsidian version without a recognizable capability keeps the reminder.
    for (const [member, key] of [["vault", "app"], ["vault", "appearance"], ["customCss", "appearance"], ["hotkeyManager", "hotkeys"], ["metadataTypeManager", "types"], ["internalPlugins", "bookmarks"]]) {
        for (const value of [undefined, {}]) if (member !== "internalPlugins" || !value) {
            assert.equal(hotReloads({ ...app(), [member]: value }, unit(`root/${key}.json`)), false, `${member} ${key}`);
        }
    }
    assert.equal(hotReloads({ ...app(), plugins: undefined }, unit("plugins/hooked#data", ["data.json"])), false);

    const bytes = value => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
    for (const [before, after, expected] of [
        [{ cssTheme: "A", enabledCssSnippets: ["a", "b"] }, { cssTheme: "B", accentColor: "#fff", enabledCssSnippets: ["b", "a"] }, false],
        [{}, { enabledCssSnippets: [], translucency: false }, false],
        [{ enabledCssSnippets: ["a"] }, { enabledCssSnippets: [] }, true],
        [{}, { translucency: true }, true],
        ["{", {}, true], [{}, "{", true], [{}, { enabledCssSnippets: 1 }, true],
    ]) assert.equal(changesStartupAppearance(bytes(before), bytes(after)), expected, JSON.stringify([before, after]));
    assert.equal(changesStartupAppearance(undefined, bytes({ enabledCssSnippets: ["a"] })), true);
    assert.deepEqual(reloadGroups(["plugins/a#data", "plugins/a#program", "root/core-plugins.json", "themes/X"]), { plugins: ["a"], app: ["core-plugins.json", "X"] });

    const asked = [];
    const silent = new SystemApplier({ ...host, hotReloads: subject => subject.unit_key !== "plugins/bar#data", readSnippets() {} }, async (...args) => { asked.push(args); return { plugins: [], reloadApp: false }; });
    await silent.apply([unit("root/hotkeys.json"), unit("plugins/foo#data")]);
    assert.deepEqual(asked, []);
    await silent.apply([unit("root/hotkeys.json"), unit("plugins/foo#data"), unit("plugins/bar#data")]);
    assert.deepEqual(asked, [[["bar"], false]]);
    console.log("Hot reload detection passed");
}

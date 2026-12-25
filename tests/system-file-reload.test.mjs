// Reload reminders: the background notice, the sync page marks and the manual download dialog.
import assert from "node:assert/strict";
import { act } from "react-test-renderer";
import { decode, dialog, fakeServer, loadView, memoryVault, mount, resetGlobals, settle } from "./helpers/system-view-harness.mjs";

const lib = await loadView({ realOperations: true });
const fn = () => {};
const hooked = () => ({ onConfigFileChange: fn, onExternalSettingsChange: fn });
const pluginFiles = id => ({ [`.obsidian/plugins/${id}/main.js`]: id, [`.obsidian/plugins/${id}/manifest.json`]: JSON.stringify({ id }), [`.obsidian/plugins/${id}/data.json`]: "v1" });
const unit = (unit_key, changed = ["data.json"]) => ({ category: unit_key.startsWith("plugins/") ? "plugins" : "system", unit_key, changed, removed: [] });
const walk = el => [el, ...el.children.flatMap(walk)];
const text = notice => walk(notice.message).map(el => el.text).filter(Boolean);
const button = (notice, label) => walk(notice.message).find(el => el.tag === "button" && el.text === `system_sync.${label}`);
const shown = () => globalThis.noticeObjects.filter(notice => notice.containerEl.isConnected);

function capable(app, reloaded = []) {
    app.vault.reloadConfig = fn; app.customCss.reloadTheme = fn; app.hotkeyManager = { onConfigFileChange: fn };
    app.commands = { executeCommandById: id => reloaded.push(id) };
    app.plugins = {
        enabledPlugins: new Set(["foo", "bar", "hooked"]), plugins: { foo: {}, bar: {}, hooked: hooked() },
        async disablePlugin(id) { reloaded.push(`disable:${id}`); delete this.plugins[id]; }, async loadManifests() {},
        async enablePlugin(id) { reloaded.push(`enable:${id}`); if (this.broken) throw new Error("broken"); this.plugins[id] = {}; },
    };
    return reloaded;
}
async function setup(options = {}) {
    resetGlobals();
    const server = fakeServer(lib);
    await options.seed?.(server);
    const vault = memoryVault({ ...pluginFiles("foo"), ...pluginFiles("bar"), ...pluginFiles("hooked"), ".obsidian/hotkeys.json": "{}", ".obsidian/core-plugins.json": "{}" });
    const view = await mount(lib, { server, vault, auto: true, width: options.width });
    const reloaded = capable(view.plugin.app);
    const auto = view.plugin.systemCoordinator;
    const apply = async (...units) => { await act(async () => { await auto.background.host.apply(units); }); await settle(); };
    return { server, view, auto, reloaded, apply, async close() { await view.unmount(); auto.dispose(); } };
}

// One notice at a time, only the actions it needs, and a fresh countdown for every added unit.
{
    const h = await setup();
    await h.apply(unit("root/hotkeys.json", ["hotkeys.json"]), unit("plugins/hooked#data"));
    assert.deepEqual(globalThis.noticeObjects, []);
    assert.deepEqual(h.auto.reloads, []);

    await h.apply(unit("plugins/foo#data"));
    const [first] = shown();
    assert.equal(first.duration, 10000);
    assert.deepEqual(text(first), ["system_sync.reload_plugins_needed foo", "system_sync.reload_plugins"]);

    await h.apply(unit("plugins/foo#data"));
    assert.equal(globalThis.noticeObjects.length, 1, "the same unit does not remind twice");

    await h.apply(unit("plugins/bar#data"), unit("root/core-plugins.json", ["core-plugins.json"]));
    assert.equal(shown().length, 1);
    assert.notEqual(shown()[0], first);
    assert.equal(shown()[0].duration, 10000);
    assert.deepEqual(text(shown()[0]), ["system_sync.reload_plugins_needed foo, bar", "system_sync.reload_plugins", "system_sync.reload_needed core-plugins.json", "system_sync.reload_app"]);
    assert.deepEqual(h.reloaded, [], "nothing reloads without the user");

    // The notice timing out leaves the units pending, and repeating them stays quiet.
    shown()[0].hide();
    const count = globalThis.noticeObjects.length;
    await h.apply(unit("plugins/foo#data"));
    assert.equal(globalThis.noticeObjects.length, count);
    assert.deepEqual(h.auto.reloads, ["plugins/foo#data", "plugins/bar#data", "root/core-plugins.json"]);

    // Reloaded by the user in the meantime: the next change is a new reminder.
    h.view.plugin.app.plugins.plugins.foo = {};
    await h.apply(unit("plugins/foo#data"));
    assert.equal(globalThis.noticeObjects.length, count + 1);
    assert.deepEqual([...h.auto.reloads].sort(), ["plugins/bar#data", "plugins/foo#data", "root/core-plugins.json"]);

    // The button in the notice handles the plugins and keeps what still needs Obsidian.
    const notice = shown()[0];
    await act(async () => { button(notice, "reload_plugins").onclick({ stopPropagation() {} }); });
    await settle();
    assert.deepEqual([...h.reloaded].sort(), ["disable:bar", "disable:foo", "enable:bar", "enable:foo"]);
    assert.deepEqual(h.auto.reloads, ["root/core-plugins.json"]);
    assert.deepEqual(text(notice), ["system_sync.reload_needed core-plugins.json", "system_sync.reload_app"]);
    button(notice, "reload_app").onclick();
    assert.equal(h.reloaded.at(-1), "app:reload");
    await h.close();
    assert.deepEqual(shown(), []);
}

// The sync page keeps the pending units after the notice is gone.
{
    const h = await setup({ width: 1200, seed: async server => { for (const id of ["foo", "bar"]) await server.unit(`plugins/${id}#data`, { "data.json": "v1" }); } });
    await h.view.click("filter:all");
    assert.equal(h.view.query("reload-plugins"), undefined);
    await h.apply(unit("plugins/foo#data"), unit("root/core-plugins.json", ["core-plugins.json"]));
    shown()[0].hide();
    assert.ok(h.view.text().includes("system_sync.reload_pending"));
    const row = id => h.view.byClass("fns-system-item").find(node => node.findAll(child => child.props["data-focus"] === `row:plugins/${id}`).length);
    const marked = id => row(id).findAll(node => node.props.role === "status").some(node => node.children.join("").includes("system_sync.reload_pending"));
    assert.ok(marked("foo")); assert.ok(!marked("bar"));
    assert.ok(h.view.query("reload-app"));
    await h.view.click("reload-plugins");
    assert.equal(h.view.query("reload-plugins"), undefined);
    assert.ok(!marked("foo"));
    assert.ok(h.view.query("reload-app"), "settings still wait for Obsidian");
    await h.view.click("reload-app");
    assert.equal(h.reloaded.at(-1), "app:reload");

    // A failed reload is reported on the page.
    await h.apply(unit("plugins/bar#data"));
    h.view.plugin.app.plugins.broken = true;
    await h.view.click("reload-plugins");
    assert.ok(h.view.byRole("alert").some(node => node.children.join("").includes("broken")));
    await h.close();
}

// End to end: automatic downloads stay quiet unless the change is not picked up.
{
    const keys = { "root/hotkeys.json": "hotkeys.json", "plugins/hooked#data": "data.json", "plugins/foo#data": "data.json" };
    const h = await setup({ seed: async server => {
        await server.unit("root/hotkeys.json", { "hotkeys.json": "{}" });
        for (const id of ["foo", "hooked"]) await server.unit(`plugins/${id}#data`, { "data.json": "v1" });
    } });
    h.server.historyHash = true;
    for (const [key, file] of Object.entries(keys)) {
        await h.auto.enable(key, async () => undefined);
        const remote = h.server.units.find(entry => entry.unit_key === key);
        const version = await h.server.version(remote.id, { [file]: '{"v":2}' });
        remote.unit_hash = version.unit_hash; remote.current_version_id = version.id;
    }
    await act(async () => { await h.auto.refresh(); });
    await settle();
    for (const path of ["hotkeys.json", "plugins/hooked/data.json", "plugins/foo/data.json"]) assert.equal(decode(h.view.vault.disk.get(`.obsidian/${path}`)), '{"v":2}');
    assert.deepEqual(h.auto.reloads, ["plugins/foo#data"]);
    assert.equal(globalThis.noticeObjects.length, 1);
    await h.close();
}

// Manual downloads ask only for the reload that is needed.
{
    const stubbed = await loadView();
    for (const [units, choices, answer, expected] of [
        [[unit("root/hotkeys.json", ["hotkeys.json"])], null],
        [[unit("plugins/foo#program", ["main.js"]), unit("plugins/bar#data")], ["reload_plugins", "later"], "reload_plugins", ["disable:foo", "enable:foo", "disable:bar", "enable:bar"]],
        [[unit("plugins/foo#data")], ["reload_plugins", "later"], "later", []],
        [[unit("root/core-plugins.json", ["core-plugins.json"])], ["reload_app", "later"], "reload_app", ["app:reload"]],
        [[unit("plugins/foo#data"), unit("root/core-plugins.json", ["core-plugins.json"])], ["reload_plugins", "reload_app", "later"], "reload_app", ["app:reload"]],
        [[unit("plugins/foo#data"), unit("root/core-plugins.json", ["core-plugins.json"])], ["reload_plugins", "reload_app", "later"], "reload_plugins", ["disable:foo", "enable:foo"]],
    ]) {
        resetGlobals();
        const view = await mount(stubbed, { server: fakeServer(stubbed) });
        const reloaded = capable(view.plugin.app);
        const done = globalThis.operationHost.apply(units);
        await settle();
        if (!choices) assert.equal(dialog(), null);
        else {
            assert.deepEqual(dialog().choices, choices.map(choice => `system_sync.${choice}`));
            await dialog().choose(`system_sync.${answer}`);
            assert.deepEqual(reloaded, expected);
        }
        await done;
        await view.unmount();
    }
}
console.log("Reload reminders: notice, sync page and manual dialog passed");

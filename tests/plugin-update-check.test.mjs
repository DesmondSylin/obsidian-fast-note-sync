// "Check for updates": the direct GitHub query and the version window that uses it.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import React from "react";
import Renderer, { act } from "react-test-renderer";

const require = createRequire(import.meta.url);
const repo = "https://api.github.com/repos/DesmondSylin/obsidian-fast-note-sync/releases";
const stubs = {
    obsidian: `
        export class Modal { constructor(app) { this.app = app; this.containerEl = { addClass() {}, removeClass() {} }; this.titleEl = { setText() {} }; this.contentEl = { empty() {} }; } close() { globalThis.closed++; this.onClose(); } }
        export class App {} export class Component { load() {} unload() {} }
        export const MarkdownRenderer = { async render() {} };
        export const requireApiVersion = () => true; export const setIcon = () => {};
        export const requestUrl = async request => { globalThis.requests.push(request); return globalThis.respond(request.url); };`,
    "react-dom/client": "export const createRoot = () => ({ render(element) { globalThis.rendered = element; }, unmount() {} });",
    lang: "export const $ = key => key;",
    helpers: "export const dumpError = () => {}; export const showSyncNotice = message => globalThis.notices.push(message); export const getPluginDir = () => '';",
    "confirm-modal": "export class ConfirmModal {}",
};
const bundle = await build({
    stdin: { contents: 'export { AboutModal } from "./src/views/about-modal"; export { findPluginUpdates } from "./src/lib/plugin_install";', resolveDir: new URL("../", import.meta.url).pathname },
    bundle: true, write: false, platform: "node", format: "cjs", external: ["react"],
    plugins: [{ name: "host", setup(b) {
        b.onResolve({ filter: /.*/ }, ({ path }) => { const name = path in stubs ? path : path.split("/").at(-1); return name in stubs ? { path: name, namespace: "host" } : undefined; });
        b.onLoad({ filter: /.*/, namespace: "host" }, ({ path }) => ({ loader: "js", contents: stubs[path] }));
    } }],
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
const { AboutModal, findPluginUpdates } = module.exports;
const reset = respond => Object.assign(globalThis, { window: globalThis, requests: [], notices: [], closed: 0, respond });

const release = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: `notes ${tag}`, assets: [{ name: `fast-note-sync-v${tag}.zip`, state: "uploaded" }], ...extra });
const ok = json => ({ status: 200, headers: {}, json });
const current = "2.4.0-dv-6";
const versions = async (...pages) => {
    reset(url => ok(pages[Number(new URL(url).searchParams.get("page")) - 1]));
    return (await findPluginUpdates(current)).map(update => update.version);
};

assert.deepEqual(await versions([
    release("2.4.0-dv-9"), release("2.4.0-dv-10"), release("2.4.0-dv-9"), release(current), release("2.4.0-dv-5"), release("2.5.0"), release("dv-1"),
    release("v2.4.0-dv-11"), release("2.4.0-dv-12", { draft: true }), release("2.4.0-dv-13", { prerelease: true }), release("2.4.0-dv-14", { assets: [] }),
    release("2.4.0-dv-15", { assets: [{ name: "fast-note-sync-v2.4.0-dv-15.zip", state: "starter" }] }), release("2.4.0-dv-16", { assets: undefined }), null, {},
]), ["2.4.0-dv-10", "2.4.0-dv-9"]);
assert.deepEqual(requests.map(request => request.url), [`${repo}?per_page=100&page=1`]);
const full = Array.from({ length: 100 }, (_, n) => release(`2.4.0-dv-${n + 1}`));
assert.equal((await versions(full, [release("2.5.0-dv-1")]))[0], "2.5.0-dv-1");
assert.deepEqual(requests.map(request => request.url), [1, 2].map(page => `${repo}?per_page=100&page=${page}`));
assert.deepEqual(await versions([release(current)]), []);
for (const [response, message] of [
    [{ status: 403, headers: { "x-ratelimit-remaining": "0" }, json: {} }, /check_limited/], [{ status: 429, headers: {}, json: {} }, /check_limited/],
    [{ status: 403, headers: {}, json: {} }, /HTTP 403/], [{ status: 500, headers: {}, json: null }, /HTTP 500/], [ok({ message: "not a list" }), /HTTP 200/],
]) { reset(() => response); await assert.rejects(findPluginUpdates(current), message); }
reset(url => url.endsWith("page=1") ? ok(full) : { status: 500, headers: {}, json: null });
await assert.rejects(findPluginUpdates(current), /HTTP 500/, "an incomplete list is not a result");

const announced = { latest: "2.4.0-dv-7", isNew: true, newChangelog: "announced", history: [] };
const nothing = { latest: "", isNew: false, newChangelog: "", history: [] };
async function open(respond, info = nothing, upgrade = async () => false) {
    reset(respond);
    const upgrades = [];
    // Neither the websocket nor the API client exists: checking must work without the service.
    const plugin = { app: {}, manifest: { id: "fast-note-sync", version: current }, versionManager: {
        subscribe: () => () => {}, getVersionData: () => ({ plugin: { current, currentChangelog: "", link: "", ...info }, server: {} }),
        upgradePlugin: async (progress, signal, specified) => { upgrades.push(specified); return upgrade(); },
    } };
    const modal = new AboutModal({}, plugin, "plugin");
    modal.onOpen();
    let tree;
    await act(async () => { tree = Renderer.create(globalThis.rendered); });
    const textOf = node => typeof node === "string" ? node : node.children.map(textOf).join(" ");
    const button = label => tree.root.findAll(node => node.type === "button" && textOf(node).includes(label))[0];
    return { upgrades, tree, button, text: () => textOf(tree.root), async press(label) { await act(async () => { button(label).props.onClick(); }); } };
}
const check = "ui.version.check_update", upgrade = "ui.version.upgrade_plugin", latest = "ui.version.up_to_date";
{
    const view = await open(() => ok([release("2.4.0-dv-8"), release("2.4.0-dv-7")]));
    assert.equal(requests.length, 0, "opening the window sends nothing");
    assert.ok(!view.button(upgrade));
    await view.press(check);
    assert.ok(view.text().includes("2.4.0-dv-8")); assert.ok(view.text().includes("2.4.0-dv-7"), "intermediate version");
    assert.ok(!view.text().includes(latest));
    await view.press(upgrade);
    assert.deepEqual(view.upgrades, ["2.4.0-dv-8"], "installs exactly the version on screen");
}
{
    const view = await open(() => ok([release(current)]));
    await view.press(check);
    assert.ok(view.text().includes("ui.version.check_done")); assert.ok(view.text().includes(latest)); assert.ok(!view.button(upgrade));
}
// A failure never looks like "up to date", keeps the announced update and can be retried.
{
    let online = false;
    const respond = () => { if (!online) throw new Error("offline"); return ok([]); };
    const view = await open(respond);
    await view.press(check);
    assert.ok(view.text().includes("ui.version.check_fail: offline")); assert.ok(!view.text().includes(latest));
    online = true;
    await view.press(check);
    assert.ok(!view.text().includes("check_fail")); assert.ok(view.text().includes(latest));

    online = false;
    const known = await open(respond, announced);
    await known.press(check);
    assert.ok(known.text().includes("check_fail")); assert.ok(known.text().includes("2.4.0-dv-7"));
    await known.press(upgrade);
    assert.deepEqual(known.upgrades, [undefined], "the announced version keeps its own withdrawal check");
}
// Checking and upgrading exclude each other.
{
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const view = await open(() => gate, announced, () => gate);
    await view.press(check);
    assert.ok(view.button("ui.version.checking").props.disabled); assert.ok(view.button(upgrade).props.disabled);
    await act(async () => { release(ok([])); await gate; });
    assert.ok(!view.button(check).props.disabled); assert.ok(!view.button(upgrade), "GitHub no longer offers the announced version");
    const pending = await open(() => ok([]), announced, () => new Promise(() => {}));
    await pending.press(upgrade);
    assert.ok(pending.button(check).props.disabled);
}
console.log("Plugin update check: GitHub query and version window passed");

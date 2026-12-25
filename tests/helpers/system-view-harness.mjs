// Shared host for the system sync view tests: stubbed Obsidian (with a Modal whose buttons
// tests can press), an in-memory vault, a fake server and a react-test-renderer wrapper.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import React from "react";
import Renderer, { act } from "react-test-renderer";

const require = createRequire(import.meta.url);
const root = new URL("../../", import.meta.url).pathname;

const obsidianStub = `
class El {
    constructor(tag, info = {}) { this.tag = tag; this.text = info.text ?? ""; this.cls = info.cls ?? ""; this.value = info.value ?? ""; this.children = []; this.attrs = {}; this.listeners = {}; this.disabled = false; }
    createEl(tag, info) { const el = new El(tag, info); this.children.push(el); return el; }
    createDiv(info) { return this.createEl("div", info); }
    setText(text) { this.text = text; }
    setAttribute(name, value) { this.attrs[name] = value; }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    focus() { globalThis.focused = this; }
    empty() { this.children = []; }
}
export class Modal {
    constructor() { this.titleEl = new El("div"); this.contentEl = new El("div"); }
    // Like Obsidian 1.15: after onOpen, focus moves to the first control in the dialog.
    open() {
        globalThis.dialogs.push(this); this.onOpen();
        const first = el => el.tag === "button" || el.tag === "input" ? el : el.children.reduce((found, child) => found ?? first(child), undefined);
        first(this.contentEl)?.focus();
    }
    close() { const at = globalThis.dialogs.indexOf(this); if (at < 0) return; globalThis.dialogs.splice(at, 1); this.onClose(); }
}
export class App {} export class ItemView {} export class WorkspaceLeaf {}
export const Platform = { get isMobile() { return !!globalThis.mobile; } };
export class Notice {
    constructor(message, duration) { this.message = message; this.duration = duration; this.containerEl = { isConnected: true }; globalThis.notices.push(message); globalThis.noticeObjects.push(this); }
    setMessage(message) { this.message = message; }
    hide() { this.containerEl.isConnected = false; }
}
globalThis.createFragment = () => new El("fragment");
export function setIcon() {}
`;

export async function loadView({ realOperations = false } = {}) {
    const stubbed = [/^obsidian$/, /\/i18n\/lang$/, /\/utils\/helpers$/, /\/sync\/sync_log_manager$/, ...(realOperations ? [] : [/\/system_sync\/operations$/])];
    const bundle = await build({
        stdin: { contents: 'export { SystemCoordinator } from "./src/lib/system_sync/coordinator"; export { SystemSyncPanel } from "./src/views/system-sync-view"; export { SystemSyncClient } from "./src/lib/system_sync/client"; export { hashFile, unitHash } from "./src/lib/system_sync/hasher";', resolveDir: root },
        bundle: true, write: false, platform: "node", format: "cjs", external: ["react", "react-dom/client"],
        plugins: [{ name: "host", setup(b) {
            b.onResolve({ filter: /.*/ }, args => stubbed.some(pattern => pattern.test(args.path)) ? { path: args.path, namespace: "host" } : undefined);
            b.onLoad({ filter: /.*/, namespace: "host" }, ({ path }) => ({ loader: "js", contents:
                path === "obsidian" ? obsidianStub :
                path.endsWith("/lang") ? "export const $ = (key, params) => params ? key + JSON.stringify(params) : key;" :
                path.endsWith("/helpers") ? "export const getConfigSyncCustomDirs = () => globalThis.otherDirs; export const parseRules = () => [];" :
                path.endsWith("/sync_log_manager") ? "export const SyncLogManager = { getInstance: () => ({ addLog() {} }) };" :
                "export class SystemOperations { constructor(client, adapter, host) { globalThis.operationHost = host; } async execute(...args) { globalThis.executed.push(args); await globalThis.executeGate; } }" }));
        } }],
    });
    const module = { exports: {} };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
    return module.exports;
}

globalThis.window = globalThis;
const observers = new Set();
globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { observers.add(this); }
    disconnect() { observers.delete(this); }
};
export function resetGlobals() {
    Object.assign(globalThis, { notices: [], noticeObjects: [], dialogs: [], executed: [], executeGate: undefined, operationHost: undefined, mobile: false, otherDirs: [], focused: undefined });
}
resetGlobals();

export const encode = value => new TextEncoder().encode(value);
export const decode = bytes => new TextDecoder().decode(bytes);
let rendered;
const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
const busy = () => !!rendered?.root.findAll(node => node.type === "section" && node.props["aria-busy"] === true).length;
/** Waits until the page is idle, a dialog is waiting for an answer, or a test is deliberately holding a request. */
export async function settle() {
    const deadline = Date.now() + 1000;
    do await tick(); while (busy() && !globalThis.dialogs.length && Date.now() < deadline);
    await tick();
}

/** files: { path: content | [content, mtime] } */
export function memoryVault(files = {}) {
    const disk = new Map(), times = new Map(), writes = [];
    for (const [path, value] of Object.entries(files)) {
        const [content, mtime] = Array.isArray(value) ? value : [value, Date.parse("2026-12-05T06:41:00")];
        disk.set(path, encode(content)); times.set(path, mtime);
    }
    const under = path => [...disk.keys()].filter(key => key.startsWith(`${path}/`));
    const adapter = {
        async stat(path) { return disk.has(path) ? { type: "file", size: disk.get(path).length, mtime: times.get(path) ?? 1 } : under(path).length ? { type: "folder", size: 0, mtime: 1 } : null; },
        async exists(path) { return disk.has(path) || under(path).length > 0; },
        async list(path) {
            const paths = under(path);
            return { files: paths.filter(key => !key.slice(path.length + 1).includes("/")), folders: [...new Set(paths.filter(key => key.slice(path.length + 1).includes("/")).map(key => `${path}/${key.slice(path.length + 1).split("/")[0]}`))] };
        },
        async readBinary(path) { return disk.get(path).slice().buffer; },
        async mkdir() {}, async rmdir() {},
        async writeBinary(path, bytes) { writes.push(path); disk.set(path, new Uint8Array(bytes)); times.set(path, Date.now()); },
        async remove(path) { writes.push(`delete:${path}`); disk.delete(path); },
    };
    return { adapter, disk, writes };
}

/** A fake server holding profiles, units, versions and blobs, answering the Sys* actions. */
export function fakeServer(lib, { profiles = [{ id: 1, name: "P1" }] } = {}) {
    const server = { profiles: [...profiles], units: [], versions: new Map(), history: new Map(), blobs: new Map(), calls: [], overrides: {}, historyHash: false };
    let next = 100;
    server.version = async (unitId, contents, extra = {}) => {
        const id = extra.id ?? next++, files = [];
        for (const [rel_path, content] of Object.entries(contents)) {
            const bytes = encode(content), hashes = await lib.hashFile(rel_path, bytes);
            server.blobs.set(hashes.blob_hash, bytes);
            files.push({ rel_path, ...hashes, size: bytes.length, mtime: 1 });
        }
        const version = { id, unit_id: unitId, event: "upload", unit_hash: files.length ? await lib.unitHash(files) : "", created_at: "2026-12-05T07:06:00", client_name: "A", file_count: files.length, size: files.reduce((n, f) => n + f.size, 0), ...extra };
        server.versions.set(id, { version, files });
        return version;
    };
    /** event "upload" has a current version, "delete" and "backup" do not count as existing remotely. */
    server.unit = async (unit_key, contents, { event = "upload", updated_at = "2026-12-05T07:06:00", size } = {}) => {
        const unitId = next++;
        const version = await server.version(unitId, contents, { event, created_at: updated_at });
        const unit = { id: unitId, category: unit_key.startsWith("root/") ? "system" : unit_key.split("/")[0], unit_key, event, current_version_id: event === "backup" ? null : version.id, unit_hash: version.unit_hash, size: size ?? version.size, updated_at };
        server.units.push(unit);
        server.history.set(unit_key, [version]);
        return unit;
    };
    server.request = async (action, data = {}) => {
        server.calls.push([action, data]);
        if (server.overrides[action]) return server.overrides[action](data);
        if (action === "SysProfileList") return { profiles: server.profiles.map(profile => ({ ...profile })) };
        if (action === "SysProfileCreate" || action === "SysProfileRename") {
            if (server.profiles.some(profile => profile.name === data.name && profile.id !== data.profile_id)) throw new Error("system_profile_name_exists");
            if (action === "SysProfileRename") { server.profiles.find(profile => profile.id === data.profile_id).name = data.name; return {}; }
            const profile = { id: next++, name: data.name }; server.profiles.push(profile); return { profile };
        }
        if (action === "SysProfileDelete") { server.profiles = server.profiles.filter(profile => profile.id !== data.profile_id); return {}; }
        if (action === "SysUnitList") return { units: server.units.map(unit => ({ ...unit })) };
        if (action === "SysUnitManifest") { const found = server.versions.get(data.version_id); if (!found) throw new Error("record not found"); return structuredClone(found); }
        if (action === "SysHistoryList") {
            const list = [...(server.history.get(data.unit_key) ?? [])].sort((a, b) => b.id - a.id).filter(version => !data.before_id || version.id < data.before_id);
            return { versions: structuredClone(list.slice(0, data.limit)) };
        }
        if (action === "SysHistoryHash") return { exists: server.historyHash };
        if (action === "SysUnitPrepare") return { session_id: "session", missing: data.files.map(file => file.blob_hash) };
        if (action === "SysUnitCommit") return {};
        throw new Error(action);
    };
    server.actions = name => server.calls.filter(([action]) => action === name).map(([, data]) => data);
    return server;
}

export async function mount(lib, { server, vault = memoryVault(), stored = 1, storage = new Map(), auto = false, readOnly = false, supported = true, auth = true, width, unitMaxSize } = {}) {
    const client = new lib.SystemSyncClient({ send() {}, binary() {} }, () => "acceptance");
    if (supported) client.negotiate({ systemFileSync: true, ...(auto ? {systemFileAutoSync:1,systemFileAccountId:"1"} : {}) });
    if (unitMaxSize) client.unitMaxSize = unitMaxSize;
    client.request = (action, data) => client.supported ? server.request(action, data) : Promise.reject(new Error("Disconnected"));
    client.uploadBlob = async (session, hash, bytes) => { server.blobs.set(hash, bytes); };
    client.downloadBlob = async (version, hash) => server.blobs.get(hash);
    const written = [], saved = [], statusListeners = new Set();
    const key = "fns-system-profile:test:acceptance";
    if (stored !== null) storage.set(key, stored);
    const websocket = { systemSync: client, isAuth: auth, addStatusListener: listener => statusListeners.add(listener), removeStatusListener: listener => statusListeners.delete(listener) };
    const plugin = {
        websocket, settings: { api: "test", vault: "acceptance", readonlySyncEnabled: readOnly }, localStorageManager: { getMetadata: () => "A" },
        async saveSettings() { saved.push(1); },
        app: {
            loadLocalStorage: name => storage.get(name) ?? null, saveLocalStorage: (name, value) => { written.push([name, value]); storage.set(name, value); },
            vault: { configDir: ".obsidian", adapter: vault.adapter },
            plugins: { enabledPlugins: new Set(), async disablePlugin() {}, async enablePlugin() {}, async loadManifests() {} },
            customCss: { theme: "Foo", calls: 0, setTheme() { this.calls++; }, async readSnippets() {} },
        },
    };
    if(auto){plugin.systemCoordinator=new lib.SystemCoordinator(plugin);await plugin.systemCoordinator.refresh();}
    let tree;
    const host = (predicate) => tree.root.findAll(node => typeof node.type === "string" && predicate(node));
    const textOf = node => typeof node === "string" ? node : node.children.map(textOf).join(" ");
    const createNodeMock = element => {
        const focusKey = element.props["data-focus"];
        return {
            key: focusKey,
            focus() { globalThis.focused = focusKey ?? element.props.className; },
            get disabled() { return focusKey && tree ? host(node => node.type === element.type && node.props["data-focus"] === focusKey)[0]?.props.disabled : false; },
            empty() {},
        };
    };
    const view = {
        client, server, vault, plugin, websocket, storage, written, saved, key, lib,
        get tree() { return tree; },
        find: host,
        query: focusKey => host(node => node.props["data-focus"] === focusKey)[0],
        get(focusKey) { const node = view.query(focusKey); assert.ok(node, `missing control ${focusKey}\n${view.text()}`); return node; },
        textOf: focusKey => textOf(view.get(focusKey)),
        text: () => textOf(tree.root),
        keys: prefix => host(node => node.props["data-focus"]?.startsWith(prefix)).map(node => node.props["data-focus"].slice(prefix.length)),
        byClass: name => host(node => node.props.className?.split(" ").includes(name)),
        byRole: role => host(node => node.props.role === role),
        async click(focusKey) {
            const node = view.get(focusKey);
            assert.ok(!node.props.disabled, `${focusKey} is disabled`);
            await act(async () => { node.props.onClick({}); });
            await settle();
        },
        async type(focusKey, value) { await act(async () => { view.get(focusKey).props.onChange({ target: { value } }); }); },
        async keyDown(node, keyName) { await act(async () => { node.props.onKeyDown({ key: keyName, preventDefault() {}, stopPropagation() {} }); }); await settle(); },
        async resize(next) { await act(async () => { for (const observer of observers) observer.callback([{ contentRect: { width: next } }]); }); await settle(); },
        async setAuth(value) { websocket.isAuth = value; await act(async () => { for (const listener of statusListeners) listener(value); }); await settle(); },
        async negotiate(value = true) { await act(async () => client.negotiate({ systemFileSync: value })); await settle(); },
        async disconnect() { websocket.isAuth = false; await act(async () => { client.disconnect(); for (const listener of statusListeners) listener(false); }); await settle(); },
        async unmount() { await act(async () => tree.unmount()); },
        dialog,
    };
    await act(async () => { tree = Renderer.create(React.createElement(lib.SystemSyncPanel, { plugin }), { createNodeMock }); });
    rendered = tree;
    await settle();
    if (width) await view.resize(width);
    return view;
}

const walk = el => [el, ...el.children.flatMap(walk)];
/** The dialog on top, with helpers to read it and press its buttons. */
export function dialog() {
    const modal = globalThis.dialogs.at(-1);
    if (!modal) return null;
    const elements = walk(modal.contentEl);
    const buttons = elements.filter(el => el.tag === "button");
    return {
        modal,
        title: modal.titleEl.text,
        text: [modal.titleEl.text, ...elements.map(el => el.text)].filter(Boolean).join("\n"),
        choices: buttons.map(button => button.text),
        buttons,
        input: elements.find(el => el.tag === "input"),
        error: elements.find(el => el.attrs.role === "alert")?.text ?? "",
        async choose(label) {
            const button = buttons.find(el => el.text.startsWith(label) && (el.text === label || el.text[label.length] === "{"));
            assert.ok(button, `missing choice ${label} in ${buttons.map(el => el.text)}`);
            await act(async () => { button.listeners.click(); });
            await settle();
        },
        async dismiss() { await act(async () => { modal.close(); }); await settle(); },
    };
}

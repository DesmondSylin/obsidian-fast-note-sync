import { requestUrl, requireApiVersion } from "obsidian";
import { unzipSync } from "fflate";
import { compareCustom, customTag, releaseRepo } from "./plugin_version";
import { getPluginDir, showSyncNotice } from "./utils/helpers";
import type { AppWithInternal } from "./utils/types";
import type FastSync from "../main";
import { ConfirmModal } from "../views/confirm-modal";
import { $ } from "../i18n/lang";

const files = ["main.js", "styles.css", "manifest.json"];
/** Fields read from the GitHub release response; each one is checked before use. */
interface Release { tag_name?: string; draft?: boolean; prerelease?: boolean; body?: string | null; assets?: { name: string; state: string }[] }
export interface PluginUpdate { version: string; changelogContent: string }
const releasesUrl = `https://api.github.com/repos/${releaseRepo}/releases`;
const zipName = (tag: string) => `fast-note-sync-v${tag}.zip`;
/** Only public, final releases carrying the archive this updater installs. */
const installable = (release: Release | null, tag: string) => release?.tag_name === tag && release.draft === false &&
    release.prerelease === false && Array.isArray(release.assets) && release.assets.some(a => a.name === zipName(tag) && a.state === "uploaded");
const busy = new WeakSet<object>();

/** Asks GitHub directly for installable releases newer than `current`, newest first. */
export async function findPluginUpdates(current: string): Promise<PluginUpdate[]> {
    const found = new Map<string, PluginUpdate>();
    for (let page = 1, more = true; more; page++) {
        const response = await requestUrl({ url: `${releasesUrl}?per_page=100&page=${page}`, headers: { "Cache-Control": "no-cache" }, throw: false });
        if (response.status === 429 || (response.status === 403 && response.headers?.["x-ratelimit-remaining"] === "0")) {
            throw Error($("ui.version.check_limited"));
        }
        const list = response.status === 200 ? response.json as (Release | null)[] : null;
        if (!Array.isArray(list)) throw Error("HTTP " + response.status);
        for (const release of list) {
            const tag = customTag(release?.tag_name);
            if (installable(release, tag) && compareCustom(tag, current) === 1) {
                found.set(tag, { version: tag, changelogContent: typeof release?.body === "string" ? release.body : "" });
            }
        }
        more = list.length === 100;
    }
    return [...found.values()].sort((a, b) => compareCustom(b.version, a.version) ?? 0);
}

export async function installPlugin(plugin: FastSync, input: string, progress: (message: string) => void,
    signal?: AbortSignal, stillCurrent = () => true): Promise<boolean> {
    const tag = customTag(input);
    if (!tag || input !== tag || compareCustom(tag, plugin.manifest.version) !== 1) {
        throw Error($("setting.debug.version_install_invalid"));
    }
    if (busy.has(plugin.app)) throw Error($("setting.debug.version_installing"));
    busy.add(plugin.app);
    try {
        const confirmed = await new Promise<boolean>(resolve => {
            new ConfirmModal(plugin.app, $("ui.title.notice"), $("setting.debug.version_install_confirm", { version: tag }),
                () => resolve(true), undefined, undefined, true, () => resolve(false)).open();
        });
        if (!confirmed) return false;
        const check = () => {
            if (signal?.aborted || !stillCurrent()) throw Error("Update cancelled or withdrawn.");
        };
        check();
        progress($("setting.debug.version_installing"));
        const zip = zipName(tag);
        const response = await requestUrl({ url: `${releasesUrl}/tags/${tag}`, throw: false });
        const release = response.status === 200 ? response.json as Release | null : null;
        if (!installable(release, tag)) {
            throw Error("Custom release unavailable: " + tag);
        }
        check();
        const archive = await requestUrl({ url: `https://github.com/${releaseRepo}/releases/download/${tag}/${zip}`, throw: false });
        if (archive.status !== 200) throw Error("Download failed: " + archive.status);
        check();
        const contents = validateArchive(new Uint8Array(archive.arrayBuffer), tag);
        await replacePlugin(plugin, contents, tag, signal, check);
        showSyncNotice($("ui.version.upgrade_plugin_success") + " " + tag, 10000);
        return true;
    } finally {
        busy.delete(plugin.app);
    }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    return n;
});

function crc32(bytes: Uint8Array) {
    let value = -1;
    for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
    return (value ^ -1) >>> 0;
}

// Check both directory and local names before fflate flattens duplicate entries.
function validateArchive(bytes: Uint8Array, tag: string) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = (offset: number) => view.getUint16(offset, true);
    const u32 = (offset: number) => view.getUint32(offset, true);
    const end = bytes.length - 22;
    const invalid = Error("Invalid plugin ZIP");
    if (end < 0 || u32(end) !== 0x06054b50 || u32(end + 4) || u16(end + 8) !== 3 || u16(end + 10) !== 3 || u16(end + 20)) throw invalid;
    const start = u32(end + 16);
    if (start + u32(end + 12) !== end) throw invalid;
    const entries = new Map<string, { crc: number; size: number }>();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let pos = start;
    let offset = 0;
    for (let index = 0; index < files.length; index++) {
        if (u32(pos) !== 0x02014b50 || u32(pos + 42) !== offset || u32(offset) !== 0x04034b50) throw invalid;
        const length = u16(pos + 28);
        const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + length));
        const size = u32(pos + 24);
        const crc = u32(pos + 16);
        const compressed = u32(pos + 20);
        if (!files.includes(name) || entries.has(name) || !size || size > 64 * 1024 * 1024 ||
            u16(offset + 26) !== length || decoder.decode(bytes.subarray(offset + 30, offset + 30 + length)) !== name ||
            (u16(pos + 8) & 9) || u16(offset + 6) !== u16(pos + 8) || u16(offset + 8) !== u16(pos + 10) ||
            u32(offset + 14) !== crc || u32(offset + 18) !== compressed || u32(offset + 22) !== size) throw invalid;
        entries.set(name, { crc, size });
        offset += 30 + length + u16(offset + 28) + compressed;
        pos += 46 + length + u16(pos + 30) + u16(pos + 32);
    }
    if (pos !== end || offset !== start) throw invalid;
    const contents = unzipSync(bytes);
    for (const [name, entry] of entries) {
        if (contents[name]?.length !== entry.size || crc32(contents[name]) !== entry.crc || !decoder.decode(contents[name]).trim()) throw invalid;
    }
    const manifest = JSON.parse(decoder.decode(contents["manifest.json"])) as { id?: unknown; version?: unknown; minAppVersion?: unknown };
    if (manifest.id !== "fast-note-sync" || manifest.version !== tag || typeof manifest.minAppVersion !== "string" ||
        !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.minAppVersion) || !requireApiVersion(manifest.minAppVersion)) {
        throw Error("Invalid or incompatible plugin manifest");
    }
    return contents;
}

async function replacePlugin(plugin: FastSync, contents: Record<string, Uint8Array>, tag: string,
    signal: AbortSignal | undefined, check: () => void) {
    const { id, version } = plugin.manifest;
    const plugins = (plugin.app as AppWithInternal).plugins;
    const adapter = plugin.app.vault.adapter;
    if (!plugins || id !== "fast-note-sync" || plugins.plugins[id] !== plugin) throw Error("Inactive plugin");
    const dir = getPluginDir(plugin);
    const root = dir + "/update-backup";
    const backup = root + "/" + version;
    const recovery = Error(backup + "\n" + $("setting.debug.version_recovery"));
    const enabled = plugins.enabledPlugins.has(id);
    if (await adapter.exists(backup)) throw recovery;
    const originals = new Map<string, ArrayBuffer>();
    const verify = async (path: string, data: ArrayBuffer) => {
        const actual = new Uint8Array(await adapter.readBinary(path));
        if (actual.length !== data.byteLength || !new Uint8Array(data).every((b, i) => actual[i] === b)) {
            throw Error("Verification failed: " + path);
        }
    };
    for (const file of files) originals.set(file, await adapter.readBinary(dir + "/" + file));
    check();
    if (!await adapter.exists(root)) await adapter.mkdir(root);
    await adapter.mkdir(backup);
    const remove = async () => {
        try { await adapter.rmdir(backup, true); } catch { throw recovery; }
    };
    try {
        await adapter.write(backup + "/state.json", JSON.stringify({ enabled }));
        for (const [file, data] of originals) await adapter.writeBinary(backup + "/" + file, data);
        for (const [file, data] of originals) await verify(backup + "/" + file, data);
        check();
    } catch (error) {
        await remove();
        throw error;
    }
    const reload = async (expected: string) => {
        await plugins.loadManifests();
        await plugins.enablePlugin(id);
        const active = plugins.plugins[id] as FastSync | undefined;
        if (active?.manifest.version !== expected || active.manifest.id !== id || !plugins.enabledPlugins.has(id)) {
            throw Error("Plugin reload failed: " + expected);
        }
        if (!enabled) await plugins.disablePlugin(id);
        if (plugins.enabledPlugins.has(id) !== enabled) throw Error("Plugin state mismatch");
    };
    let reloading = false;
    try {
        for (const file of files) {
            check();
            const path = dir + "/" + file;
            const data = contents[file].slice().buffer;
            await adapter.writeBinary(path, data);
            await verify(path, data);
        }
        check();
        // Disabling this instance disconnects its own socket. From here only
        // explicit cancellation and the newly loaded instance determine success.
        reloading = true;
        await plugins.disablePlugin(id);
        if (signal?.aborted) throw Error("Update cancelled");
        await reload(tag);
        if (signal?.aborted) throw Error("Update cancelled");
    } catch (error) {
        try {
            if (reloading && plugins.plugins[id]) await plugins.disablePlugin(id);
            for (const [file, data] of originals) {
                await adapter.writeBinary(dir + "/" + file, data);
                await verify(dir + "/" + file, data);
            }
            if (reloading) await reload(version);
            if (plugins.enabledPlugins.has(id) !== enabled) throw recovery;
        } catch { throw recovery; }
        await remove();
        throw error;
    }
    await remove();
}

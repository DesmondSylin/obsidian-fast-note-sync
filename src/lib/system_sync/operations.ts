import type { Reading } from "./auto-check";
import { samePair, type AutoUnit, type Pair } from "./auto-state";
import { locksFor } from "./locks";
import type { SystemSyncClient } from "./client";
import { changesStartupAppearance, type ApplyUnit } from "./hot-reload";
import { batchCandidates, type ComparisonRow, type RemoteUnit } from "./comparison";
import { hashFile, unitHash, SystemHashCache } from "./hasher";
import { SystemScanner, classify, validConfigDir, validOtherDir, validPath, type ScannedUnit, type SystemAdapter, type SystemCategory, type SystemFile } from "./scanner";

export interface SystemWriteAdapter extends SystemAdapter {
    mkdir(path: string): Promise<void>;
    writeBinary(path: string, bytes: ArrayBuffer): Promise<void>;
    remove(path: string): Promise<void>;
    rmdir(path: string, recursive: boolean): Promise<void>;
}
export interface SystemVersion { id: number; unit_id?: number; event: "upload" | "backup" | "delete"; unit_hash: string }
export interface OperationPlan { units: string[]; deleting: string[]; backup: string[]; oversized: string[]; unitMaxSize: number; readOnly: boolean; batch: boolean; restore?: { id: number; time?: string } }
export interface MissingDependency { unit_key: string; available: boolean }
export interface OperationHost {
    clientName?(): string; configDir(): string; otherDirs(): string[]; readOnly(): boolean; mobile(): boolean;
    enabledPlugins(): Set<string>; disablePlugin(id: string): Promise<void>;
    addOtherDir(path: string): Promise<void>;
    confirm(plan: OperationPlan): Promise<"backup" | "continue" | "cancel">;
    dependencies(missing: MissingDependency[]): Promise<"include" | "continue" | "cancel">;
    apply(units: ApplyUnit[]): Promise<void>;
    manualGuard?(profile: number): (() => void) | undefined;
    completed?(profile: number, row: ComparisonRow, action: "upload" | "download" | "delete" | "restore", version?: SystemVersion, expectedHash?: string): Promise<void>;
    log(action: string, unit: string, error?: unknown): void;
}
export interface AutoProtection {
    guard: () => void;
    read(): Promise<Reading>;
    save(): void;
}
function accept(unit: AutoUnit, pair: Pair): void {
    unit.base = unit.seen = pair;
    unit.phase = "idle";
    unit.hadLocal = !!pair.local;
    unit.confirm = unit.pending = unit.choice = undefined;
    unit.incomplete = false;
}
interface DownloadPlan { row: ComparisonRow; version: SystemVersion; files: SystemFile[]; bytes: Map<string, Uint8Array> }
export function unitRoot(key: string, configDir: string): string {
    if (key.startsWith("plugins/fast-note-sync#")) throw new Error("Excluded plugin");
    if (!validConfigDir(configDir)) throw new Error("Invalid config directory");
    if (key.startsWith("other/") && validOtherDir(key.slice(6), configDir)) return key.slice(6);
    if (/^plugins\/[^/#]+#(program|data)$/.test(key) && validPath(key.slice(0, key.indexOf("#")))) return `${configDir}/${key.split("#")[0]}`;
    if (/^themes\/[^/]+$/.test(key) && validPath(key)) return `${configDir}/${key}`;
    if (/^snippets\/[^/]+\.css$/.test(key) && validPath(key)) return `${configDir}/snippets`;
    if (/^root\/[^/]+\.json$/.test(key) && validPath(key)) return configDir;
    throw new Error("Invalid unit or config directory conflict");
}
export function destination(key: string, category: SystemCategory, relative: string, configDir: string): string {
    if (!validPath(relative)) throw new Error("Invalid manifest path");
    const root = unitRoot(key, configDir), path = `${root}/${relative}`;
    const classification = classify(path, configDir, category === "other" ? root : "");
    if (classification?.unit_key !== key || classification.category !== category) throw new Error("File is outside declared unit");
    return path;
}
export function preserveSelfPlugin(bytes: Uint8Array, enabled: boolean): Uint8Array {
    const text = new TextDecoder().decode(bytes);
    const encode = (value: string): Uint8Array => {
        const body = new TextEncoder().encode(value);
        if (bytes[0] !== 0xef || bytes[1] !== 0xbb || bytes[2] !== 0xbf) return body;
        const result = new Uint8Array(body.length + 3); result.set(bytes.subarray(0, 3)); result.set(body, 3); return result;
    };
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || !parsed.every(id => typeof id === "string")) throw new Error("Invalid community plugins");
    if (parsed.includes("fast-note-sync") === enabled) return bytes;
    // Preserve all surrounding bytes; modify only the array entry for this plugin.
    if (enabled) {
        const end = text.lastIndexOf("]");
        return encode(text.slice(0, end) + (parsed.length ? "," : "") + '"fast-note-sync"' + text.slice(end));
    }
    const tokens = [...text.matchAll(/"(?:[^"\\]|\\.)*"/g)];
    let result = text;
    for (let i = tokens.length - 1; i >= 0; i--) {
        const token = tokens[i];
        if (JSON.parse(token[0]) !== "fast-note-sync") continue;
        let start = token.index, end = start + token[0].length;
        const next = result.slice(end).match(/^\s*,/);
        if (next) end += next[0].length;
        else { const before = result.slice(0, start).match(/,\s*$/); if (before) start -= before[0].length; }
        result = result.slice(0, start) + result.slice(end);
    }
    return encode(result);
}
export function referencedUnits(key: string, bytes: Uint8Array): string[] {
    if (!["root/community-plugins.json", "root/appearance.json"].includes(key)) return [];
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (key === "root/community-plugins.json") {
        if (!Array.isArray(value) || !value.every(id => typeof id === "string")) throw new Error("Invalid community plugins");
        return value.filter(id => id !== "fast-note-sync").map(id => `plugins/${id}#program`);
    }
    if (!value || typeof value !== "object") throw new Error("Invalid appearance settings");
    const settings = value as { cssTheme?: unknown; enabledCssSnippets?: unknown };
    const keys: string[] = [];
    if (typeof settings.cssTheme === "string" && settings.cssTheme) keys.push(`themes/${settings.cssTheme}`);
    if (Array.isArray(settings.enabledCssSnippets)) for (const name of settings.enabledCssSnippets) if (typeof name === "string") keys.push(`snippets/${name}.css`);
    return keys;
}
export class SystemOperations {
    private busy = false;
    constructor(private readonly client: Pick<SystemSyncClient, "request" | "uploadBlob" | "downloadBlob" | "unitMaxSize">, private readonly adapter: SystemWriteAdapter, private readonly host: OperationHost) {}
    private guard(row: ComparisonRow): void {
        if (row.writeBlocked) throw new Error(row.writeBlocked);
        unitRoot(row.unit_key, this.host.configDir());
    }
    private async snapshot(unit: ScannedUnit): Promise<Map<string, Uint8Array>> {
        const bytes = new Map<string, Uint8Array>();
        for (const file of unit.files) {
            const content = new Uint8Array(await this.adapter.readBinary(destination(unit.unit_key, unit.category, file.rel_path, this.host.configDir())));
            const hashes = await hashFile(file.rel_path, content);
            if (content.length !== file.size || hashes.blob_hash !== file.blob_hash || hashes.norm_hash !== file.norm_hash) throw new Error("Local files changed; recalculate before retrying");
            bytes.set(file.blob_hash, content);
        }
        return bytes;
    }
    private async commit(profile: number, row: ComparisonRow, event: "upload" | "backup" | "delete", protection: { guard: () => void; verify?(): Promise<void>; expected?: number }): Promise<SystemVersion | undefined> {
        this.guard(row);
        if (this.host.readOnly()) throw new Error("Read-only mode");
        const unit = event === "delete" ? undefined : row.local;
        if (event !== "delete" && !unit) throw new Error("Missing local unit");
        if (unit && unit.size > this.client.unitMaxSize) throw new Error("Unit exceeds size limit");
        const bytes = unit ? await this.snapshot(unit) : new Map<string, Uint8Array>();
        const manifest = { profile_id: profile, config_dir: this.host.configDir(), category: row.category, unit_key: row.unit_key, event, client_name: this.host.clientName?.() ?? "", files: unit?.files ?? [], unit_hash: unit?.unit_hash ?? "" };
        await protection.verify?.();
        protection.guard();
        const prepared = await this.client.request("SysUnitPrepare", manifest);
        for (const hash of (prepared.missing ?? []) as string[]) {
            const content = bytes.get(hash); if (!content) throw new Error("Unexpected requested blob");
            protection.guard();
            await this.client.uploadBlob(String(prepared.session_id), hash, content, protection.guard);
        }
        await protection.verify?.();
        protection.guard();
        const response = protection.expected !== undefined
            ? await this.client.request("SysUnitAutoCommit", { ...manifest, expected_version_id: protection.expected })
            : await this.client.request("SysUnitCommit", manifest);
        return response?.version as SystemVersion | undefined;
    }
    private protect(reading: Reading, protection: AutoProtection) {
        const guard = (): void => {
            protection.guard();
            if (this.host.readOnly()) throw new Error("readonly");
        };
        const verify = async (): Promise<void> => {
            protection.guard();
            const fresh = await protection.read();
            protection.guard();
            if (fresh.uninstalled || !samePair(fresh.pair, reading.pair)) throw new Error("unstable");
        };
        return { guard, verify };
    }
    async autoUpload(profile: number, unit: AutoUnit, reading: Reading, protection: AutoProtection): Promise<void> {
        const { local, remote, pair } = reading;
        if (!local || reading.uninstalled || local.unit_key.endsWith("#program")) throw new Error("invalid unit");
        if (this.host.readOnly()) { unit.phase = "readonly"; return; }
        const row: ComparisonRow = { ...local, local, remote, state: "different", tooLarge: false };
        const result = await this.commit(profile, row, "upload", { ...this.protect(reading, protection), expected: pair.version });
        protection.guard();
        if (!result?.id || result.unit_hash !== local.unit_hash || result.event !== "upload") throw new Error("invalid ack");
        accept(unit, { ...pair, remote: pair.local, deleted: false, version: result.id });
        this.host.log("upload", local.unit_key);
    }
    private async fetch(row: ComparisonRow, versionId: number | undefined, guard: () => void, manual = false): Promise<DownloadPlan> {
        guard();
        this.guard(row);
        if (row.desktopOnly && this.host.mobile()) throw new Error("Desktop-only plugin");
        if (manual && row.category === "other" && !row.local) {
            const discovered = await new SystemScanner(this.adapter, new SystemHashCache()).scan(this.host.configDir(), [row.unit_key.slice(6)]);
            const local = discovered.find(unit => unit.unit_key === row.unit_key);
            if (local) row = { ...row, local };
        }
        const id = versionId ?? (row.remote?.event === "upload" ? row.remote.current_version_id : undefined);
        if (!id) return { row, version: { id: 0, event: "delete", unit_hash: "" }, files: [], bytes: new Map() };
        const response = await this.client.request("SysUnitManifest", { version_id: id });
        const version = response.version as SystemVersion;
        const files = (response.files ?? []) as SystemFile[];
        if (!version || version.id !== id || !row.remote?.id || version.unit_id !== row.remote.id || !["upload", "backup", "delete"].includes(version.event) || !Array.isArray(files)) throw new Error("Invalid version manifest");
        const paths = new Set<string>(); let size = 0;
        for (const file of files) {
            const path = destination(row.unit_key, row.category, file.rel_path, this.host.configDir());
            if (paths.has(path) || !Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.blob_hash) || !/^[a-f0-9]{64}$/.test(file.norm_hash)) throw new Error("Invalid manifest file");
            paths.add(path); size += file.size;
        }
        if (size > this.client.unitMaxSize || (version.event === "delete" ? files.length !== 0 : files.length === 0)) throw new Error("Invalid manifest size");
        const bytes = new Map<string, Uint8Array>();
        for (const file of files) {
            guard();
            const content = await this.client.downloadBlob(id, file.blob_hash, file.size);
            const hashes = await hashFile(file.rel_path, content);
            if (content.length !== file.size || hashes.blob_hash !== file.blob_hash || hashes.norm_hash !== file.norm_hash) throw new Error("Blob verification failed");
            bytes.set(file.rel_path, content);
        }
        if (files.length && await unitHash(files) !== version.unit_hash) throw new Error("Unit hash mismatch");
        if (this.host.mobile() && row.category === "plugins") {
            let manifest = bytes.get("manifest.json");
            if (!manifest) {
                const path = `${unitRoot(row.unit_key, this.host.configDir())}/manifest.json`;
                if (await this.adapter.stat(path)) manifest = new Uint8Array(await this.adapter.readBinary(path));
            }
            if (manifest && (JSON.parse(new TextDecoder().decode(manifest)) as { isDesktopOnly?: boolean }).isDesktopOnly) throw new Error("Desktop-only plugin");
        }
        return { row, version, files, bytes };
    }
    async autoDownload(profile: number, unit: AutoUnit, reading: Reading, protection: AutoProtection): Promise<void> {
        const { local, remote, pair } = reading;
        if (!remote || !pair.remote || reading.uninstalled || remote.unit_key.endsWith("#program")) throw new Error("remote");
        const { verify, guard } = this.protect(reading, protection);
        const row: ComparisonRow = { category: remote.category, unit_key: remote.unit_key, local, remote, state: "different", tooLarge: false };
        if (local) {
            const result = await this.client.request("SysHistoryHash", { profile_id: profile, unit_key: row.unit_key, hash: local.unit_hash });
            protection.guard();
            if (!result.exists) {
                if (unit.choice?.backup === undefined) { unit.phase = "backup"; return; }
                if (unit.choice.backup) await this.commit(profile, row, "backup", { guard, verify });
            }
        }
        protection.guard();
        const plan = await this.fetch(row, pair.version, protection.guard);
        if (plan.version.event !== "upload" || plan.version.unit_hash !== pair.remote) throw new Error("remote");
        const expected = await this.prepareWrite(plan);
        const expectedHash = await unitHash(expected);
        await verify();
        protection.guard();
        unit.incomplete = true;
        protection.save();
        const applied = await this.write(plan, protection.guard);
        const actual = await protection.read();
        protection.guard();
        if (actual.uninstalled || actual.pair.local !== expectedHash || actual.local?.files.length !== expected.length ||
            !expected.every(file => actual.local?.files.some(f => f.rel_path === file.rel_path && f.blob_hash === file.blob_hash))) throw new Error("incomplete");
        accept(unit, { ...pair, local: expectedHash, raw: actual.pair.raw });
        protection.save();
        this.host.log("download", row.unit_key);
        await this.host.apply([applied]);
    }
    private async prepareWrite(plan: DownloadPlan): Promise<SystemFile[]> {
        if (plan.row.unit_key !== "root/community-plugins.json") return plan.files;
        const expected: SystemFile[] = [];
        for (const file of plan.files) {
            const content = preserveSelfPlugin(plan.bytes.get(file.rel_path)!, this.host.enabledPlugins().has("fast-note-sync"));
            plan.bytes.set(file.rel_path, content);
            expected.push({ ...file, ...await hashFile(file.rel_path, content) });
        }
        return expected;
    }
    private async verifyDownloads(profile: number, plans: DownloadPlan[], pinned?: number): Promise<void> {
        const scanner = new SystemScanner(this.adapter, new SystemHashCache());
        const current = plans.filter(plan => !pinned || plan.version.id !== pinned);
        const list = current.length
            ? (await this.client.request("SysUnitList", { profile_id: profile, include_deleted: true })).units as RemoteUnit[] | undefined
            : [];
        const roots = this.host.otherDirs().concat((list ?? []).filter(r => r.category === "other").map(r => r.unit_key.slice(6)));
        for (const { row, version } of current) {
            const remote = list?.find(item => item.unit_key === row.unit_key);
            // A first backup creates a history-only unit without changing the download target.
            if (!remote?.current_version_id && !row.remote?.current_version_id) continue;
            if (remote?.id !== row.remote?.id || remote?.current_version_id !== row.remote?.current_version_id ||
                remote?.event !== row.remote?.event || (version.id && remote?.unit_hash !== version.unit_hash)) throw new Error("unstable");
        }
        for (const { row } of plans) {
            const fresh = await scanner.scanUnit(this.host.configDir(), roots, row.unit_key);
            const original = new Map(row.local?.files.map(file => [file.rel_path, file.blob_hash]));
            if ((fresh?.files.length ?? 0) !== original.size ||
                fresh?.files.some(file => original.get(file.rel_path) !== file.blob_hash)) throw new Error("unstable");
        }
    }
    private async write(plan: DownloadPlan, guard: () => void, manual = false): Promise<ApplyUnit> {
        const { row, files, bytes } = plan;
        const originals = new Map(row.local?.files.map(file => [file.rel_path, file.blob_hash]));
        const applied: ApplyUnit = {
            category: row.category, unit_key: row.unit_key,
            // The whole unit is rewritten, so compare contents instead of listing what was written.
            changed: files.filter(file => originals.get(file.rel_path) !== file.blob_hash).map(file => file.rel_path),
            removed: [...originals.keys()].filter(path => !files.some(file => file.rel_path === path)),
        };
        guard();
        this.guard(row);
        if (!files.length && row.category === "plugins") {
            const id = row.unit_key.slice(8).split("#")[0];
            if (this.host.enabledPlugins().has(id)) await this.host.disablePlugin(id);
        }
        const checkOriginal = async (path: string, relative: string): Promise<Uint8Array | undefined> => {
            const original = originals.get(relative);
            const stat = await this.adapter.stat(path);
            if (original === undefined) { if (stat) throw new Error("unstable"); return undefined; }
            if (stat?.type !== "file") throw new Error("unstable");
            const current = new Uint8Array(await this.adapter.readBinary(path));
            if ((await hashFile(relative, current)).blob_hash !== original) throw new Error("unstable");
            return current;
        };
        const keep = new Set(files.map(file => file.rel_path));
        for (const file of files) {
            const path = destination(row.unit_key, row.category, file.rel_path, this.host.configDir());
            const segments = path.split("/"); segments.pop();
            for (let n = 1; n <= segments.length; n++) {
                const directory = segments.slice(0, n).join("/");
                if (!await this.adapter.stat(directory)) { guard(); await this.adapter.mkdir(directory); }
            }
            const content = bytes.get(file.rel_path)!;
            const before = await checkOriginal(path, file.rel_path);
            if (row.unit_key === "root/appearance.json") applied.startupOnly = changesStartupAppearance(before, content);
            guard();
            await this.adapter.writeBinary(path, Uint8Array.from(content).buffer);
        }
        for (const file of row.local?.files ?? []) if (!keep.has(file.rel_path)) {
            const path = destination(row.unit_key, row.category, file.rel_path, this.host.configDir());
            await checkOriginal(path, file.rel_path);
            guard();
            await this.adapter.remove(path);
        }
        if (manual && ["plugins", "themes", "other"].includes(row.category)) {
            const clean = async (path: string): Promise<void> => {
                if ((await this.adapter.stat(path))?.type !== "folder") return;
                const listing = await this.adapter.list(path);
                for (const folder of listing.folders) {
                    if (!validPath(folder) || !folder.startsWith(`${path}/`)) throw new Error("Invalid adapter directory");
                    await clean(folder);
                }
                const remaining = await this.adapter.list(path);
                if (!remaining.files.length && !remaining.folders.length) { guard(); await this.adapter.rmdir(path, false); }
            };
            await clean(unitRoot(row.unit_key, this.host.configDir()));
        }
        if (row.category === "other" && files.length && !this.host.otherDirs().includes(row.unit_key.slice(6))) { guard(); await this.host.addOtherDir(row.unit_key.slice(6)); }
        return applied;
    }
    async execute(profile: number, rows: ComparisonRow[], direction: "upload" | "download", options: { batch?: boolean; versionId?: number; versionTime?: string; allRows?: ComparisonRow[] } = {}): Promise<void> {
        if (this.busy) throw new Error("An operation is already running");
        const guard = this.host.manualGuard?.(profile) ?? (() => {});
        guard();
        this.busy = true;
        const selected = options.batch ? batchCandidates(rows, direction) : rows;
        const action = options.versionId ? "restore" : direction;
        const keys = selected.map(r => r.unit_key);
        if (direction === "download" && keys.some(key => ["root/community-plugins.json", "root/appearance.json"].includes(key))) {
            for (const row of options.allRows ?? rows) if (!row.local && row.remote?.event === "upload" &&
                (row.unit_key.endsWith("#program") || row.category === "themes" || row.category === "snippets")) keys.push(row.unit_key);
        }
        const release = await locksFor(this.adapter).acquire(keys);
        try {
            guard();
            const protection = { guard };
            if (!selected.length) return;
            for (const row of selected) this.guard(row);
            const cancelled = (): void => { for (const row of selected) this.host.log(`${action}_cancelled`, row.unit_key); };
            if (direction === "upload") {
                if (this.host.readOnly()) throw new Error("Read-only mode");
                if ((options.batch || selected.some(row => !row.local)) && await this.host.confirm({ units: selected.map(r => r.unit_key), deleting: selected.filter(r => !r.local).map(r => r.unit_key), backup: [], oversized: [], unitMaxSize: this.client.unitMaxSize, readOnly: false, batch: !!options.batch }) === "cancel") { cancelled(); return; }
                for (const row of selected) { const version = await this.commit(profile, row, row.local ? "upload" : "delete", protection); guard(); await this.host.completed?.(profile, row, row.local ? "upload" : "delete", version); this.host.log(row.local ? action : "delete_remote", row.unit_key); }
                if (options.batch) this.host.log("batch_upload", selected.map(r => r.unit_key).join(", "));
                return;
            }
            const plans: DownloadPlan[] = [];
            for (const row of selected) plans.push(await this.fetch(row, options.versionId, guard, true));
            guard();
            const allRows = options.allRows ?? rows;
            const missing = new Map<string, MissingDependency>();
            for (const plan of plans) for (const content of plan.bytes.values()) for (const key of referencedUnits(plan.row.unit_key, content)) {
                if (!allRows.some(r => r.unit_key === key && r.local) && !plans.some(p => p.row.unit_key === key)) {
                    const remote = allRows.find(r => r.unit_key === key);
                    missing.set(key, { unit_key: key, available: !!remote && !remote.writeBlocked && !remote.desktopOnly && remote.remote?.event === "upload" });
                }
            }
            if (missing.size) {
                const choice = await this.host.dependencies([...missing.values()]);
                if (choice === "cancel") { cancelled(); return; }
                if (choice === "include") for (const item of missing.values()) if (item.available) plans.push(await this.fetch(allRows.find(r => r.unit_key === item.unit_key)!, undefined, guard, true));
            }
            plans.sort((a, b) => Number(a.row.category === "system") - Number(b.row.category === "system"));
            const backup: ComparisonRow[] = [];
            for (const plan of plans) if (plan.row.local) {
                const result = await this.client.request("SysHistoryHash", { profile_id: profile, unit_key: plan.row.unit_key, hash: plan.row.local.unit_hash });
                if (!result.exists) backup.push(plan.row);
            }
            const deleting = plans.filter(plan => !plan.files.length).map(plan => plan.row.unit_key);
            // Oversized units cannot be backed up, but overwriting them still needs a confirmation.
            const oversized = backup.filter(row => row.local!.size > this.client.unitMaxSize);
            const backable = backup.filter(row => !oversized.includes(row));
            guard();
            if (options.versionId || backup.length || deleting.length || options.batch) {
                const choice = await this.host.confirm({ units: plans.map(p => p.row.unit_key), deleting, backup: backable.map(r => r.unit_key), oversized: oversized.map(r => r.unit_key), unitMaxSize: this.client.unitMaxSize, readOnly: this.host.readOnly(), batch: !!options.batch,
                    restore: options.versionId ? { id: options.versionId, time: options.versionTime } : undefined });
                if (choice === "cancel") { cancelled(); return; }
                if (choice === "backup") {
                    if (this.host.readOnly()) throw new Error("Read-only mode");
                    for (const row of backable) await this.commit(profile, row, "backup", protection);
                }
            }
            guard();
            const hashes = new Map<DownloadPlan, string>();
            for (const plan of plans) {
                const expected = await this.prepareWrite(plan);
                hashes.set(plan, expected === plan.files ? plan.version.unit_hash : await unitHash(expected));
            }
            await this.verifyDownloads(profile, plans, options.versionId);
            const applied: ApplyUnit[] = [];
            for (const plan of plans) {
                applied.push(await this.write(plan, guard, true));
                guard();
                const restoring = plan.version.id === options.versionId;
                await this.host.completed?.(profile, plan.row, !plan.files.length ? "delete" : restoring ? "restore" : "download", plan.version, hashes.get(plan));
                this.host.log(restoring ? "restore" : plan.files.length ? action : "delete_local", plan.row.unit_key);
            }
            guard();
            await this.host.apply(applied);
            if (options.batch) this.host.log("batch_download", plans.map(p => p.row.unit_key).join(", "));
        } catch (error) { for (const row of selected) this.host.log(action, row.unit_key, error); throw error; }
        finally { release(); this.busy = false; }
    }
}

import { Notice } from "obsidian";
import type FastSync from "../../main";
import { BackgroundHost } from "../../views/system-host";
import { t } from "../../views/system-sync/components";
import { AutoStore, type AutoUnit, type Direction, type Pair } from "./auto-state";
import { AutoCheck, type Reading } from "./auto-check";
import { AutoQueue } from "./auto-queue";
import { locksFor } from "./locks";
import { SystemOperations, type OperationHost } from "./operations";
import { classify } from "./scanner";
import type { RemoteUnit } from "./comparison";

export class SystemCoordinator {
    private readonly client;
    private readonly background;
    private readonly check;
    private readonly ops;
    private readonly listeners = new Set<() => void>();
    private readonly notices = new Map<string, string>();
    private queue?: AutoQueue;
    private generation = 0;
    private timer?: number;
    private interval?: number;
    private stop?: () => void;
    private signature = "";
    private revision = 0;
    private scope = "";
    private watched = 0;
    profile = 0;
    completedRevision = 0;
    units = new Map<string, AutoUnit>();
    constructor(private readonly plugin: FastSync) {
        this.client = plugin.websocket.systemSync;
        this.background = new BackgroundHost(plugin, () => this.emit());
        this.check = new AutoCheck(plugin.app.vault.adapter);
        this.ops = new SystemOperations(this.client, plugin.app.vault.adapter, this.background.host);
    }
    get store(): AutoStore {
        const { api, vault } = this.plugin.settings;
        return new AutoStore(this.plugin.app, api, this.client.accountId, vault);
    }
    private get settingsKey(): string {
        const s = this.plugin.settings;
        return JSON.stringify([this.store.scope, this.plugin.app.vault.configDir, s.manualSyncEnabled, s.readonlySyncEnabled]);
    }
    readonly subscribe = (fn: () => void): (() => void) => {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
    };
    readonly snapshot = (): number => this.revision;
    /** Units written in the background that still need a reload to take effect. */
    get reloads(): string[] { return this.background.pending; }
    reloadPlugins(): Promise<void> { return this.background.reloadPlugins(); }
    reloadApp(): void { this.background.reloadApp(); }
    reconcileReloads(): void { this.background.reconcile(); }
    private emit(): void { this.revision++; for (const fn of this.listeners) fn(); }
    private save(): void {
        if (this.scope !== this.store.scope) return;
        this.store.save(this.profile, this.units);
        for (const key of this.notices.keys()) if (!this.units.has(key)) this.notices.delete(key);
        for (const [key, unit] of this.units) {
            if (unit.phase === "backup" || unit.phase === "conflict") {
                if (this.notices.get(key) !== unit.phase) new Notice(key + " · " + t("auto_" + unit.phase));
                this.notices.set(key, unit.phase);
            } else if (unit.phase === "idle" || unit.phase === "waiting") this.notices.delete(key);
        }
        this.emit();
    }
    start(): void {
        if (this.stop) return;
        const off = this.client.subscribe(() => { this.invalidate(); this.resume(); });
        const vault = this.plugin.app.vault;
        const rawVault = vault as unknown as { on?(event: "raw", handler: (path: string, old?: string) => void): import("obsidian").EventRef };
        const ref = rawVault.on?.("raw", this.raw);
        this.interval = window.setInterval(this.resume, 300000);
        this.stop = () => { off(); if (ref) vault.offref(ref); };
        this.resume();
    }
    private invalidate(): void {
        this.generation++;
        this.queue?.dispose();
        this.queue = undefined;
        this.watched = 0;
        this.emit();
    }
    dispose(): void {
        this.stop?.(); this.stop = undefined;
        window.clearInterval(this.interval);
        window.clearTimeout(this.timer);
        this.invalidate();
        this.background.dispose();
    }
    settingsChanged(): void {
        if (this.stop && this.settingsKey !== this.signature) { this.invalidate(); this.resume(); }
    }
    readonly resume = (): void => {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => { void this.refresh().catch(() => this.emit()); }, 100);
    };
    readonly raw = (path: string, old?: string): void => {
        const dir = this.plugin.app.vault.configDir;
        for (const candidate of [path, old]) {
            if (typeof candidate !== "string") continue;
            const kind = classify(candidate, dir);
            for (const key of this.units.keys()) {
                const root = key.startsWith("other/") ? key.slice(6) : dir + "/" + key.replace(/#data$/, "").replace(/^root\//, "");
                if (kind?.unit_key === key || candidate === root || root.startsWith(candidate + "/") ||
                    (key.startsWith("other/") && candidate.startsWith(root + "/"))) this.queue?.changed(key);
                else if (kind?.unit_key.endsWith("#program") && key === kind.unit_key.slice(0, -8) + "#data") void this.queue?.run(key);
            }
        }
    };
    private switching?: number;
    manualGuard(profile: number): () => void {
        const generation = this.generation, signature = this.settingsKey;
        return () => {
            if (this.switching !== undefined || generation !== this.generation || signature !== this.settingsKey ||
                this.store.selected !== profile || !this.plugin.websocket.isAuth) throw new Error("cancelled");
        };
    }
    async select(id: number): Promise<void> {
        const old = this.profile;
        this.invalidate();
        const generation = this.generation;
        this.switching = generation;
        const release = await locksFor(this.plugin.app.vault.adapter).acquireActive();
        try {
            if (generation !== this.generation) return;
            if (old && this.client.autoSupported) void this.client.watchProfile(old).catch(() => {});
            this.store.select(id);
            this.load(id);
            for (const unit of this.units.values()) {
                unit.confirm = "switch"; unit.phase = "switch"; unit.choice = undefined; unit.pending = undefined;
            }
            this.save();
        } finally {
            if (this.switching === generation) this.switching = undefined;
            release();
        }
        await this.refresh();
    }
    private load(profile: number): void {
        const store = this.store;
        if (this.scope !== store.scope || this.profile !== profile) this.notices.clear();
        this.scope = store.scope;
        this.profile = profile;
        this.units = store.load(profile);
        this.signature = this.settingsKey;
        this.emit();
    }
    async refresh(): Promise<void> {
        this.background.reconcile();
        if (this.switching !== undefined || !this.client.autoSupported || !this.plugin.websocket.isAuth) return;
        if (this.signature !== this.settingsKey) this.invalidate();
        const generation = this.generation, store = this.store;
        const response = await this.client.request("SysProfileList");
        if (generation !== this.generation || store.scope !== this.store.scope) return;
        const profile = store.validate((response.profiles ?? []) as { id: number }[]);
        if (!this.queue || this.profile !== profile) {
            this.queue?.dispose();
            this.load(profile);
            if (!profile) return;
            this.queue = this.createQueue(generation);
        }
        if (!profile || this.plugin.settings.manualSyncEnabled) return;
        const queue = this.queue;
        if (this.units.size && this.watched !== profile) {
            this.watched = profile;
            try { await this.client.watchProfile(profile, key => { if (generation === this.generation) void queue.run(key); }); }
            catch (error) { if (generation === this.generation) this.watched = 0; throw error; }
        }
        for (const key of this.units.keys()) await queue.run(key);
    }
    private createQueue(generation: number): AutoQueue {
        const profile = this.profile;
        const active = (): boolean => generation === this.generation && this.client.autoSupported && this.plugin.websocket.isAuth &&
            this.settingsKey === this.signature && this.profile === profile && !this.plugin.settings.manualSyncEnabled;
        return new AutoQueue(this.units, {
            active, read: key => this.read(key), save: () => this.save(),
            lock: (key, work) => locksFor(this.plugin.app.vault.adapter).run(key, work),
            transfer: async (key, unit, reading, direction, guard) => {
                const protection = { guard, read: () => this.read(key), save: () => this.save() };
                try {
                    if (direction === "upload") await this.ops.autoUpload(profile, unit, reading, protection);
                    else await this.ops.autoDownload(profile, unit, reading, protection);
                    if (unit.phase === "idle") this.completedRevision++;
                } catch (error) {
                    this.background.host.log(direction, key, new Error("System sync interrupted"));
                    throw error;
                }
            },
        });
    }
    async read(key: string): Promise<Reading> {
        const host = this.background.host;
        const result = await this.client.request("SysUnitList", { profile_id: this.profile, include_deleted: true });
        return this.check.read(key, host.configDir(), host.otherDirs(), host.mobile(), this.client.unitMaxSize, (result.units ?? []) as RemoteUnit[]);
    }
    off(key: string): void {
        if (this.queue) this.queue.off(key);
        else { this.units.delete(key); this.save(); }
        if (!this.units.size && this.watched) {
            void this.client.watchProfile(this.watched).catch(() => {});
            this.watched = 0;
        }
    }
    async enable(key: string, choose: (pair: Pair) => Promise<Direction | undefined>): Promise<void> {
        if (!this.queue) await this.refresh();
        const queue = this.queue;
        if (!queue || !this.client.autoSupported) return;
        const { pair, uninstalled } = await this.read(key);
        if (uninstalled || this.queue !== queue) return;
        const unit: AutoUnit = { phase: "first", seen: pair, hadLocal: !!pair.local };
        if (pair.local && pair.remote && pair.local !== pair.remote) {
            const direction = await choose(pair);
            if (!direction || this.queue !== queue) return;
            unit.confirm = "first";
            unit.choice = { pair, direction };
        }
        this.units.set(key, unit);
        this.save();
        await this.refresh();
    }
    async resolve(key: string, pair: Pair, direction: Direction, backup?: boolean): Promise<void> {
        const unit = this.units.get(key);
        if (!unit || unit.seen !== pair || (direction === "upload" && this.plugin.settings.readonlySyncEnabled)) return;
        unit.choice = { pair, direction, backup };
        this.save();
        await this.queue?.run(key);
    }
    readonly completed: NonNullable<OperationHost["completed"]> = async (profile, row, action, version, expectedHash) => {
        const key = row.unit_key;
        const unit = this.units.get(key);
        if (!unit || profile !== this.profile || this.scope !== this.store.scope) return;
        if (action === "delete") { this.off(key); return; }
        unit.incomplete = false;
        unit.choice = undefined;
        if (action === "restore") { this.queue?.changed(key); this.save(); return; }
        if (!version?.id) return;
        const local = action === "upload" ? row.local?.unit_hash : expectedHash;
        if (!local || this.units.get(key) !== unit) return;
        unit.base = { local, remote: version.unit_hash, raw: "", version: version.id, deleted: false };
        unit.hadLocal = true;
        unit.phase = "idle";
        unit.confirm = unit.pending = undefined;
        this.save();
        if (action === "download") void this.queue?.run(key);
    };
}

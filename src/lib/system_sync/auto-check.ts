import { type AutoUnit, type Pair, decide, samePair } from "./auto-state";
import { type RemoteUnit } from "./comparison";
import { SystemScanner, validPath, validConfigDir, type SystemAdapter, type ScannedUnit } from "./scanner";
import { SystemHashCache, unitHash } from "./hasher";

export interface Reading { pair: Pair; local?: ScannedUnit; remote?: RemoteUnit; uninstalled: boolean }
export class AutoCheck {
    private readonly scanner: SystemScanner;
    constructor(private readonly adapter: SystemAdapter) { this.scanner = new SystemScanner(adapter, new SystemHashCache()); }
    async read(key: string, dir: string, roots: string[], mobile: boolean, max: number, list: RemoteUnit[]): Promise<Reading> {
        if (!validPath(key) || !validConfigDir(dir)) throw new Error("path");
        let uninstalled = false;
        if (key.startsWith("plugins/")) {
            if (!/^plugins\/[^/#]+#data$/.test(key) || key === "plugins/fast-note-sync#data") throw new Error("path");
            const path = dir + "/" + key.slice(0, -5);
            const manifest = path + "/manifest.json";
            if ((await this.adapter.stat(manifest))?.type !== "file" || (await this.adapter.stat(path + "/main.js"))?.type !== "file") uninstalled = true;
            else {
                const data = JSON.parse(new TextDecoder().decode(await this.adapter.readBinary(manifest))) as { id: string; isDesktopOnly?: boolean };
                if (data.id !== key.slice(8, -5)) throw new Error("manifest");
                if (mobile && data.isDesktopOnly) throw new Error("desktop");
            }
        }
        const remote = list.find(item => item.unit_key === key);
        const version = remote?.current_version_id ?? 0;
        if (!Number.isSafeInteger(version) || version < 0 || (version && remote?.event !== "delete" && !(remote?.event === "upload" && remote.unit_hash))) throw new Error("remote");
        const all = roots.concat(list.filter(r => r.category === "other").map(r => r.unit_key.slice(6)));
        const local = uninstalled ? undefined : await this.scanner.scanUnit(dir, all, key);
        if (!uninstalled && ((local?.size ?? 0) > max || (remote?.size ?? 0) > max)) throw new Error("size");
        const raw = local ? await rawHash(local) : "";
        return { local, remote, uninstalled, pair: { local: local?.unit_hash ?? null, remote: version && remote?.event === "upload" ? remote.unit_hash : null,
            deleted: remote?.event === "delete", version, raw } };
    }
}

async function rawHash(unit: ScannedUnit): Promise<string> {
    return unitHash(unit.files.map(f => ({ rel_path: f.rel_path, norm_hash: f.blob_hash })));
}

export class Stability {
    private readonly deadlines = new WeakMap<AutoUnit, number>();
    constructor(private readonly now = () => performance.now(), private readonly wall = () => Date.now()) {}
    changed(unit: AutoUnit, raw = "*"): void {
        unit.pending = { raw, due: this.wall() + 60000 };
        this.deadlines.set(unit, this.now() + 60000);
    }
    remaining(unit: AutoUnit): number {
        return Math.max(0, (this.deadlines.get(unit) ?? 0) - this.now());
    }
    evaluate(unit: AutoUnit, { pair, uninstalled }: Reading): "off" | "upload" | "download" | "wait" | "stop" {
        if (unit.choice && !samePair(unit.choice.pair, pair)) unit.choice = undefined;
        const next = uninstalled ? "missing" : decide(unit, pair);
        if (next === "off") return "off";
        const recovered = unit.phase === "missing" && next !== "missing";
        unit.seen = pair;
        if (pair.local) unit.hadLocal = true;
        if (recovered) this.changed(unit, pair.raw);
        if (next === "missing" || next === "upload") {
            const raw = next === "missing" ? "missing" : pair.raw;
            if (!unit.pending || !this.deadlines.has(unit) || (unit.pending.raw !== "*" && unit.pending.raw !== raw)) this.changed(unit, raw);
            if (unit.pending) unit.pending.raw = raw;
            unit.phase = next === "missing" ? "missing" : "waiting";
            if (this.remaining(unit)) return "wait";
            return next === "missing" ? "off" : "upload";
        }
        unit.phase = next;
        if (next === "idle") {
            unit.base = pair;
            unit.confirm = undefined;
            unit.choice = undefined;
            unit.pending = undefined;
        } else if (next === "first" || next === "switch" || next === "conflict") unit.confirm = next;
        return next === "download" ? "download" : "stop";
    }
}

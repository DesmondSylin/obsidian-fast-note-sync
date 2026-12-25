export interface Pair {
    local: string | null;
    remote: string | null;
    version: number;
    deleted: boolean;
    raw: string;
}
export type Direction = "upload" | "download";
export type Phase = "first" | "switch" | "conflict" | "backup" | "incomplete" | "waiting" | "idle" | "blocked" | "readonly" | "failed" | "missing" | Direction;
export interface AutoUnit {
    base?: Pair;
    seen?: Pair;
    phase: Phase;
    reason?: string;
    pending?: { raw: string; due: number };
    choice?: { pair: Pair; direction: Direction; backup?: boolean };
    confirm?: "first" | "switch" | "conflict";
    incomplete?: boolean;
    hadLocal?: boolean;
}
interface StorageHost {
    loadLocalStorage(key: string): unknown;
    saveLocalStorage(key: string, value: unknown): void;
}
export class AutoStore {
    readonly scope: string;
    private readonly legacy: string;
    constructor(private readonly app: StorageHost, api: string, private readonly account: string, vault: string) {
        this.scope = "fns-system-auto:" + JSON.stringify([api, account, vault]);
        this.legacy = `fns-system-profile:${api}:${vault}`;
    }
    get selected(): number {
        const value = this.account ? this.app.loadLocalStorage(this.scope) : null;
        return Number(value ?? this.app.loadLocalStorage(this.legacy)) || 0;
    }
    validate(profiles: { id: number }[]): number {
        const id = this.selected;
        const selected = profiles.some(p => p.id === id) ? id : 0;
        if (this.account && this.app.loadLocalStorage(this.scope) !== selected) {
            this.app.saveLocalStorage(this.scope, selected);
            this.app.saveLocalStorage(this.legacy, null);
        } else if (!this.account && !selected && id) this.select(0);
        return selected;
    }
    select(id: number): void {
        if (this.account) this.app.saveLocalStorage(this.scope, id);
        else this.app.saveLocalStorage(this.legacy, id || null);
    }
    load(profile: number): Map<string, AutoUnit> {
        if (!this.account || !profile) return new Map();
        const entries = this.app.loadLocalStorage(this.scope + ":" + profile);
        return new Map(Array.isArray(entries) ? entries as [string, AutoUnit][] : []);
    }
    save(profile: number, units: Map<string, AutoUnit>): void {
        if (this.account && profile) this.app.saveLocalStorage(this.scope + ":" + profile, [...units]);
    }
}

export function samePair(a: Pair, b: Pair): boolean {
    return a.local === b.local && a.raw === b.raw && a.remote === b.remote && a.version === b.version && a.deleted === b.deleted;
}

export function decide(unit: AutoUnit, pair: Pair): Direction | "idle" | "switch" | "first" | "conflict" | "off" | "incomplete" | "missing" | "failed" {
    const { base, choice, confirm } = unit;
    if (unit.incomplete) return "incomplete";
    if (confirm !== "switch") {
        if (pair.deleted && pair.version !== (base ?? unit.seen)?.version && (base?.remote || unit.seen?.remote)) return "off";
        if (pair.local === null && (base?.local || unit.hadLocal)) return "missing";
        if (base?.remote && pair.remote === null) return "failed";
    }
    if (pair.local === pair.remote) return "idle";
    if (choice && samePair(choice.pair, pair)) return choice.direction;
    if (confirm) return confirm;
    if (!base) return pair.local === null ? "download" : pair.remote === null ? "upload" : "first";
    const local = pair.local !== base.local, remote = pair.remote !== base.remote;
    if (local && remote) return "conflict";
    if (local) return "upload";
    return remote ? "download" : "idle";
}

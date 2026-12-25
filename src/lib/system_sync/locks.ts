export class UnitLocks {
    private readonly tails = new Map<string, Promise<void>>();
    async acquire(keys: string[]): Promise<() => void> {
        const sorted = [...new Set(keys)].sort();
        const prior = sorted.map(key => this.tails.get(key) ?? Promise.resolve());
        let release!: () => void;
        const done = new Promise<void>(resolve => { release = resolve; });
        for (const key of sorted) this.tails.set(key, done);
        await Promise.all(prior);
        return () => {
            for (const key of sorted) if (this.tails.get(key) === done) this.tails.delete(key);
            release();
        };
    }
    acquireActive(): Promise<() => void> {
        return this.acquire([...this.tails.keys()]);
    }
    async run(key: string, work: () => Promise<void>): Promise<void> {
        const release = await this.acquire([key]);
        try { await work(); } finally { release(); }
    }
}
const shared = new WeakMap<object, UnitLocks>();
export function locksFor(adapter: object): UnitLocks {
    let locks = shared.get(adapter);
    if (!locks) { locks = new UnitLocks(); shared.set(adapter, locks); }
    return locks;
}

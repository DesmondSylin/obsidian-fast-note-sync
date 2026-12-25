import { SystemVersionChanged } from "./client";
import { Stability, type Reading } from "./auto-check";
import type { AutoUnit, Direction } from "./auto-state";

export interface QueueHost {
    active(): boolean;
    read(key: string): Promise<Reading>;
    transfer(key: string, unit: AutoUnit, reading: Reading, direction: Direction, guard: () => void): Promise<void>;
    save(): void;
    lock(key: string, work: () => Promise<void>): Promise<void>;
}
export class AutoQueue {
    private readonly running = new Map<string, Promise<void>>();
    private readonly again = new Set<string>();
    private readonly timers = new Map<string, number>();
    private readonly revisions = new Map<string, number>();
    private disposed = false;
    constructor(readonly units: Map<string, AutoUnit>, private readonly host: QueueHost, private readonly clock = new Stability()) {}
    dispose(): void {
        this.disposed = true;
        for (const timer of this.timers.values()) window.clearTimeout(timer);
        this.timers.clear();
    }
    off(key: string): void {
        if (this.disposed) return;
        window.clearTimeout(this.timers.get(key));
        this.timers.delete(key);
        this.units.delete(key);
        this.host.save();
    }
    changed(key: string): void {
        const unit = this.units.get(key);
        if (!unit || this.disposed) return;
        this.clock.changed(unit);
        this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
        this.host.save();
        void this.run(key);
    }
    run(key: string): Promise<void> {
        if (this.disposed || !this.host.active() || !this.units.has(key)) return Promise.resolve();
        const running = this.running.get(key);
        if (running) { this.again.add(key); return running; }
        const task = Promise.resolve().then(async () => {
            do {
                this.again.delete(key);
                const unit = this.units.get(key);
                if (!unit || this.disposed || !this.host.active()) return;
                await this.host.lock(key, () => this.step(key, unit));
            } while (this.again.has(key));
        }).finally(() => { this.running.delete(key); });
        this.running.set(key, task);
        return task;
    }
    private async step(key: string, unit: AutoUnit): Promise<void> {
        const revision = this.revisions.get(key);
        const active = (): boolean => !this.disposed && this.host.active() && this.units.get(key) === unit;
        const guard = (): void => { if (!active()) throw new Error("cancelled"); };
        try {
            guard();
            const reading = await this.host.read(key);
            guard();
            if (revision !== this.revisions.get(key)) return;
            unit.reason = undefined;
            const action = this.clock.evaluate(unit, reading);
            window.clearTimeout(this.timers.get(key));
            if (action === "off") { this.off(key); return; }
            if (action === "wait") this.timers.set(key, window.setTimeout(() => { void this.run(key); }, this.clock.remaining(unit)));
            if (action === "upload" || action === "download") {
                unit.phase = action;
                this.host.save();
                await this.host.transfer(key, unit, reading, action, () => {
                    guard();
                    if (action === "upload" && revision !== this.revisions.get(key)) throw new Error("unstable");
                });
            }
        } catch (error) {
            if (!active()) return;
            if (error instanceof SystemVersionChanged) {
                try {
                    const current = await this.host.read(key);
                    guard();
                    if (current.pair.version !== unit.seen?.version) { this.again.add(key); return; }
                } catch { /* Retry on the next signal. */ }
            }
            const reason = error instanceof Error ? error.message : "";
            unit.reason = ["path", "overlap", "desktop", "manifest", "size", "unstable"].includes(reason) ? reason : "failed";
            unit.phase = unit.incomplete ? "incomplete" : "blocked";
            if (reason === "unstable") this.clock.changed(unit);
        } finally { if (active()) this.host.save(); }
    }
}

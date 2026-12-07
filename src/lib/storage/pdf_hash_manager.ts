import type FastSync from "../../main";
interface HashCache { hash: string; mtime: number; size: number }
const PDF_PATH = "_localStorage/pdfjs.history";
export class PdfHashManager {
    private readonly hashes = new Map<string, HashCache>();
    private ready = false;
    constructor(private readonly plugin: FastSync) {}
    async initialize(): Promise<void> {
        const saved = this.plugin.app.loadLocalStorage("fns-pdfHashMap") as HashCache | null;
        if (saved && typeof saved.hash === "string") this.hashes.set(PDF_PATH, saved);
        this.ready = true;
    }
    isReady(): boolean { return this.ready; }
    getValidHash(path: string, mtime: number, size: number): string | null {
        const value = this.hashes.get(path); return value?.mtime === mtime && value.size === size ? value.hash : null;
    }
    getPathHash(path: string): string | null { return this.hashes.get(path)?.hash ?? null; }
    getAllPaths(): string[] { return [...this.hashes.keys()]; }
    setFileHash(path: string, hash: string, mtime = 0, size = 0): void { if (path === PDF_PATH) this.hashes.set(path, { hash, mtime, size }); }
    async setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => Promise<{ mtime?: number; size?: number } | null | undefined> | { mtime?: number; size?: number } | null | undefined): Promise<void> {
        for (const [path, hash] of entries) { if (path !== PDF_PATH) continue; const stat = await getStat?.(path); this.setFileHash(path, hash, stat?.mtime, stat?.size); }
    }
    bulkSetFromScanned(entries: Map<string, HashCache>): void { for (const [path, value] of entries) this.setFileHash(path, value.hash, value.mtime, value.size); }
    removeFileHash(path: string): void { this.hashes.delete(path); }
    removeFileHashes(paths: Iterable<string>): void { for (const path of paths) this.hashes.delete(path); }
    flush(): void { this.plugin.app.saveLocalStorage("fns-pdfHashMap", this.hashes.get(PDF_PATH) ?? null); }
    async rebuildHashMap(): Promise<void> { this.clearAll(); await this.initialize(); }
    clearAll(): void { this.hashes.clear(); this.flush(); }
    cleanupExcludedHashes(): void { /* Note exclusion rules do not apply to PDF state. */ }
    getStats(): { totalConfigs: number; storageKey: string } { return { totalConfigs: this.hashes.size, storageKey: "fns-pdfHashMap" }; }
}

import { sha256 } from "./hasher";
export interface SystemTransport { send(action: string, payload: Record<string, unknown>): void; binary(payload: Uint8Array, prefix: string): void }
interface Pending { resolve(data: Record<string, unknown>): void; reject(error: Error): void; timer: number }
interface Download { hash: string; size: number; chunks: Map<number, Uint8Array>; resolve(bytes: Uint8Array): void; reject(error: Error): void; timer: number }
const CHUNK_SIZE = 512 * 1024;
export class SystemVersionChanged extends Error {}
export class SystemSyncClient {
    supported = false;
    accountId = "";
    get autoSupported(): boolean { return this.supported && this.accountId !== ""; }
    unitMaxSize = 50 * 1024 * 1024;
    private watch?: { profile: number; notify: (key: string) => void };
    async watchProfile(profile: number, notify?: (key: string) => void): Promise<Record<string, unknown>> {
        if (!this.autoSupported) throw new Error("Unsupported");
        this.watch = notify ? { profile, notify } : undefined;
        return this.request("SysUnitList", { profile_id: profile, include_deleted: true, watch: !!notify });
    }
    private readonly pending = new Map<string, Pending>();
    private readonly downloads = new Map<string, Download>();
    private readonly listeners = new Set<() => void>();
    readonly subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };
    readonly getSupported = (): boolean => this.supported;
    constructor(private readonly transport: SystemTransport, private readonly vault: () => string) {}
    negotiate(value: Record<string, unknown>): void {
        this.watch = undefined;
        this.supported = value.systemFileSync === true;
        this.accountId = this.supported && value.systemFileAutoSync === 1 && typeof value.systemFileAccountId === "string" ? value.systemFileAccountId.trim() : "";
        this.unitMaxSize = typeof value.systemFileUnitMaxSize === "number" && value.systemFileUnitMaxSize > 0 ? value.systemFileUnitMaxSize : 50 * 1024 * 1024;
        for (const listener of this.listeners) listener();
    }
    disconnect(): void {
        this.watch = undefined;
        this.supported = false;
        this.accountId = "";
        for (const p of this.pending.values()) { window.clearTimeout(p.timer); p.reject(new Error("Disconnected")); }
        for (const d of this.downloads.values()) { window.clearTimeout(d.timer); d.reject(new Error("Disconnected")); }
        this.pending.clear(); this.downloads.clear();
        for (const listener of this.listeners) listener();
    }
    private wait(key: string, send: () => void): Promise<Record<string, unknown>> {
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => { this.pending.delete(key); reject(new Error("Request timed out")); }, 60000);
            this.pending.set(key, { resolve, reject, timer });
            try { send(); } catch (error) { window.clearTimeout(timer); this.pending.delete(key); reject(error instanceof Error ? error : new Error(String(error))); }
        });
    }
    request(action: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
        if (!this.supported) return Promise.reject(new Error("System file sync is not supported by this server"));
        const context = crypto.randomUUID();
        return this.wait(context, () => this.transport.send(action, { ...payload, vault: this.vault(), context }));
    }
    receive(action: string, context: string, status: boolean, data: Record<string, unknown>, message = "Request failed", details?: string, vault?: string): boolean {
        if (!action.startsWith("Sys")) return false;
        if (action === "SysUnitChanged") {
            const items = data.units as { profile_id: number; unit_key: string }[] | undefined;
            if (status && !context && this.autoSupported && vault === this.vault() && this.watch && Array.isArray(items) &&
                items.length === 1 && items[0]?.profile_id === this.watch.profile && typeof items[0].unit_key === "string") this.watch.notify(items[0].unit_key);
            return true;
        }
        const key = action === "SysBlobUploadAck" ? `${(typeof data.session_id === "string" ? data.session_id : context)}:${(typeof data.hash === "string" ? data.hash : "")}:${Number(data.chunk_index ?? 0)}` : context;
        const pending = this.pending.get(key);
        if (pending) { window.clearTimeout(pending.timer); this.pending.delete(key); if (status) pending.resolve(data); else if (action === "SysUnitAutoCommitAck" && details === "system_version_changed") pending.reject(new SystemVersionChanged(details)); else pending.reject(new Error(details || message)); }
        else if (!status && action === "SysBlobUploadAck") for (const [id, p] of this.pending) if (id.startsWith(`${context}:`)) { window.clearTimeout(p.timer); this.pending.delete(id); p.reject(new Error(message)); }
        return true;
    }
    async uploadBlob(session: string, hash: string, bytes: Uint8Array, guard?: () => void): Promise<void> {
        if (!this.supported || bytes.length > this.unitMaxSize) throw new Error("Unsupported or oversized blob");
        if (session.length !== 36 || !/^[0-9a-f]{64}$/.test(hash) || await sha256(bytes) !== hash) throw new Error("Blob hash or session mismatch");
        for (let index = 0; index < Math.max(1, Math.ceil(bytes.length / CHUNK_SIZE)); index++) {
            const chunk = bytes.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
            const frame = new Uint8Array(104 + chunk.length);
            frame.set(new TextEncoder().encode(session)); new DataView(frame.buffer).setUint32(36, index);
            frame.set(new TextEncoder().encode(hash), 40); frame.set(chunk, 104);
            guard?.();
            await this.wait(`${session}:${hash}:${index}`, () => this.transport.binary(frame, "01"));
        }
    }
    async downloadBlob(versionId: number, hash: string, size: number): Promise<Uint8Array> {
        if (!this.supported || !Number.isSafeInteger(size) || size < 0 || size > this.unitMaxSize) throw new Error("Unsupported or invalid blob size");
        const session = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => { this.downloads.delete(session); reject(new Error("Blob download timed out")); }, 60000);
            this.downloads.set(session, { hash, size, chunks: new Map(), resolve, reject, timer });
            void this.request("SysBlobDownload", { version_id: versionId, hash, session_id: session }).catch((error: unknown) => {
                window.clearTimeout(timer); this.downloads.delete(session); reject(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }
    async receiveBinary(frame: Uint8Array): Promise<void> {
        if (frame.length < 104) return;
        const session = new TextDecoder().decode(frame.subarray(0, 36));
        const download = this.downloads.get(session); if (!download) return;
        try {
            const hash = new TextDecoder().decode(frame.subarray(40, 104));
            const index = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(36);
            if (hash !== download.hash || index >= Math.max(1, Math.ceil(download.size / CHUNK_SIZE)) || frame.length - 104 !== Math.min(CHUNK_SIZE, download.size - index * CHUNK_SIZE)) throw new Error("Invalid blob chunk");
            download.chunks.set(index, frame.slice(104));
            if (download.chunks.size !== Math.max(1, Math.ceil(download.size / CHUNK_SIZE))) return;
            const bytes = new Uint8Array(download.size); for (const [part, data] of download.chunks) bytes.set(data, part * CHUNK_SIZE);
            this.downloads.delete(session); window.clearTimeout(download.timer);
            if (await sha256(bytes) !== hash) throw new Error("Blob hash mismatch");
            download.resolve(bytes);
        } catch (error) { this.downloads.delete(session); window.clearTimeout(download.timer); download.reject(error instanceof Error ? error : new Error(String(error))); }
    }
}

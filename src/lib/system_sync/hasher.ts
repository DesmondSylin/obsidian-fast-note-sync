export interface HashFile { rel_path: string; norm_hash: string }
export interface FileHashes { blob_hash: string; norm_hash: string }
const encoder = new TextEncoder();
const textExtensions = new Set(["json", "css", "js", "md", "txt"]);

export async function sha256(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function normalizeBytes(path: string, bytes: Uint8Array): Uint8Array {
    const filename = path.split("/").pop() ?? "";
    const extension = filename.includes(".") ? filename.split(".").pop() ?? "" : "";
    if (!textExtensions.has(extension)) return bytes;
    let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    const result: number[] = [];
    for (; start < bytes.length; start++) {
        const byte = bytes[start];
        if (byte === 13) {
            result.push(10);
            if (bytes[start + 1] === 10) start++;
        } else result.push(byte);
    }
    return new Uint8Array(result);
}

export async function hashFile(path: string, bytes: Uint8Array): Promise<FileHashes> {
    const [blob_hash, norm_hash] = await Promise.all([sha256(bytes), sha256(normalizeBytes(path, bytes))]);
    return { blob_hash, norm_hash };
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
    }
    return a.length - b.length;
}

export async function unitHash(files: HashFile[]): Promise<string> {
    const sorted = files.map(file => ({ ...file, encoded: encoder.encode(file.rel_path) }))
        .sort((a, b) => compareBytes(a.encoded, b.encoded));
    return sha256(encoder.encode(sorted.map(file => `${file.rel_path}\0${file.norm_hash}\n`).join("")));
}

export class SystemHashCache {
    private readonly entries = new Map<string, { size: number; mtime: number; hashes: FileHashes }>();
    private generation = 0;

    clear(): void { this.entries.clear(); this.generation++; }

    async get(path: string, size: number, mtime: number, read: () => Promise<ArrayBuffer>, force = false): Promise<FileHashes> {
        const cached = this.entries.get(path);
        if (!force && cached?.size === size && cached.mtime === mtime) return { ...cached.hashes };
        const generation = this.generation;
        const hashes = await hashFile(path, new Uint8Array(await read()));
        if (generation === this.generation) this.entries.set(path, { size, mtime, hashes });
        return { ...hashes };
    }
}

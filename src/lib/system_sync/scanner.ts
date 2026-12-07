import { SystemHashCache, unitHash } from "./hasher";

export type SystemCategory = "plugins" | "themes" | "snippets" | "system" | "core" | "other";
export interface Classification { category: SystemCategory; unit_key: string; root: string }
export interface SystemFile { rel_path: string; blob_hash: string; norm_hash: string; size: number; mtime: number }
export interface ScannedUnit { category: SystemCategory; unit_key: string; files: SystemFile[]; unit_hash: string; size: number; mtime: number }
export interface SystemAdapter {
    list(path: string): Promise<{ files: string[]; folders: string[] }>;
    stat(path: string): Promise<{ type: string; size: number; mtime: number } | null>;
    readBinary(path: string): Promise<ArrayBuffer>;
}
const systemFiles = new Set(["app.json", "appearance.json", "community-plugins.json", "hotkeys.json", "core-plugins.json", "types.json"]);
const programFiles = new Set(["main.js", "manifest.json", "styles.css"]);
export function validPath(path: string): boolean {
    return !/[\\\0:]/.test(path) && path.split("/").every(part => part.trim() !== "" && part !== "." && part !== "..");
}
export function validConfigDir(path: string): boolean { return validPath(path) && path.startsWith(".") && !path.includes("/"); }
export function validOtherDir(path: string, configDir: string): boolean {
    return validConfigDir(configDir) && validPath(path) && path !== configDir && !path.startsWith(`${configDir}/`) && path.split("/").some(part => part.startsWith("."));
}
export function classify(path: string, configDir: string, otherDir = ""): Classification | null {
    if (!validPath(path) || !validConfigDir(configDir)) return null;
    if (otherDir) return validOtherDir(otherDir, configDir) && path.startsWith(`${otherDir}/`)
        ? { category: "other", unit_key: `other/${otherDir}`, root: otherDir } : null;
    if (!path.startsWith(`${configDir}/`)) return null;
    const relative = path.slice(configDir.length + 1);
    const parts = relative.split("/");
    if (parts.length === 1) {
        if (!relative.endsWith(".json") || ["workspace.json", "workspace-mobile.json"].includes(relative)) return null;
        return { category: systemFiles.has(relative) ? "system" : "core", unit_key: `root/${relative}`, root: configDir };
    }
    if (parts.length >= 3 && parts[0] === "plugins" && parts[1] !== "fast-note-sync") {
        const kind = parts.length === 3 && programFiles.has(parts[2]) ? "program" : "data";
        return { category: "plugins", unit_key: `plugins/${parts[1]}#${kind}`, root: `${configDir}/plugins/${parts[1]}` };
    }
    if (parts.length >= 3 && parts[0] === "themes") return { category: "themes", unit_key: `themes/${parts[1]}`, root: `${configDir}/themes/${parts[1]}` };
    if (parts.length === 2 && parts[0] === "snippets" && parts[1].endsWith(".css")) return { category: "snippets", unit_key: relative, root: `${configDir}/snippets` };
    return null;
}

export function overlappingDirectories(a: string, b: string): boolean {
    return a !== b && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
}

export function overlappingRoots(roots: string[]): Set<string> {
    const conflicts = new Set<string>();
    for (const a of roots) for (const b of roots) {
        if (overlappingDirectories(a, b)) { conflicts.add(a); conflicts.add(b); }
    }
    return conflicts;
}

export class SystemScanner {
    constructor(private readonly adapter: SystemAdapter, private readonly cache: SystemHashCache) {}

    async scan(configDir: string, otherDirs: string[]): Promise<ScannedUnit[]> {
        if (!validConfigDir(configDir)) throw new Error("Invalid config directory");
        const conflicts = overlappingRoots(otherDirs);
        if (conflicts.size) throw new Error(`Overlapping other directories: ${[...conflicts].join(", ")}`);
        const units = new Map<string, ScannedUnit>();
        const visit = async (directory: string, otherDir: string): Promise<void> => {
            const listing = await this.adapter.list(directory);
            for (const path of listing.files) {
                if (!validPath(path) || !path.startsWith(`${directory}/`)) throw new Error("Invalid adapter path");
                const classification = classify(path, configDir, otherDir);
                if (!classification) continue;
                const stat = await this.adapter.stat(path);
                if (!stat || stat.type !== "file") continue;
                const hashes = await this.cache.get(path, stat.size, stat.mtime, () => this.adapter.readBinary(path));
                const unit = units.get(classification.unit_key) ?? { category: classification.category, unit_key: classification.unit_key, files: [], unit_hash: "", size: 0, mtime: 0 };
                unit.files.push({ rel_path: path.slice(classification.root.length + 1), ...hashes, size: stat.size, mtime: Math.trunc(stat.mtime) });
                unit.size += stat.size;
                unit.mtime = Math.max(unit.mtime, Math.trunc(stat.mtime));
                units.set(unit.unit_key, unit);
            }
            for (const folder of listing.folders) {
                if (!validPath(folder) || !folder.startsWith(`${directory}/`)) throw new Error("Invalid adapter directory");
                if (!otherDir && folder === `${configDir}/plugins/fast-note-sync`) continue;
                await visit(folder, otherDir);
            }
        };
        if ((await this.adapter.stat(configDir))?.type === "folder") await visit(configDir, "");
        for (const directory of new Set(otherDirs)) {
            if (!validOtherDir(directory, configDir)) continue;
            if ((await this.adapter.stat(directory))?.type === "folder") await visit(directory, directory);
        }
        for (const unit of units.values()) unit.unit_hash = await unitHash(unit.files);
        return [...units.values()];
    }
}

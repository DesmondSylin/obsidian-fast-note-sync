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

    async scanUnit(config: string, roots: string[], key: string): Promise<ScannedUnit | undefined> {
        if (!validConfigDir(config) || !validPath(key)) throw new Error("path");
        const other = key.startsWith("other/") ? key.slice(6) : "";
        if (other && (!validOtherDir(other, config) || overlappingRoots([...roots, other]).has(other))) throw new Error("overlap");
        const single = /^(root|snippets)\/[^/]+$/.test(key);
        const start = other || config + "/" + key.replace(/^root\//, "").replace(/#(data|program)$/, "");
        const probe = single ? start : start + (key.endsWith("#program") ? "/main.js" : "/probe");
        const kind = classify(probe, config, other);
        if (kind?.unit_key !== key) throw new Error("path");
        const collect = async (): Promise<[string, number, number][]> => {
            const paths: [string, number, number][] = [];
            const visit = async (path: string, file: boolean): Promise<void> => {
                if (file && classify(path, config, other)?.unit_key !== key) return;
                const stat = await this.adapter.stat(path);
                if (!stat && path === start) return;
                if (stat?.type !== (file ? "file" : "folder")) throw new Error("unstable");
                if (file) { paths.push([path, stat.size, stat.mtime]); return; }
                const list = await this.adapter.list(path);
                for (const child of [...list.files, ...list.folders]) {
                    if (!validPath(child) || !child.startsWith(path + "/")) throw new Error("path");
                    await visit(child, list.files.includes(child));
                }
            };
            await visit(start, single);
            return paths.sort(([a], [b]) => a.localeCompare(b));
        };
        const before = await collect();
        const files: SystemFile[] = [];
        for (const [path, size, mtime] of before) {
            const hashes = await this.cache.get(path, size, mtime, async () => {
                const data = await this.adapter.readBinary(path);
                if (data.byteLength !== size) throw new Error("unstable");
                return data;
            }, true);
            files.push({ rel_path: path.slice(kind.root.length + 1), size, mtime: Math.trunc(mtime), ...hashes });
        }
        if (JSON.stringify(before) !== JSON.stringify(await collect())) throw new Error("unstable");
        if (!files.length) return;
        return { category: kind.category, unit_key: key, files, unit_hash: await unitHash(files),
            size: files.reduce((sum, f) => sum + f.size, 0), mtime: files.reduce((last, f) => Math.max(last, f.mtime), 0) };
    }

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

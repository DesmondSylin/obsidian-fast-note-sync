import { overlappingRoots, validOtherDir, type ScannedUnit, type SystemCategory } from "./scanner";
export interface RemoteUnit {
    id?: number; category: SystemCategory; unit_key: string; current_version_id: number | null;
    event: "upload" | "delete" | "backup" | null; unit_hash: string; size: number; updated_at: string;
}
export interface ComparisonRow {
    category: SystemCategory; unit_key: string;
    state: "equal" | "different" | "local-only" | "remote-only" | "history-only";
    local?: ScannedUnit; remote?: RemoteUnit;
    writeBlocked?: "overlapping-directories" | "config-directory-conflict";
    tooLarge: boolean; desktopOnly?: boolean;
}
export function compareUnits(local: ScannedUnit[], remote: RemoteUnit[], configDir: string, maxSize: number, includeDeleted = false): ComparisonRow[] {
    const locals = new Map(local.map(unit => [unit.unit_key, unit]));
    const remotes = new Map(remote.map(unit => [unit.unit_key, unit]));
    const conflicts = overlappingRoots([...local, ...remote].filter(unit => unit.category === "other").map(unit => unit.unit_key.slice(6)));
    const rows: ComparisonRow[] = [];
    for (const key of new Set([...locals.keys(), ...remotes.keys()])) {
        const localUnit = locals.get(key), remoteUnit = remotes.get(key);
        const remoteExists = !!remoteUnit?.current_version_id && remoteUnit.event === "upload";
        if (!localUnit && !remoteExists && !includeDeleted) continue;
        const category = localUnit?.category ?? remoteUnit!.category;
        const row: ComparisonRow = {
            category, unit_key: key, local: localUnit, remote: remoteUnit,
            state: localUnit ? remoteExists ? localUnit.unit_hash === remoteUnit.unit_hash ? "equal" : "different" : "local-only" : remoteExists ? "remote-only" : "history-only",
            tooLarge: (localUnit?.size ?? 0) > maxSize,
        };
        if (category === "other") {
            if (conflicts.has(key.slice(6))) row.writeBlocked = "overlapping-directories";
            else if (!validOtherDir(key.slice(6), configDir)) row.writeBlocked = "config-directory-conflict";
        }
        rows.push(row);
    }
    return rows;
}
export function pluginParentState(children: ComparisonRow[]): ComparisonRow["state"] {
    const relevant = children.filter(row => row.state !== "history-only");
    const local = relevant.some(row => !!row.local);
    const remote = relevant.some(row => row.remote?.event === "upload" && !!row.remote.current_version_id);
    if (local && !remote) return "local-only";
    if (remote && !local) return "remote-only";
    if (!local && !remote) return "history-only";
    return relevant.every(row => row.state === "equal") ? "equal" : "different";
}
export function batchCandidates(rows: ComparisonRow[], direction: "upload" | "download"): ComparisonRow[] {
    return rows.filter(row => !row.writeBlocked && (direction !== "download" || !row.desktopOnly) && (direction !== "upload" || !row.tooLarge) &&
        (row.state === "different" || row.state === (direction === "upload" ? "local-only" : "remote-only")));
}

export function markDesktopOnly(rows: ComparisonRow[], pluginKeys: string[], mobile: boolean): void {
    const keys = new Set(pluginKeys.map(key => key.split("#")[0]));
    for (const row of rows) row.desktopOnly = mobile && row.category === "plugins" && keys.has(row.unit_key.split("#")[0]);
}

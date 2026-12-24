import { readFileSync } from "node:fs";

export function loadSystemFileVectors() {
    const path = new URL("../../../spec/system-file-sync-vectors.json", import.meta.url);
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch (cause) {
        if (cause.code === "ENOENT") return JSON.parse(readFileSync(new URL("./system-file-sync-vectors.json", import.meta.url), "utf8"));
        throw new Error(`Expected workspace layout: spec/system-file-sync-vectors.json beside obsidian-fast-note-sync/ and fast-note-sync-service/ (${path.pathname})`, { cause });
    }
}

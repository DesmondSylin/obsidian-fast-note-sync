import assert from "node:assert/strict";
import { build } from "esbuild";
const result = await build({ entryPoints: [new URL("../src/lib/system_sync/comparison.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "browser" });
const { compareUnits, pluginParentState, batchCandidates, markDesktopOnly } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
const local = (key, hash = "a", size = 1, category = "plugins") => ({ category, unit_key: key, unit_hash: hash, size, mtime: 123, files: [] });
const remote = (key, hash = "a", event = "upload", category = "plugins") => ({ category, unit_key: key, unit_hash: hash, size: 1, event, current_version_id: event === "backup" ? null : 1, updated_at: "2026-01-01" });
for (const [locals, remotes, expected] of [
    [[local("plugins/foo#program")], [remote("plugins/foo#program")], "equal"],
    [[local("plugins/foo#program")], [remote("plugins/foo#program", "b")], "different"],
    [[local("plugins/foo#program")], [], "local-only"],
    [[], [remote("plugins/foo#program")], "remote-only"],
    [[local("plugins/foo#program")], [remote("plugins/foo#program", "a", "backup")], "local-only"],
    [[local("plugins/foo#program")], [remote("plugins/foo#program", "a", "delete")], "local-only"],
]) {
    const rows = compareUnits(locals, remotes, ".obsidian", 50);
    assert.equal(rows[0].state, expected);
    assert.equal(pluginParentState(rows), expected);
}
const rows = compareUnits([local("plugins/foo#program"), local("plugins/foo#data", "b")], [remote("plugins/foo#program"), remote("plugins/foo#data")], ".obsidian", 50);
assert.equal(pluginParentState(rows), "different");
const overlap = compareUnits([], [remote("other/.tools", "a", "upload", "other"), remote("other/.tools/scripts", "a", "backup", "other")], ".obsidian", 50, true);
assert.ok(overlap.every(row => row.writeBlocked === "overlapping-directories"));
assert.equal(batchCandidates(overlap, "download").length, 0);
assert.equal(compareUnits([], [remote("other/.settings", "a", "upload", "other")], ".settings", 50)[0].writeBlocked, "config-directory-conflict");
assert.equal(batchCandidates(compareUnits([local("plugins/foo#program", "a", 51)], [], ".obsidian", 50), "upload").length, 0);
console.log("System file comparison and overlap filtering passed");

const mobile = compareUnits([], [remote("plugins/desktop#program"), remote("plugins/desktop#data")], ".obsidian", 50);
markDesktopOnly(mobile, ["plugins/desktop#program"], true);
assert.ok(mobile.every(row => row.desktopOnly));
assert.equal(batchCandidates(mobile, "download").length, 0);
markDesktopOnly(mobile, ["plugins/desktop#program"], false);
assert.ok(mobile.every(row => !row.desktopOnly));
for (const event of ["backup", "delete"]) {
    assert.equal(compareUnits([], [remote("plugins/foo#program", "a", event)], ".obsidian", 50).length, 0);
    assert.equal(compareUnits([], [remote("plugins/foo#program", "a", event)], ".obsidian", 50, true)[0].state, "history-only");
}

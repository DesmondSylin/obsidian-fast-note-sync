import { readFileSync, writeFileSync } from "node:fs";
import { customTag, compareCustom } from "../src/lib/plugin_version.ts";

const args = process.argv.slice(2).filter(arg => arg !== "--");
const target = args[0] ?? process.env.NEW_VERSION;
const paths = ["manifest.json", "package.json", "versions.json"];
const [manifest, pkg, history] = paths.map(path => JSON.parse(readFileSync(path, "utf8")));
const current = manifest.version;
const initial = current === "2.4.0-dv-1" && pkg.version === "2.4.0";
if (args.length > 1 || !target || customTag(target) !== target || customTag(current) !== current ||
    manifest.id !== "fast-note-sync" || manifest.minAppVersion !== "1.8.7" ||
    (initial ? target !== "2.4.0-dv-2" : pkg.version !== current || history[current] !== manifest.minAppVersion) ||
    Object.hasOwn(history, target) || compareCustom(target, current) !== 1) {
    throw Error("Expected a newer custom tag and consistent version files");
}
const [base, revision] = current.split("-dv-");
const [nextBase, nextRevision] = target.split("-dv-");
if (BigInt(nextRevision) !== (base === nextBase ? BigInt(revision) + 1n : 1n)) {
    throw Error("Increment the revision by one or start a new base at 1");
}
manifest.version = pkg.version = target;
history[target] = manifest.minAppVersion;
[manifest, pkg, history].forEach((data, index) => writeFileSync(paths[index], JSON.stringify(data, null, 2) + "\n"));

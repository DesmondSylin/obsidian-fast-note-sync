import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { customTag, compareCustom, releaseRepo } from "../src/lib/plugin_version.ts";

const [phase, tag, directory] = process.argv.slice(2);
const read = path => JSON.parse(readFileSync(path,"utf8"));
const manifest = read("manifest.json");
const history = read("versions.json");
const previous = Object.keys(history).filter(v => customTag(v) && v !== tag)
    .sort((a,b) => compareCustom(b,a))[0] ?? "2.4.0-dv-1";
const [base, revision] = previous.split("-dv-");
if (!tag || tag !== customTag(tag) || manifest.id !== "fast-note-sync" || manifest.version !== tag ||
    read("package.json").version !== tag || manifest.minAppVersion !== "1.8.7" || history[tag] !== manifest.minAppVersion ||
    compareCustom(tag,previous) !== 1 || (previous === "2.4.0-dv-1" && tag !== "2.4.0-dv-2") ||
    (tag.startsWith(base+"-dv-") ? tag !== base+"-dv-"+(BigInt(revision)+1n) : !tag.endsWith("-dv-1"))) {
    throw Error("Invalid release tag, revision or version files");
}

const names = ["main.js","manifest.json","styles.css"];
const zip = "fast-note-sync-v"+tag+".zip";
const assets = [...names,zip];
const artifact = name => join(directory,name);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

if (phase === "build") {
    execFileSync("pnpm",["install","--frozen-lockfile"],{stdio:"inherit"});
    execFileSync("bash",["scripts/check-release.sh"],{stdio:"inherit"});
    const {zipSync,unzipSync} = await import("fflate");
    const files = Object.fromEntries(names.map(name=>[name,readFileSync(name)]));
    if (names.some(name=>!files[name].length)) throw Error("Empty release file");
    const archive = zipSync(files);
    const unpacked = unzipSync(archive);
    if (Object.keys(unpacked).length !== 3 || names.some(name=>sha(files[name])!==sha(unpacked[name]))) throw Error("Bad ZIP");
    mkdirSync(directory);
    for (const name of names) writeFileSync(artifact(name),files[name]);
    writeFileSync(artifact(zip),archive);
} else if (phase === "publish") {
    const bytes = assets.map(name=>readFileSync(artifact(name)));
    if (bytes.some(b=>!b.length) || !bytes[1].equals(readFileSync("manifest.json"))) throw Error("Invalid artifacts");
    const gh = (...args)=>execFileSync("gh",args,{encoding:"utf8"}).trim();
    const endpoint = "repos/"+releaseRepo+"/releases";
    const tags = gh("api",endpoint+"?per_page=100","--paginate","--jq",".[].tag_name").split("\n");
    if (tags.includes(tag)) throw Error("Existing release or draft. Inspect it before retrying.");
    gh("release","create",tag,"--repo",releaseRepo,"--verify-tag","--draft","--title",tag,"--generate-notes",...assets.map(artifact));
    const draft = JSON.parse(gh("release","view",tag,"--repo",releaseRepo,"--json","databaseId,isDraft,isPrerelease,tagName,assets"));
    if (!draft.isDraft || draft.isPrerelease || draft.tagName !== tag || !Number.isSafeInteger(draft.databaseId) ||
        draft.assets.length !== assets.length || !assets.every((name,i)=>draft.assets.some(a=>
            a.name===name && a.state==="uploaded" && a.size===bytes[i].length && (!a.digest || a.digest==="sha256:"+sha(bytes[i]))))) {
        throw Error("Incomplete draft; inspect before retrying");
    }
    gh("api","--method","PATCH",endpoint+"/"+draft.databaseId,"-F","draft=false","-F","prerelease=false");
} else {
    throw Error("Expected build or publish");
}

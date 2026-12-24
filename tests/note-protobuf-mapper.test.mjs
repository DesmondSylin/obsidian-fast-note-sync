import assert from "node:assert/strict";
import { buildSync } from "esbuild";
const bundle = buildSync({entryPoints:["src/pb/protobuf_mapper.ts"],bundle:true,platform:"node",write:false,format:"cjs"});
const api = {};
new Function("module", "require", bundle.outputFiles[0].text)(api, (await import("node:module")).createRequire(import.meta.url));
const {enSendDTOToProtobuf, deReceivePacket} = api.exports;
const note = {baseHash:"b",sentHashes:["x","y"]};
const expected = {
    NoteModify:"0a0a4e6f74654d6f646966791211220162c2b8020178c2b8020179c8b80201",
    NoteSync:"0a084e6f746553796e63121b220fc2b8020162d2b8020178d2b80201792204c8b80201c0b80201"
};
for (const [action,data] of [["NoteModify",note],["NoteSync",{notes:[note,{baseHashMissing:true}]}]]) {
    assert.equal(Buffer.from(enSendDTOToProtobuf(action,{...data,sentHashesSupported:true})).toString("hex"),expected[action]);
}
// Server frames after the transport consumes the "pb" prefix.
for (const [suffix,hash,rejected] of [
    ["052203120161","",false],
    ["0a2208120161cab8020178","x",false],
    ["0e220c120161c0b80201cab8020178","x",true]
]) {
    const {data} = deReceivePacket(Buffer.from("0a0d4e6f74654d6f6469667941636b12"+suffix,"hex"));
    assert.equal(data.contentHash,hash);
    assert.equal(data.rejected,rejected);
}

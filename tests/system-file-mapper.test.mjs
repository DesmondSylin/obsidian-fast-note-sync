import assert from "node:assert/strict";
import { build } from "esbuild";
const built = await build({ stdin: { contents: 'export * from "./src/pb/protobuf_mapper"; export { proto } from "./src/pb/v1/sync";', resolveDir: process.cwd() }, bundle: true, write: false, format: "cjs", platform: "node" });
const { default: vm } = await import("node:vm");
const { createRequire } = await import("node:module");
const module = { exports: {} };
vm.runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), Uint8Array, TextEncoder, TextDecoder, Buffer, console });
const { proto, enSendDTOToProtobuf, deReceivePacket } = module.exports;
const sent = proto.v1.WSMessage.decode(enSendDTOToProtobuf("SysUnitPrepare", { vault: "vault", profile_id: 42, config_dir: ".custom", files: [{ rel_path: "a.txt", blob_hash: "hash", size: 9 }] }));
const request = proto.v1.SysRequest.decode(sent.data);
assert.equal(Number(request.profileId), 42);
assert.equal(request.configDir, ".custom");
assert.equal(request.files[0].relPath, "a.txt");
const data = proto.v1.SysResponse.encode(proto.v1.SysResponse.fromObject({ sessionId: "session", missing: ["hash"], version: { id: 12, fileCount: 2 } })).finish();
const response = proto.v1.WSResponse.encode({ code: 200, status: true, data }).finish();
const packet = proto.v1.WSMessage.encode({ type: "SysUnitPrepareAck", data: response }).finish();
const decoded = deReceivePacket(packet);
assert.equal(decoded.data.session_id, "session");
assert.equal(decoded.data.version.id, 12);
assert.equal(decoded.data.version.file_count, 2);
console.log("System file protobuf mapper round trip passed");
for (const payload of [{}, {expected_version_id:0,watch:false}, {expected_version_id:35,watch:true}]) {
    const json = JSON.parse(JSON.stringify(payload));
    const wire = proto.v1.SysRequest.decode(proto.v1.WSMessage.decode(enSendDTOToProtobuf("SysUnitList",payload)).data);
    assert.equal(wire.expectedVersionId == null ? undefined : Number(wire.expectedVersionId),json.expected_version_id);
    assert.equal(wire.watch ?? undefined,json.watch);
}
for (const [action,context,details,body] of [
    ["SysUnitAutoCommitAck","abc","",{version:{id:5}}],
    ["SysUnitAutoCommitAck","abc","system_version_changed",{}],
    ["SysUnitChanged","","",{units:[{profileId:2,unitKey:"hotkeys.json",currentVersionId:5,event:"upload"}]}]
]) {
    const data = proto.v1.SysResponse.encode(proto.v1.SysResponse.fromObject(body)).finish();
    const result = deReceivePacket(proto.v1.WSMessage.encode({type:action,data:proto.v1.WSResponse.encode({context,details,vault:"v",status:!details,data}).finish()}).finish());
    assert.deepEqual([result.action,result.context,result.details,result.vault,result.status],[action,context,details,"v",!details]);
    if (body.version) assert.equal(result.data.version.id,5);
    if (body.units) assert.deepEqual(JSON.parse(JSON.stringify(result.data.units)),[{profile_id:2,unit_key:"hotkeys.json",current_version_id:5,event:"upload"}]);
}

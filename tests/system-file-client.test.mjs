import assert from "node:assert/strict";
import { build } from "esbuild";
import { createHash } from "node:crypto";
const built = await build({ entryPoints: [new URL("../src/lib/system_sync/client.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "browser" });
const { SystemSyncClient, SystemVersionChanged } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`);
globalThis.window = globalThis;
const frames = [];
let corruption = false;
const bytes = new Uint8Array(600000).fill(123);
const hash = createHash("sha256").update(bytes).digest("hex");
const transport = {
    send(action, data) {
        client.receive(action + "Ack", data.context, true, {});
        if (action === "SysBlobDownload") for (let index = 0; index < 2; index++) {
            const chunk = bytes.slice(index * 524288, (index + 1) * 524288);
            const frame = new Uint8Array(104 + chunk.length);
            frame.set(new TextEncoder().encode(data.session_id)); new DataView(frame.buffer).setUint32(36, index);
            frame.set(new TextEncoder().encode(hash), 40); frame.set(chunk, 104);
            if (corruption) frame[104] ^= 255;
            void client.receiveBinary(frame);
        }
    },
    binary(frame, prefix) {
        assert.equal(prefix, "01"); frames.push(frame);
        const session = new TextDecoder().decode(frame.slice(0, 36));
        client.receive("SysBlobUploadAck", session, true, { session_id: session, hash, chunk_index: new DataView(frame.buffer).getUint32(36) });
    }
};
const client = new SystemSyncClient(transport, () => "vault");
await assert.rejects(client.request("SysProfileList"), /not supported/);
client.negotiate({ systemFileSync: true, systemFileUnitMaxSize: 1000000 });
await client.uploadBlob(crypto.randomUUID(), hash, bytes);
assert.equal(frames.length, 2);
assert.deepEqual(await client.downloadBlob(1, hash, bytes.length), bytes);
corruption = true;
await assert.rejects(client.downloadBlob(1, hash, bytes.length), /hash mismatch/);
await assert.rejects(client.uploadBlob(crypto.randomUUID(), hash, new Uint8Array([0])), /mismatch/);
let notifications = 0;
const unsubscribe = client.subscribe(() => notifications++);
client.disconnect();
assert.equal(client.getSupported(), false);
client.negotiate({ systemFileSync: true });
assert.equal(client.getSupported(), true);
assert.equal(notifications, 2);
unsubscribe();
client.disconnect();
assert.equal(notifications, 2);
console.log("System file client upload, download, integrity and capability tests passed");
const caps = { systemFileSync: true, systemFileAutoSync: 1, systemFileAccountId: "42" };
for (const value of [{systemFileSync:true},{...caps,systemFileAutoSync:2},{...caps,systemFileAccountId:" "},{...caps,systemFileSync:false}]) {
    client.negotiate(caps);
    assert.equal(client.autoSupported,true);
    assert.equal(client.accountId,"42");
    client.negotiate(value);
    assert.equal(client.autoSupported,false);
    assert.equal(client.supported,value.systemFileSync);
    assert.equal(client.accountId,"");
}
client.negotiate(caps);
client.disconnect();
assert.equal(client.accountId,"");
assert.equal(client.autoSupported,false);
for (const message of ["Conflict","版本已更新","system_version_changed"]) {
    for (const details of ["system_version_changed","system_version_changed!",""]) {
        const c = new SystemSyncClient({send(action,payload){c.receive(action+"Ack",payload.context,false,{},message,details);}},()=>"v");
        c.negotiate(caps);
        await assert.rejects(c.request("SysUnitAutoCommit"),e=>(e instanceof SystemVersionChanged)===(details==="system_version_changed"));
    }
}
{
    const events=[];
    let payload;
    const c=new SystemSyncClient({send(_,data){payload=data;}},()=>"vault");
    c.negotiate(caps);
    const listed=c.watchProfile(4,k=>events.push(k));
    const push=(profile_id,vault="vault",context="")=>c.receive("SysUnitChanged",context,true,{units:[{profile_id,unit_key:"root/app.json"}]},"","",vault);
    push(3);push(4,"other");push(4,"vault",payload.context);push(4);
    assert.deepEqual(events,["root/app.json"]);
    c.receive("SysUnitListAck",payload.context,true,{units:[]});await listed;
    const cancel=c.watchProfile(4);assert.equal(payload.watch,false);
    c.receive("SysUnitListAck",payload.context,true,{});await cancel;push(4);
    c.disconnect();push(4);assert.equal(events.length,1);
}

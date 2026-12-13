import assert from "node:assert/strict";
import { build } from "esbuild";
import { createHash } from "node:crypto";
const built = await build({ entryPoints: [new URL("../src/lib/system_sync/client.ts", import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "browser" });
const { SystemSyncClient } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`);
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

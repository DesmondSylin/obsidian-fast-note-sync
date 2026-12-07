import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

// 以 typescript 即时 transpile http_api_service.ts，并以 stub 取代 obsidian 与 helpers，
// 验证 getNoteHistoryCursor 的参数组装、旧版服务端（业务码 304）转换与错误分流。
const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "api", "http_api_service.ts");
const transpiled = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

/** 可替换的网络层：每个用例设定 respond，并从 calls 读取实际送出的请求 */
const net = { calls: [], respond: null };
const stubs = {
    obsidian: {
        requestUrl: async request => {
            net.calls.push(request);
            return net.respond(request);
        }
    },
    "../utils/helpers": {
        hashContent: value => `hash(${value})`,
        addRandomParam: url => `${url}${url.includes("?") ? "&" : "?"}_r=1`,
        showSyncNotice: () => { },
        dump: () => { },
        dumpError: () => { },
        nativeFetch: async (url, init) => {
            net.calls.push({ url, ...init });
            return net.respond({ url, ...init });
        },
        isAllowedRedirect: () => true
    },
    "../utils/types": { CLIENT_TYPE: "ObsidianPlugin" },
    "../../i18n/lang": { getLocale: () => "en" }
};

const moduleRef = { exports: {} };
// 同一个 realm 执行，避免跨 realm 的 `instanceof Error` 失效
new Function("module", "exports", "require", transpiled)(moduleRef, moduleRef.exports, id => {
    if (!(id in stubs)) throw new Error(`Unexpected import: ${id}`);
    return stubs[id];
});
const { HttpApiService, UnsupportedApiError } = moduleRef.exports;
assert.equal(typeof HttpApiService, "function");
assert.equal(typeof UnsupportedApiError, "function");

function createService(networkLibrary = "requestUrl") {
    const plugin = {
        settings: { vault: "my vault", apiToken: "tok-123", api: "https://fns.example.test/", networkLibrary, allowedRedirectDomains: [] },
        runApi: "",
        manifest: { version: "9.9.9" },
        getClientName: () => "Désk/top",
        updateRuntimeApi: () => { }
    };
    return new HttpApiService(plugin);
}

const ok = (data, extra = {}) => ({ status: 200, json: { code: 1, message: "Success", data, ...extra } });
const item = version => ({ id: 100 + version, noteId: 7, vaultId: 1, path: "a/b.md", clientType: "x", clientVersion: "1", clientName: "n", version, createdAt: "2026-01-01 00:00:00" });

async function run(name, fn) {
    net.calls = [];
    net.respond = null;
    await fn();
    console.log(`ok - ${name}`);
}

await run("首批请求只带 vault/path/pathHash/limit，端点与请求头正确", async () => {
    net.respond = () => ok({ list: [item(3), item(2)], hasMore: true, nextCursor: "2_102" });
    const result = await createService().getNoteHistoryCursor("a/b.md");

    assert.equal(net.calls.length, 1);
    const request = net.calls[0];
    const url = new URL(request.url);
    assert.equal(request.method, "GET");
    assert.equal(url.origin + url.pathname, "https://fns.example.test/api/note/histories/cursor");
    assert.deepEqual([...url.searchParams.keys()].sort(), ["_r", "limit", "path", "pathHash", "vault"]);
    assert.equal(url.searchParams.get("vault"), "my vault");
    assert.equal(url.searchParams.get("path"), "a/b.md");
    assert.equal(url.searchParams.get("pathHash"), "hash(a/b.md)");
    assert.equal(url.searchParams.get("limit"), "20");
    assert.equal(request.headers.Authorization, "Bearer tok-123");
    assert.equal(request.headers["x-client"], "ObsidianPlugin");
    assert.equal(request.headers["x-client-name"], encodeURIComponent("Désk/top"));
    assert.equal(request.headers["x-client-version"], "9.9.9");
    assert.equal(request.throw, false);

    assert.deepEqual(result, { list: [item(3), item(2)], hasMore: true, nextCursor: "2_102" });
});

await run("cursor、before、limit 会带上；before 为 0、负数或未设置时省略", async () => {
    net.respond = () => ok({ list: [], hasMore: false, nextCursor: "" });
    const service = createService();

    await service.getNoteHistoryCursor("a.md", { cursor: "2_102", before: 1796517883000, limit: 50 });
    let params = new URL(net.calls[0].url).searchParams;
    assert.equal(params.get("cursor"), "2_102");
    assert.equal(params.get("before"), "1796517883000");
    assert.equal(params.get("limit"), "50");

    for (const before of [0, -5, undefined]) {
        net.calls = [];
        await service.getNoteHistoryCursor("a.md", { before });
        params = new URL(net.calls[0].url).searchParams;
        assert.equal(params.has("before"), false, `before=${before} 不应送出`);
        assert.equal(params.has("cursor"), false);
    }
});

await run("缺少 data / list / hasMore / nextCursor 时回传安全默认值", async () => {
    const service = createService();
    net.respond = () => ({ status: 200, json: { code: 1, message: "Success" } });
    assert.deepEqual(await service.getNoteHistoryCursor("a.md"), { list: [], hasMore: false, nextCursor: "" });

    net.respond = () => ok({ list: null, hasMore: null, nextCursor: null });
    assert.deepEqual(await service.getNoteHistoryCursor("a.md"), { list: [], hasMore: false, nextCursor: "" });
});

await run("业务码 304（旧版服务端对未知路由的回应）转成 UnsupportedApiError", async () => {
    net.respond = () => ({ status: 200, json: { code: 304, message: "Not Found API", data: null } });
    await assert.rejects(createService().getNoteHistoryCursor("a.md"), error => {
        assert.ok(error instanceof UnsupportedApiError);
        assert.equal(error.name, "UnsupportedApiError");
        return true;
    });
});

await run("其他失败不会被当成「不支持」：业务错误、非 200、非 JSON", async () => {
    const service = createService();
    const notUnsupported = error => {
        assert.ok(!(error instanceof UnsupportedApiError), `不应是 UnsupportedApiError: ${error.message}`);
        return true;
    };

    net.respond = () => ({ status: 200, json: { code: 430, message: "Note does not exist", data: null } });
    await assert.rejects(service.getNoteHistoryCursor("a.md"), error => notUnsupported(error) && error.message === "Note does not exist");

    net.respond = () => ({ status: 200, json: { code: 305, message: "Invalid Params: invalid cursor" } });
    await assert.rejects(service.getNoteHistoryCursor("a.md", { cursor: "abc" }), error => notUnsupported(error) && error.message.includes("invalid cursor"));

    net.respond = () => ({ status: 502, json: null });
    await assert.rejects(service.getNoteHistoryCursor("a.md"), error => notUnsupported(error) && error.message.startsWith("HTTP 502"));

    net.respond = () => ({ status: 404, json: null });
    await assert.rejects(service.getNoteHistoryCursor("a.md"), error => notUnsupported(error) && error.message.startsWith("HTTP 404"));

    net.respond = () => ({ status: 200, json: null });
    await assert.rejects(service.getNoteHistoryCursor("a.md"), notUnsupported);
});

await run("网络层错误：含 fetch 的转成无法连接，其余原样抛出", async () => {
    const service = createService();

    net.respond = () => { throw new Error("TypeError: Failed to fetch"); };
    await assert.rejects(service.getNoteHistoryCursor("a.md"), error => {
        assert.ok(!(error instanceof UnsupportedApiError));
        assert.equal(error.message, "无法连接到服务器，请检查网络连接");
        return true;
    });

    net.respond = () => { throw new Error("boom"); };
    await assert.rejects(service.getNoteHistoryCursor("a.md"), error => error.message === "boom");
});

await run("networkLibrary 为 fetch 时走同一套解析", async () => {
    const service = createService("fetch");
    net.respond = request => ({ status: 200, url: request.url, json: async () => ({ code: 1, data: { list: [item(1)], hasMore: false, nextCursor: "" } }) });
    assert.deepEqual(await service.getNoteHistoryCursor("a.md"), { list: [item(1)], hasMore: false, nextCursor: "" });

    net.respond = request => ({ status: 200, url: request.url, json: async () => ({ code: 304, message: "Not Found API" }) });
    await assert.rejects(service.getNoteHistoryCursor("a.md"), error => error instanceof UnsupportedApiError);
});

console.log("note-history-api tests passed");

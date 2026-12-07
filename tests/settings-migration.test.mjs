import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const source = fs.readFileSync(new URL("../src/lib/system_sync/settings_migration.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { migrateSystemSettings } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
for (const configSyncEnabled of [false, true]) for (const pdfSyncEnabled of [false, true]) {
    const input = { configSyncEnabled, pdfSyncEnabled, configSyncOtherDirs: ".tools", syncExcludeFolders: "private", syncExcludeExtensions: ".bin", syncExcludeWhitelist: "allowed", configExclude: "legacy", configExcludeWhitelist: "legacy-whitelist" };
    const result = migrateSystemSettings(input);
    assert.equal(result.pdfSyncEnabled, configSyncEnabled && pdfSyncEnabled);
    assert.equal("configSyncEnabled" in result, false);
    assert.equal("configExclude" in result, false);
    assert.equal("configExcludeWhitelist" in result, false);
    assert.equal(input.configSyncEnabled, configSyncEnabled);
    for (const key of ["configSyncOtherDirs", "syncExcludeFolders", "syncExcludeExtensions", "syncExcludeWhitelist"]) assert.equal(result[key], input[key]);
    assert.deepEqual(migrateSystemSettings(result), result);
}
console.log("Settings migration combinations, idempotency and shared exclusions passed");

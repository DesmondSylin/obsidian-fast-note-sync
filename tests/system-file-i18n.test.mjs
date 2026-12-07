import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const locales = {};
for (const language of ["en", "zh-CN", "zh-TW", "ja", "ko"]) {
    const source = fs.readFileSync(new URL(`../src/i18n/locales/${language}.ts`, import.meta.url), "utf8");
    const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022 } }).outputText;
    locales[language] = (await import(`data:text/javascript;base64,${Buffer.from(output).toString("base64")}`)).default;
}
for (const [language, values] of Object.entries(locales)) {
    assert.deepEqual(Object.keys(values).sort(), Object.keys(locales.en).sort(), `${language} key parity`);
    assert.ok(!("setting.sync.auto_config" in values));
    for (const [key, value] of Object.entries(values)) if (key.startsWith("system_sync.")) assert.ok(value.trim(), `${language}: ${key}`);
}
console.log("Five locale key sets match; system sync translations present");

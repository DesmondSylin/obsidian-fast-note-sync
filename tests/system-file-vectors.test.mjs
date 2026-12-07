import assert from "node:assert/strict";
import { loadSystemFileVectors } from "./helpers/system-file-vectors.mjs";
const vectors = loadSystemFileVectors();
assert.equal(vectors.schema_version, 1);
assert.ok(vectors.files.length > 0);
console.log("Shared system file vectors loaded");

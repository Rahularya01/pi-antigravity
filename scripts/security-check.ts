import assert from "node:assert/strict";
import {
  getLastDiagnostics,
  resetDiagnosticsForTests,
  runWithDiagnostics,
  setLastEndpoint,
  setLastError,
  setLastStatus,
} from "../src/diagnostics/index.ts";
import { redactSecrets, stripValidationUrls } from "../src/utils/index.ts";

const prefix = "ya29";
const dummyToken = [prefix, "a0AfH6SMC-test"].join(".");
const dummyToken2 = [prefix, "abc"].join(".");
const dummyRefresh = ["1", "abcdefghijklmnopqrstuvwxyz12"].join("/");
const leaked = redactSecrets(
  `Bearer ${dummyToken} token="${dummyToken2}" refresh_token=${dummyRefresh}`,
);
assert.doesNotMatch(leaked, /ya29\./);
assert.doesNotMatch(leaked, /1\/abcdefgh/);
assert.match(leaked, /\[redacted/);

assert.equal(
  stripValidationUrls("Verify at https://accounts.google.com/o/oauth2/auth?x=1"),
  "Verify at [redacted-validation-url]",
);

resetDiagnosticsForTests();
await Promise.all([
  runWithDiagnostics(async () => {
    setLastEndpoint("https://a.example");
    setLastStatus(200);
    await new Promise((r) => setTimeout(r, 20));
    setLastError("error-a");
  }),
  runWithDiagnostics(async () => {
    setLastEndpoint("https://b.example");
    setLastStatus(429);
    await new Promise((r) => setTimeout(r, 5));
    setLastError("error-b");
  }),
]);

const last = getLastDiagnostics();
assert.ok(last.endpoint === "https://a.example" || last.endpoint === "https://b.example");
if (last.endpoint === "https://a.example") {
  assert.equal(last.status, 200);
  assert.equal(last.error, "error-a");
} else {
  assert.equal(last.status, 429);
  assert.equal(last.error, "error-b");
}

console.log("security-check: ok");

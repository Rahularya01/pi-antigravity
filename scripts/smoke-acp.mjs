import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcpSessionManager,
  discoverAcpModels,
  executeAcpSearch,
  executeSafeWebFetch,
  fetchAcpUsage,
  generateAcpImage,
  resolveAgyBinary,
  shutdownScopedAcpHelper,
  streamAntigravityAcp,
} from "../src/acp/index.js";
import { ANTIGRAVITY_API } from "../src/types/types.js";

const bin = resolveAgyBinary();
if (!bin) {
  console.error("smoke:acp failed: official `agy` binary not found on PATH");
  process.exit(1);
}
console.log(`1. Using agy binary: ${bin}`);

// 1. Model discovery via `agy models`
const discovered = await discoverAcpModels();
assert.ok(discovered.rawModels.length > 0, "expected at least one model from `agy models`");
console.log(
  `2. Models: ${discovered.catalog.models.length} grouped (${discovered.rawModels.length} variants)`,
);

// 2. Usage via `agy usage`
const usage = await fetchAcpUsage();
assert.ok(usage.length > 0, "expected non-empty usage summary from `agy usage`");
console.log("3. Usage:\n" + usage);

// 3. Streaming chat turn via `agy acp`
const picked =
  discovered.catalog.models.find((m) => m.id.includes("hydrogen")) ?? discovered.catalog.models[0];
const model = {
  ...picked,
  api: ANTIGRAVITY_API,
  provider: "antigravity",
  baseUrl: "https://antigravity.google",
};

const manager = new AcpSessionManager({ autoApprove: false });
try {
  const stream = streamAntigravityAcp(
    model,
    {
      messages: [
        { role: "user", content: "Reply with exactly one word: pong", timestamp: Date.now() },
      ],
    },
    { reasoning: "low" },
    manager,
  );
  const result = await stream.result();
  assert.equal(
    result.stopReason,
    "stop",
    `unexpected stopReason: ${result.stopReason} (${result.errorMessage ?? ""})`,
  );
  const text = result.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  console.log(`4. ACP chat (${picked.id}): ${text} (commands=${manager.getSnapshot().availableCommands.length})`);
  assert.match(text, /pong/i);
} finally {
  await manager.shutdown();
}

// 4. Web search via scoped `agy acp`
const searchOut = await executeAcpSearch({
  query: "official Node.js website URL",
  instruction: "Reply in one short sentence with a Markdown link.",
});
assert.ok(searchOut.length > 0, "expected non-empty search response");
console.log(`5. ACP search: ${searchOut.split("\n")[0]}`);

// 5. Public web fetch (direct ban-free HTML -> Markdown)
const fetchOut = await executeSafeWebFetch({ url: "https://example.com" });
assert.match(fetchOut.content, /Example Domain/i);
console.log(`6. Web fetch: title="${fetchOut.title}", bytes=${fetchOut.bytes}`);

// 6. Image generation via scoped `agy acp` (`image-generator` subagent)
const scratch = mkdtempSync(join(tmpdir(), "smoke-acp-img-"));
try {
  const imgOut = await generateAcpImage({
    prompt: "A minimal solid blue circle on a plain white background",
    cwd: scratch,
    aspectRatio: "1:1",
    path: "out/circle.png",
  });
  assert.ok(existsSync(imgOut.savedPath), "generated image file must exist");
  const size = statSync(imgOut.savedPath).size;
  assert.ok(size > 1000, `expected real image bytes, got ${size}`);
  console.log(`7. ACP image gen: saved ${imgOut.mimeType} (${size} bytes)`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  await shutdownScopedAcpHelper();
}

console.log("\nsmoke:acp ALL 7 FEATURES PASSED");

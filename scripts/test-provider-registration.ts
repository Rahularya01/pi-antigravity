import assert from "node:assert/strict";
import { ACP_AUTH_SENTINEL } from "../src/acp/index.js";
import registerImage from "../src/features/generate-image.js";
import registerSearch from "../src/features/google-search.js";
import registerFetch from "../src/features/read-url-content.js";
import register from "../src/index.js";

type RegisteredConfig = {
  apiKey?: string;
  oauth?: {
    isSubscription?: boolean;
    getApiKey?: (credentials: unknown) => string;
  };
  models?: Array<{ id: string; sideTurnCache?: string }>;
};

let registered: { id: string; config: RegisteredConfig } | undefined;
const commands: string[] = [];
const tools: string[] = [];
let onStart:
  | ((
      event: unknown,
      ctx: { hasUI: boolean; modelRegistry: { refresh: () => Promise<void> } },
    ) => Promise<void>)
  | undefined;

const pi = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === "on") {
        return (event: string, handler: typeof onStart) => {
          if (event === "session_start") onStart = handler;
        };
      }
      if (prop === "registerProvider") {
        return (id: string, config: RegisteredConfig) => {
          registered = { id, config };
        };
      }
      if (prop === "registerCommand") {
        return (name: string) => {
          commands.push(name);
        };
      }
      if (prop === "registerTool") {
        return (tool: { name: string }) => {
          tools.push(tool.name);
        };
      }
      return () => undefined;
    },
  },
);
const api = pi as Parameters<typeof register>[0];
register(api);
registerSearch(api);
registerFetch(api);
registerImage(api);

assert.equal(registered?.id, "antigravity");
assert.equal(
  registered?.config.apiKey,
  undefined,
  "Antigravity provider omits apiKey so Pi treats it as OAuth-only without a fake API-key login method",
);
assert.equal(
  registered?.config.oauth?.getApiKey?.({}),
  ACP_AUTH_SENTINEL,
  "Antigravity OAuth returns the ACP sentinel marker",
);
assert.equal(
  registered?.config.oauth?.isSubscription,
  true,
  "Antigravity OAuth is marked subscription-backed so Pi shows the (sub) marker",
);
const registeredModels = registered?.config.models ?? [];
assert.ok(registeredModels.length > 0, "Antigravity registers a model catalog");
assert.deepEqual(
  registeredModels.filter((model) => model.sideTurnCache !== "never"),
  [],
  "Every model declares sideTurnCache: never so hosts keep forked side turns off the shared ACP session",
);
assert.deepEqual(
  commands.sort(),
  [
    "antigravity-acp",
    "antigravity-credits",
    "antigravity-doctor",
    "antigravity-fetch",
    "antigravity-image",
    "antigravity-search",
    "antigravity-usage",
  ],
  "all non-redundant ACP commands are registered",
);
assert.deepEqual(
  tools.sort(),
  ["generate_image", "google_search", "read_url_content"],
  "all ACP/ban-free model-facing tools are registered",
);

console.log("provider registration: strict ACP-only registration and tools passed");

// Interactive startup returns while discovery is pending; headless waits for it.
const offline = process.env.PI_OFFLINE;
delete process.env.PI_OFFLINE;
try {
  assert.ok(onStart, "session_start handler registered");
  for (const hasUI of [true, false]) {
    let release!: () => void;
    let finished = false;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = onStart({}, { hasUI, modelRegistry: { refresh: () => pending } }).then(() => {
      finished = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, hasUI);
    release();
    await started;
  }
  await onStart(
    {},
    { hasUI: true, modelRegistry: { refresh: () => Promise.reject(new Error("offline")) } },
  );
  await new Promise((resolve) => setImmediate(resolve));
} finally {
  if (offline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = offline;
}
console.log(
  "provider registration: background interactive refresh and awaited headless refresh passed",
);

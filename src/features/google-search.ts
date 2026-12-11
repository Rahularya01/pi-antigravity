/**
 * Optional model-facing search tool routed strictly through official `agy acp`.
 * Disable this extension resource in `pi config` (or set ANTIGRAVITY_NO_SEARCH_TOOL=1)
 * to keep `/antigravity.search` without registering `google_search`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { executeAcpSearch } from "../acp/index.js";
import { extraToolExposure, isExtraToolEnabled, redactSecrets } from "../utils/index.js";

export default function (pi: ExtensionAPI): void {
  if (!isExtraToolEnabled("SEARCH")) return;
  pi.registerTool({
    ...extraToolExposure(),
    name: "google_search",
    label: "Google Search",
    description:
      "Search the web using Google Search via official Antigravity ACP (`agy acp`). Returns a compact evidence brief with source citations.",
    promptSnippet: "Real-time Google Search via official Antigravity ACP",
    promptGuidelines: [
      "Use google_search when you need real-time, up-to-date web information, latest news, documentation, or fact checking.",
      "Set instruction to provide specific research directives (e.g. focus on issues, compare benchmarks, restrict time range).",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search query or question." }),
      instruction: Type.Optional(
        Type.String({
          description: "Specific directive or focus for the search.",
        }),
      ),
      urls: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional specific URLs or domains to focus on.",
        }),
      ),
      thinking: Type.Optional(
        Type.Boolean({
          description: "Enable deeper thinking for complex research (default: false).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.({
        content: [
          { type: "text", text: `Searching Google via Antigravity ACP: "${params.query}"…` },
        ],
        details: {},
      });
      try {
        const result = await executeAcpSearch({
          query: params.query,
          instruction: params.instruction,
          urls: params.urls,
          thinking: params.thinking,
          cwd: ctx.cwd,
          signal,
          onStatus: (status) => {
            onUpdate?.({
              content: [{ type: "text", text: `Searching via Antigravity ACP: ${status}` }],
              details: {},
            });
          },
        });
        return {
          content: [{ type: "text", text: result }],
          details: {},
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(msg), { cause: error });
      }
    },
  });
}

/**
 * Optional model-facing public web page reader (direct public HTTP fetch + Markdown
 * conversion, never calling Google Cloud Code Assist endpoints).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { executeSafeWebFetch } from "../acp/index.js";
import { extraToolExposure, isExtraToolEnabled, redactSecrets } from "../utils/index.js";

export default function (pi: ExtensionAPI): void {
  if (!isExtraToolEnabled("FETCH")) return;
  pi.registerTool({
    ...extraToolExposure(),
    name: "read_url_content",
    label: "Read URL Content",
    description:
      "Read a public http(s) web page and return it as clean Markdown. Blocks private/local addresses, does not run JavaScript, and saves oversized pages to a local temp file.",
    promptSnippet: "Read a public web page as Markdown",
    promptGuidelines: [
      "Use read_url_content when you have a specific public URL whose contents you need.",
      "Long pages return their beginning and save the full content to a local file; read that file instead of re-fetching.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "Public http(s) URL to fetch." }),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      onUpdate?.({
        content: [{ type: "text", text: `Reading ${redactSecrets(params.url)}…` }],
        details: {},
      });
      try {
        const result = await executeSafeWebFetch({
          url: params.url,
          signal,
        });
        return {
          content: [{ type: "text", text: result.content }],
          details: {
            url: redactSecrets(result.finalUrl),
            status: result.status,
            bytes: result.bytes,
            truncated: result.truncated,
            fullOutputPath: result.savedPath,
          },
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(msg), { cause: error });
      }
    },
  });
}

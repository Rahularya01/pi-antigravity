/**
 * Optional model-facing image generation tool routed strictly through official `agy acp`.
 * Disable this extension resource in `pi config` (or set ANTIGRAVITY_NO_IMAGE_TOOL=1)
 * to keep `/antigravity.image` without registering `generate_image`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { generateAcpImage, IMAGE_ASPECT_RATIOS } from "../acp/index.js";
import { extraToolExposure, isExtraToolEnabled, redactSecrets } from "../utils/index.js";

export default function (pi: ExtensionAPI): void {
  if (!isExtraToolEnabled("IMAGE")) return;
  pi.registerTool({
    ...extraToolExposure(),
    name: "generate_image",
    label: "Generate image",
    description:
      "Generate an image via official Antigravity ACP (`agy acp`), optionally guided by project-relative reference images. Saves under .pi/generated-images/ unless path is set.",
    promptSnippet: "Generate images via official Antigravity ACP",
    promptGuidelines: [
      "Use generate_image when the user asks to create, draw, or generate an image.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "Image description." }),
      aspectRatio: Type.Optional(
        Type.Unsafe<(typeof IMAGE_ASPECT_RATIOS)[number]>({
          type: "string",
          enum: [...IMAGE_ASPECT_RATIOS],
        }),
      ),
      referenceImages: Type.Optional(
        Type.Array(
          Type.String({
            description: "Project-relative reference image path (PNG, JPEG, WebP, or GIF).",
          }),
          { description: "Optional reference images to guide generation." },
        ),
      ),
      path: Type.Optional(
        Type.String({
          description: "Project-relative file or directory to save the image.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.({
        content: [{ type: "text", text: "Generating image via Antigravity ACP…" }],
        details: {},
      });
      try {
        const result = await generateAcpImage({
          prompt: params.prompt,
          cwd: ctx.cwd,
          aspectRatio: params.aspectRatio,
          path: params.path,
          referenceImages: params.referenceImages,
          signal,
          onStatus: (status) => {
            onUpdate?.({
              content: [{ type: "text", text: `Antigravity ACP image: ${status}` }],
              details: {},
            });
          },
        });
        return {
          content: [
            { type: "text", text: `Saved generated image to ${result.savedPath}` },
            { type: "image", data: result.dataBase64, mimeType: result.mimeType },
          ],
          details: { savedPath: result.savedPath, mimeType: result.mimeType },
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(redactSecrets(msg), { cause: error });
      }
    },
  });
}

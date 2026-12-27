export function antigravityEnv(name: string): string | undefined {
  return process.env[`ANTIGRAVITY_${name}`] || process.env[`NOAGY_${name}`];
}

/**
 * Whether a model-facing extra tool (`google_search`, `read_url_content`,
 * `generate_image`) is registered. `ANTIGRAVITY_NO_EXTRA_TOOLS=1` disables all of them;
 * `ANTIGRAVITY_NO_SEARCH_TOOL=1`, `ANTIGRAVITY_NO_FETCH_TOOL=1`, and
 * `ANTIGRAVITY_NO_IMAGE_TOOL=1` disable one, e.g. to avoid clashing with another provider.
 */
export function isExtraToolEnabled(tool: "SEARCH" | "IMAGE" | "FETCH"): boolean {
  return antigravityEnv("NO_EXTRA_TOOLS") !== "1" && antigravityEnv(`NO_${tool}_TOOL`) !== "1";
}

/**
 * Defer extra tools when `ANTIGRAVITY_DEFER_TOOLS=1`.
 */
export function extraToolExposure(): { exposure?: "deferred" } {
  return antigravityEnv("DEFER_TOOLS") === "1" ? { exposure: "deferred" } : {};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeText(text: unknown): string {
  const str = String(text ?? "");
  const toWellFormed = (str as unknown as { toWellFormed?: () => string }).toWellFormed;
  if (typeof toWellFormed === "function") {
    return toWellFormed.call(str);
  }
  return str.replace(
    /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/g,
    "\uFFFD",
  );
}

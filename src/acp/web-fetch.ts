import { lookup } from "node:dns/promises";
import { mkdtemp, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDocument } from "@mixmark-io/domino";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { redactSecrets } from "../utils/security.js";
import { cleanText } from "../utils/text.js";
import { antigravityEnv } from "../utils/util.js";

const DEFAULT_MAX_CHARS = 60_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

export type ParsedFetchArgs = {
  url: string;
  raw: boolean;
};

export function parseFetchCommandArgs(raw: string): ParsedFetchArgs {
  const tokens = raw.trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  let rawMode = false;
  let url = "";
  for (const token of tokens) {
    if (token === "--raw" || token === "-r") {
      rawMode = true;
      continue;
    }
    if (!url) url = token.replace(/^['"]|['"]$/g, "");
  }
  return { url, raw: rawMode };
}

export function resolveWebFetchMaxChars(): number {
  const envVal = antigravityEnv("WEB_FETCH_MAX_CHARS")?.trim();
  if (envVal) {
    const parsed = Number.parseInt(envVal, 10);
    if (Number.isFinite(parsed) && parsed >= 1000) return parsed;
  }
  return DEFAULT_MAX_CHARS;
}

function isPrivateIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    return isPrivateIp(lower.slice("::ffff:".length));
  }
  const kind = isIP(lower);
  if (kind === 4) {
    const parts = lower.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (kind === 6) {
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (/^fe[89ab]/.test(lower)) return true;
    if (lower.startsWith("ff")) return true;
    return false;
  }
  return false;
}

/**
 * Validate that a target URL is a public `http://` or `https://` URL with no
 * embedded credentials and no local/private hostname or IP literal.
 */
export function validatePublicFetchUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${redactSecrets(trimmed)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Only http:// and https:// URLs are supported (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error("URL must include a hostname.");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error(`Refusing local or private host: ${host}`);
  }
  if (isIP(host) && isPrivateIp(host)) {
    throw new Error(`Refusing private or loopback IP address: ${host}`);
  }
  return parsed.toString();
}

async function assertResolvedHostPublic(url: string): Promise<void> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`Refusing private IP address: ${host}`);
    return;
  }
  const records = await lookup(host, { all: true });
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new Error(`Refusing host that resolves to a private address: ${host}`);
    }
  }
}

export function htmlToMarkdown(html: string): { title?: string; markdown: string } {
  const doc = createDocument(html);
  const title = cleanText(doc.title, 200);

  for (const selector of [
    "script",
    "style",
    "noscript",
    "template",
    "svg",
    "iframe",
    "header",
    "footer",
    "nav",
    "aside",
  ]) {
    const nodes = doc.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i++) {
      nodes[i]?.remove();
    }
  }

  const root =
    doc.querySelector("main") ??
    doc.querySelector('[role="main"]') ??
    doc.querySelector("article") ??
    doc.body ??
    doc.documentElement;

  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  service.use(gfm);

  const rawHtml = root ? root.innerHTML : html;
  const markdown = service
    .turndown(rawHtml)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, markdown };
}

async function readBoundedText(response: Response, limitBytes: number): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > limitBytes) {
      throw new Error(
        `Response exceeds maximum size of ${Math.round(limitBytes / (1024 * 1024))} MB.`,
      );
    }
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel();
        throw new Error(
          `Response exceeds maximum size of ${Math.round(limitBytes / (1024 * 1024))} MB.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type SafeWebFetchResult = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title?: string;
  content: string;
  bytes: number;
  truncated: boolean;
  savedPath?: string;
};

/**
 * Fetch a public web page directly (never calling Google Cloud Code Assist
 * consumer endpoints) and convert HTML to clean Markdown.
 */
export async function executeSafeWebFetch(options: {
  url: string;
  raw?: boolean;
  maxChars?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
  skipDnsCheck?: boolean;
}): Promise<SafeWebFetchResult> {
  const initialUrl = validatePublicFetchUrl(options.url);
  const maxChars = options.maxChars ?? resolveWebFetchMaxChars();
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw new Error("Web fetch aborted");
    }
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let currentUrl = initialUrl;
  let response: Response | undefined;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!options.skipDnsCheck) {
        await assertResolvedHostPublic(currentUrl);
      }
      const res = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "text/markdown, text/html, text/plain;q=0.9, application/json;q=0.8",
          "User-Agent": "pi-antigravity/1.0 (public-reader)",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) {
          response = res;
          break;
        }
        if (hop === MAX_REDIRECTS) {
          throw new Error(`Too many redirects (>${MAX_REDIRECTS}).`);
        }
        currentUrl = validatePublicFetchUrl(new URL(loc, currentUrl).toString());
        continue;
      }
      response = res;
      break;
    }
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }

  if (!response) {
    throw new Error("Web fetch received no response.");
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${redactSecrets(currentUrl)}`);
  }

  const contentType = (response.headers.get("content-type") || "text/plain").toLowerCase();
  if (contentType.includes("application/pdf") || /\.pdf(?:$|\?)/i.test(currentUrl)) {
    throw new Error(
      "PDF documents are not extracted by read_url_content. Download the file directly and inspect it locally with a PDF reader.",
    );
  }

  const rawBody = await readBoundedText(response, MAX_RESPONSE_BYTES);
  const bytes = Buffer.byteLength(rawBody, "utf8");
  const isHtml =
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml") ||
    /^\s*<!doctype\s+html|^\s*<html[\s>]/i.test(rawBody);

  let title: string | undefined;
  let bodyText: string;
  if (options.raw || !isHtml) {
    bodyText = rawBody;
  } else {
    const converted = htmlToMarkdown(rawBody);
    title = converted.title;
    bodyText = converted.markdown;
  }

  const headerLines = [
    `URL: ${redactSecrets(currentUrl)}`,
    ...(title ? [`Title: ${title}`] : []),
    `Content-Type: ${contentType.split(";")[0]}`,
    "",
  ];
  const header = `${headerLines.join("\n")}\n`;
  const fullOutput = `${header}${bodyText}`;

  if (fullOutput.length <= maxChars) {
    return {
      url: initialUrl,
      finalUrl: currentUrl,
      status: response.status,
      contentType,
      title,
      content: fullOutput,
      bytes,
      truncated: false,
    };
  }

  const dir = await mkdtemp(join(tmpdir(), "pi-url-"));
  const ext = options.raw && isHtml ? "html" : "md";
  const savedPath = join(dir, `page.${ext}`);
  await writeFile(savedPath, options.raw ? rawBody : fullOutput, { mode: 0o600 });

  const footer = `\n\n[Truncated at ${maxChars.toLocaleString()} chars; full output (${fullOutput.length.toLocaleString()} chars) saved to: ${savedPath}]`;
  const sliceLen = Math.max(200, maxChars - footer.length);
  return {
    url: initialUrl,
    finalUrl: currentUrl,
    status: response.status,
    contentType,
    title,
    content: `${fullOutput.slice(0, sliceLen)}${footer}`,
    bytes,
    truncated: true,
    savedPath,
  };
}

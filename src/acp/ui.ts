import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../utils/security.js";
import { cleanText } from "../utils/text.js";
import { isRecord } from "../utils/util.js";
import type {
  AcpPermissionOption,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpToolLocation,
} from "./protocol.js";

const WIDGET_KEY = "antigravity-acp";
const STATUS_KEY = "antigravity";
const THINKING_MESSAGE = "Antigravity ACP thinking…";
const MAX_VISIBLE_TOOLS = 6;
const MAX_VISIBLE_PLAN = 4;

type TrackedTool = {
  id: string;
  title: string;
  kind?: string;
  status: string;
  location?: string;
};

type TrackedPlanEntry = {
  content: string;
  status: string;
};

function statusIcon(status: string): string {
  switch (status.toLowerCase()) {
    case "completed":
    case "done":
      return "✓";
    case "failed":
    case "error":
    case "cancelled":
      return "✗";
    case "in_progress":
    case "running":
      return "●";
    default:
      return "○";
  }
}

function formatLocation(locations?: AcpToolLocation[]): string | undefined {
  const first = locations?.[0];
  if (!first?.path) return undefined;
  return first.line !== undefined ? `${first.path}:${first.line}` : first.path;
}

function summarizeInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === "string" && rawInput.trim()) {
    return cleanText(redactSecrets(rawInput.trim()), 120);
  }
  if (!isRecord(rawInput)) return undefined;
  for (const key of ["command", "CommandLine", "path", "Path", "url", "query", "pattern"]) {
    const val = rawInput[key];
    if (typeof val === "string" && val.trim()) {
      return cleanText(redactSecrets(val.trim()), 120);
    }
  }
  return undefined;
}

function pickAutoApproveOption(
  options: readonly AcpPermissionOption[],
): AcpPermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => /\ballow\b|\bapprove\b|\byes\b/i.test(o.name))
  );
}

/**
 * Bridges ACP live updates and permission prompts onto Pi's `ExtensionContext.ui`.
 */
export class AcpUiBridge {
  private ctx?: ExtensionContext;
  private readonly tools = new Map<string, TrackedTool>();
  private planEntries: TrackedPlanEntry[] = [];
  private executedToolSummaries: string[] = [];

  setContext(ctx: ExtensionContext | undefined): void {
    this.ctx = ctx;
  }

  get context(): ExtensionContext | undefined {
    return this.ctx;
  }

  setStatus(label: string | undefined): void {
    if (!this.ctx?.hasUI) return;
    try {
      this.ctx.ui.setStatus(STATUS_KEY, label);
    } catch {
      // UI may be detached during shutdown.
    }
  }

  beginTurn(): void {
    this.tools.clear();
    this.planEntries = [];
    this.executedToolSummaries = [];
    this.setWorkingMessage(THINKING_MESSAGE);
  }

  onToolCall(params: {
    toolCallId: string;
    title?: string;
    kind?: string;
    status?: string;
    locations?: AcpToolLocation[];
  }): void {
    const existing = this.tools.get(params.toolCallId);
    const rawTitle = params.title || existing?.title || params.kind || "tool";
    const title = cleanText(redactSecrets(rawTitle), 80) ?? rawTitle;
    const status = params.status || existing?.status || "in_progress";
    const location = formatLocation(params.locations) ?? existing?.location;
    this.tools.set(params.toolCallId, {
      id: params.toolCallId,
      title,
      kind: params.kind ?? existing?.kind,
      status,
      location,
    });
    if (!existing) {
      this.executedToolSummaries.push(location ? `${title} (${location})` : title);
      if (this.executedToolSummaries.length > 20) {
        this.executedToolSummaries.shift();
      }
    }
    this.renderWidget();
  }

  removeToolCall(toolCallId: string): void {
    if (!this.tools.delete(toolCallId)) return;
    this.renderWidget();
    if (this.tools.size === 0) this.setWorkingMessage(THINKING_MESSAGE);
  }

  onPlan(entries: Array<{ content: string; status?: string }> | undefined): void {
    if (!entries) return;
    this.planEntries = entries.slice(0, MAX_VISIBLE_PLAN).map((entry) => ({
      content: cleanText(redactSecrets(entry.content), 90) ?? entry.content,
      status: entry.status || "pending",
    }));
    this.renderWidget();
  }

  getExecutedToolsSummary(): string | undefined {
    if (this.executedToolSummaries.length === 0) return undefined;
    return this.executedToolSummaries.join(", ");
  }

  clearTurn(): void {
    this.tools.clear();
    this.planEntries = [];
    if (!this.ctx?.hasUI) return;
    try {
      this.ctx.ui.setWidget(WIDGET_KEY, undefined);
      this.ctx.ui.setWorkingMessage();
    } catch {
      // ignore
    }
  }

  async requestPermission(
    params: AcpRequestPermissionParams,
    options: { autoApprove: boolean; signal?: AbortSignal },
  ): Promise<AcpRequestPermissionResult> {
    const choices = params.options ?? [];
    if (choices.length === 0) {
      return { outcome: { outcome: "cancelled" } };
    }

    if (options.autoApprove) {
      const picked = pickAutoApproveOption(choices);
      return picked
        ? { outcome: { outcome: "selected", optionId: picked.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    if (!this.ctx?.hasUI) {
      return { outcome: { outcome: "cancelled" } };
    }

    const rawToolTitle =
      params.toolCall?.title ||
      params.toolCall?.name ||
      params.toolCall?.kind ||
      "Antigravity action";
    const toolTitle = cleanText(redactSecrets(rawToolTitle), 80) ?? rawToolTitle;
    const loc = formatLocation(params.toolCall?.locations);
    const inputPreview = summarizeInput(params.toolCall?.rawInput ?? params.toolCall?.args);
    const detailParts = [loc, inputPreview].filter(Boolean);
    const header =
      detailParts.length > 0
        ? `Antigravity ACP permission: ${toolTitle} — ${detailParts.join(" | ")}`
        : `Antigravity ACP permission: ${toolTitle}`;

    const labels = choices.map((choice) => choice.name || choice.optionId);
    try {
      const selected = await this.ctx.ui.select(header, labels, { signal: options.signal });
      if (!selected) {
        return { outcome: { outcome: "cancelled" } };
      }
      const index = labels.indexOf(selected);
      const match = index >= 0 ? choices[index] : choices.find((c) => c.optionId === selected);
      if (!match) {
        return { outcome: { outcome: "cancelled" } };
      }
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    } catch {
      return { outcome: { outcome: "cancelled" } };
    }
  }

  private setWorkingMessage(message: string): void {
    if (!this.ctx?.hasUI) return;
    try {
      this.ctx.ui.setWorkingMessage(message);
    } catch {
      // UI may be detached during shutdown.
    }
  }

  private renderWidget(): void {
    if (!this.ctx?.hasUI) return;
    const lines: string[] = [];

    if (this.planEntries.length > 0) {
      lines.push("Antigravity ACP plan:");
      for (const entry of this.planEntries) {
        lines.push(`  ${statusIcon(entry.status)} ${entry.content}`);
      }
    }

    const toolList = [...this.tools.values()].slice(-MAX_VISIBLE_TOOLS);
    if (toolList.length > 0) {
      const active = toolList.find(
        (t) => t.status === "in_progress" || t.status === "running" || t.status === "pending",
      );
      try {
        this.ctx.ui.setWorkingMessage(
          active ? `Antigravity ACP: ${active.title}` : "Antigravity ACP working…",
        );
      } catch {
        // ignore
      }
      lines.push("Antigravity ACP tools:");
      for (const tool of toolList) {
        const loc = tool.location ? ` (${tool.location})` : "";
        lines.push(`  ${statusIcon(tool.status)} ${tool.title}${loc}`);
      }
    }

    try {
      this.ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined, {
        placement: "aboveEditor",
      });
    } catch {
      // ignore
    }
  }
}

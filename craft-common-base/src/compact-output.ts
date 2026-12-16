export const DEFAULT_MAX_IMPACT_ITEMS = 15;
export const HARD_MAX_IMPACT_ITEMS = 20;
export const DEFAULT_MAX_OUTPUT_LINES = 150;

export interface BoundedListItem {
  readonly path: string;
  readonly line: string;
}

export interface BoundedListOptions {
  readonly maxItems?: number;
  readonly dirDepth?: number;
}

export interface BoundedListResult {
  readonly lines: readonly string[];
  readonly total: number;
  readonly truncated: boolean;
  readonly summary: string | null;
}

/** Format one high-density single-line pipe-delimited record for CLI outputs. */
export function formatPipeLine(location: string, kind: string, detail: string): string {
  const cleanDetail = detail.replace(/\s+/gu, " ").trim();
  return `${location.trim()} | ${kind.trim()} | ${cleanDetail}`;
}

function directoryBucket(filePath: string, depth: number): string {
  const normalized = filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 1) return "./";
  const dirParts = parts.slice(0, Math.min(depth, parts.length - 1));
  return `${dirParts.join("/")}/`;
}

/**
 * Enforce hard item truncation (15-20 items) and emit a directory-aggregated count
 * summary when truncated so large impact queries never blow up model context.
 */
export function formatBoundedList(items: readonly BoundedListItem[], options: BoundedListOptions = {}): BoundedListResult {
  const rawMax = options.maxItems ?? DEFAULT_MAX_IMPACT_ITEMS;
  const maxItems = Math.max(1, Math.min(HARD_MAX_IMPACT_ITEMS, rawMax));
  const dirDepth = Math.max(1, options.dirDepth ?? 1);
  if (items.length <= maxItems) {
    return { lines: items.map(item => item.line), total: items.length, truncated: false, summary: null };
  }
  const counts = new Map<string, number>();
  for (const item of items) {
    const bucket = directoryBucket(item.path, dirDepth);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([dir, count]) => `${dir} (${count})`)
    .join(", ");
  const summary = `共 ${items.length} 处：${breakdown}`;
  return {
    lines: [...items.slice(0, maxItems).map(item => item.line), summary],
    total: items.length,
    truncated: true,
    summary,
  };
}

/** Format a single-line PASS summary with zero redundant noise. */
export function formatVerifyPass(summary: string, durationMs: number): string {
  const secs = (Math.max(0, durationMs) / 1000).toFixed(durationMs < 10_000 ? 2 : 1);
  return `PASS | ${summary.trim()} (${secs}s)`;
}

/** Format the pointer line to the preserved raw log file after dehydration. */
export function formatFullLogPointer(logPath: string, totalLines: number): string {
  return `full_log: ${logPath} (${totalLines} lines)`;
}

/** Enforce hard line ceiling on any CLI text output. */
export function capOutputLines(lines: readonly string[], maxLines = DEFAULT_MAX_OUTPUT_LINES): string[] {
  const limit = Math.max(1, maxLines);
  if (lines.length <= limit) return [...lines];
  const kept = lines.slice(0, Math.max(1, limit - 1));
  kept.push(`... truncated ${lines.length - kept.length} lines (limit ${limit})`);
  return kept;
}

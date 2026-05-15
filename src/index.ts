/**
 * sitemap-healthcheck — fetch a sitemap index, walk each child sitemap, and
 * validate URL counts, freshness, and HTTP status against a config.
 *
 * Designed for CI. Returns rich results; never throws on HTTP/network errors.
 */

export type SitemapStatus = "healthy" | "warning" | "critical";

export interface SitemapRule {
  /** Regex matched against the child sitemap URL (last path segment). */
  match: string | RegExp;
  /** Minimum acceptable URL count. */
  minUrls?: number;
  /** Maximum age in days based on `Last-Modified` header. */
  maxAgeDays?: number;
  /** When true, treat missing/404 as warning instead of critical. */
  optional?: boolean;
}

export interface HealthcheckConfig {
  /** Sitemap index URL (e.g. https://example.com/sitemap.xml). */
  indexUrl: string;
  /** Minimum number of child sitemaps in the index. */
  minSitemapsInIndex?: number;
  /** Per-sitemap rules. The first matching rule wins. */
  rules?: SitemapRule[];
  /** Global default applied when no rule matches. */
  defaultMinUrls?: number;
  /** Default freshness max age (days) when no rule matches. */
  defaultMaxAgeDays?: number;
  /** Parallel fetch limit. Defaults to 10. */
  concurrency?: number;
  /** Override `fetch` (for tests). */
  fetch?: typeof fetch;
}

export interface SitemapResult {
  name: string;
  url: string;
  status: SitemapStatus;
  urlCount: number;
  expectedMin?: number;
  ageDays?: number;
  lastModified?: string;
  reason?: string;
  httpStatus?: number;
}

export interface HealthcheckReport {
  indexUrl: string;
  index: { status: SitemapStatus; sitemapCount: number; reason?: string; httpStatus?: number };
  sitemaps: SitemapResult[];
  totals: { healthy: number; warning: number; critical: number; totalUrls: number };
  /** Exit code: 0 healthy, 1 warnings, 2 critical. */
  exitCode: 0 | 1 | 2;
}

function lastSegment(url: string): string {
  const u = url.split("?")[0] ?? url;
  return u.split("/").pop() ?? url;
}

function matches(rule: SitemapRule["match"], target: string): boolean {
  if (rule instanceof RegExp) return rule.test(target);
  if (typeof rule === "string") {
    try {
      return new RegExp(rule).test(target);
    } catch {
      return target.includes(rule);
    }
  }
  return false;
}

function extractTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}>([^<]+)</${tag}>`, "g");
  return Array.from(xml.matchAll(re)).map((m) => m[1] ?? "");
}

function ageDays(lastModified: string | undefined): number | undefined {
  if (!lastModified) return undefined;
  const t = Date.parse(lastModified);
  if (Number.isNaN(t)) return undefined;
  return Math.floor((Date.now() - t) / (24 * 60 * 60 * 1000));
}

async function fetchText(
  url: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; text: string; status: number; headers: Headers }> {
  try {
    const res = await fetchImpl(url);
    const text = res.ok ? await res.text() : "";
    return { ok: res.ok, text, status: res.status, headers: res.headers };
  } catch {
    return { ok: false, text: "", status: 0, headers: new Headers() };
  }
}

async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function runHealthcheck(config: HealthcheckConfig): Promise<HealthcheckReport> {
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const concurrency = config.concurrency ?? 10;
  const rules = config.rules ?? [];

  // 1. Fetch index.
  const indexRes = await fetchText(config.indexUrl, fetchImpl);
  if (!indexRes.ok) {
    return {
      indexUrl: config.indexUrl,
      index: {
        status: "critical",
        sitemapCount: 0,
        reason: indexRes.status ? `HTTP ${indexRes.status}` : "network error",
        httpStatus: indexRes.status,
      },
      sitemaps: [],
      totals: { healthy: 0, warning: 0, critical: 1, totalUrls: 0 },
      exitCode: 2,
    };
  }

  const childUrls = extractTags(indexRes.text, "loc");
  const minSitemaps = config.minSitemapsInIndex ?? 1;
  const indexStatus: SitemapStatus =
    childUrls.length === 0 ? "critical" : childUrls.length < minSitemaps ? "warning" : "healthy";

  // 2. Fetch each child sitemap.
  const results = await pool(childUrls, concurrency, async (url): Promise<SitemapResult> => {
    const name = lastSegment(url);
    const rule = rules.find((r) => matches(r.match, name) || matches(r.match, url));
    const expectedMin = rule?.minUrls ?? config.defaultMinUrls;
    const maxAge = rule?.maxAgeDays ?? config.defaultMaxAgeDays;

    const res = await fetchText(url, fetchImpl);
    if (!res.ok) {
      const status: SitemapStatus = rule?.optional ? "warning" : "critical";
      return {
        name,
        url,
        status,
        urlCount: 0,
        ...(expectedMin !== undefined ? { expectedMin } : {}),
        reason: res.status ? `HTTP ${res.status}` : "network error",
        httpStatus: res.status,
      };
    }
    const urlCount = extractTags(res.text, "loc").length;
    const lastModified = res.headers.get("last-modified") ?? undefined;
    const age = ageDays(lastModified);

    let status: SitemapStatus = "healthy";
    let reason: string | undefined;
    if (urlCount === 0) {
      status = "critical";
      reason = "empty sitemap";
    } else if (expectedMin !== undefined && urlCount < expectedMin) {
      status = "warning";
      reason = `below minimum (${urlCount} < ${expectedMin})`;
    } else if (maxAge !== undefined && age !== undefined && age > maxAge) {
      status = "warning";
      reason = `stale (${age}d > ${maxAge}d)`;
    }

    return {
      name,
      url,
      status,
      urlCount,
      ...(expectedMin !== undefined ? { expectedMin } : {}),
      ...(age !== undefined ? { ageDays: age } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(reason ? { reason } : {}),
      httpStatus: res.status,
    };
  });

  const healthy = results.filter((r) => r.status === "healthy").length;
  const warning = results.filter((r) => r.status === "warning").length;
  const critical = results.filter((r) => r.status === "critical").length;
  const totalUrls = results.reduce((s, r) => s + r.urlCount, 0);

  const exitCode: 0 | 1 | 2 =
    critical > 0 || indexStatus === "critical" ? 2 : warning > 0 || indexStatus === "warning" ? 1 : 0;

  return {
    indexUrl: config.indexUrl,
    index: { status: indexStatus, sitemapCount: childUrls.length },
    sitemaps: results,
    totals: { healthy, warning, critical, totalUrls },
    exitCode,
  };
}

/** Pretty-print a report to the console. Returns the same report unchanged. */
export function printReport(report: HealthcheckReport): HealthcheckReport {
  const icon = (s: SitemapStatus): string =>
    s === "healthy" ? "OK " : s === "warning" ? "WARN" : "FAIL";

  console.log(`\nSitemap healthcheck for ${report.indexUrl}\n`);
  console.log(
    `[${icon(report.index.status)}] index — ${report.index.sitemapCount} sitemaps` +
      (report.index.reason ? ` (${report.index.reason})` : ""),
  );
  for (const r of report.sitemaps) {
    const detail = r.reason ?? `${r.urlCount} URLs`;
    console.log(`[${icon(r.status)}] ${r.name} — ${detail}`);
  }
  console.log(
    `\nTotals: ${report.totals.healthy} healthy, ${report.totals.warning} warning, ${report.totals.critical} critical, ${report.totals.totalUrls.toLocaleString()} URLs`,
  );
  console.log(
    report.exitCode === 0
      ? "Result: PASS\n"
      : report.exitCode === 1
        ? "Result: PASS WITH WARNINGS\n"
        : "Result: FAIL\n",
  );
  return report;
}

/** Emit GitHub Actions annotations (`::warning::`, `::error::`). */
export function emitGitHubAnnotations(report: HealthcheckReport): void {
  if (report.index.status !== "healthy") {
    const level = report.index.status === "critical" ? "error" : "warning";
    console.log(`::${level}::Sitemap index: ${report.index.reason ?? report.index.status}`);
  }
  for (const r of report.sitemaps) {
    if (r.status === "healthy") continue;
    const level = r.status === "critical" ? "error" : "warning";
    console.log(`::${level}::${r.name}: ${r.reason ?? r.status}`);
  }
}

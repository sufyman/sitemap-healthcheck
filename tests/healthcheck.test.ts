import { describe, expect, it, vi } from "vitest";

import { runHealthcheck } from "../src/index.js";

function makeFetch(map: Record<string, { status?: number; body?: string; headers?: Record<string, string> }>) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = url.toString();
    const entry = map[u];
    if (!entry) return new Response("", { status: 404 });
    return new Response(entry.body ?? "", {
      status: entry.status ?? 200,
      headers: entry.headers,
    });
  }) as unknown as typeof fetch;
}

const indexBody = `<?xml version="1.0"?><sitemapindex>
  <sitemap><loc>https://e.com/a.xml</loc></sitemap>
  <sitemap><loc>https://e.com/b.xml</loc></sitemap>
</sitemapindex>`;

describe("runHealthcheck", () => {
  it("reports healthy when all good", async () => {
    const fetch = makeFetch({
      "https://e.com/sitemap.xml": { body: indexBody },
      "https://e.com/a.xml": { body: "<urlset><url><loc>x</loc></url></urlset>" },
      "https://e.com/b.xml": { body: "<urlset><url><loc>x</loc></url></urlset>" },
    });
    const r = await runHealthcheck({ indexUrl: "https://e.com/sitemap.xml", fetch });
    expect(r.exitCode).toBe(0);
    expect(r.totals.healthy).toBe(2);
  });

  it("flags empty sitemap as critical", async () => {
    const fetch = makeFetch({
      "https://e.com/sitemap.xml": { body: indexBody },
      "https://e.com/a.xml": { body: "<urlset></urlset>" },
      "https://e.com/b.xml": { body: "<urlset><url><loc>x</loc></url></urlset>" },
    });
    const r = await runHealthcheck({ indexUrl: "https://e.com/sitemap.xml", fetch });
    expect(r.exitCode).toBe(2);
    expect(r.totals.critical).toBe(1);
  });

  it("flags low URL count via rule", async () => {
    const fetch = makeFetch({
      "https://e.com/sitemap.xml": { body: indexBody },
      "https://e.com/a.xml": { body: "<urlset><url><loc>x</loc></url></urlset>" },
      "https://e.com/b.xml": { body: "<urlset><url><loc>x</loc></url></urlset>" },
    });
    const r = await runHealthcheck({
      indexUrl: "https://e.com/sitemap.xml",
      rules: [{ match: "a.xml", minUrls: 100 }],
      fetch,
    });
    expect(r.exitCode).toBe(1);
    expect(r.totals.warning).toBe(1);
  });

  it("returns critical when index is unreachable", async () => {
    const fetch = makeFetch({});
    const r = await runHealthcheck({ indexUrl: "https://nope.example.com/sitemap.xml", fetch });
    expect(r.exitCode).toBe(2);
    expect(r.index.status).toBe("critical");
  });
});

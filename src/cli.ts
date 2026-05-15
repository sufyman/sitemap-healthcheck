#!/usr/bin/env node
import { readFileSync } from "node:fs";

import { emitGitHubAnnotations, printReport, runHealthcheck, type HealthcheckConfig } from "./index.js";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function main(): Promise<void> {
  if (hasFlag("--help") || hasFlag("-h")) {
    console.log(`
sitemap-healthcheck — validate a sitemap index and its children

Usage:
  sitemap-healthcheck --url https://example.com/sitemap.xml [--config rules.json] [--json] [--github]

Options:
  --url       Sitemap index URL (required)
  --config    JSON config file with rules and defaults
  --json      Emit a JSON report to stdout (suppresses pretty output)
  --github    Emit ::warning:: / ::error:: annotations for GitHub Actions

Exit codes:
  0  all healthy
  1  warnings only
  2  one or more critical issues
`);
    process.exit(0);
  }

  const url = arg("--url");
  if (!url) {
    console.error("error: --url is required");
    process.exit(2);
  }

  const configPath = arg("--config");
  const fileConfig: Partial<HealthcheckConfig> = configPath
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : {};

  const report = await runHealthcheck({ ...fileConfig, indexUrl: url });

  if (hasFlag("--json")) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    printReport(report);
  }
  if (hasFlag("--github")) emitGitHubAnnotations(report);

  process.exit(report.exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});

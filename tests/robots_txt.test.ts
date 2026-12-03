import child_process from "child_process";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import type { ErrorWithStatus } from "./utils";

const DOCKER_HOST_NAME = process.env.DOCKER_HOST_NAME || "host.docker.internal";

type JsonLogEntry = {
  logLevel?: string;
  context?: string;
  message?: string;
  details?: Record<string, unknown>;
};

type SkippedPageEntry = {
  format?: string;
  url?: string;
  seedUrl?: string;
  depth?: number;
  seed?: boolean;
  reason?: string;
};

function parseJsonLogs(output: string): JsonLogEntry[] {
  const entries: JsonLogEntry[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      entries.push(JSON.parse(trimmed) as JsonLogEntry);
    } catch {
      // ignore non-JSON lines from Docker or child processes
    }
  }
  return entries;
}

function readSkippedPages(collection: string): SkippedPageEntry[] {
  const skippedFile = path.join(
    "test-crawls",
    "collections",
    collection,
    "reports",
    "skippedPages.jsonl",
  );
  const content = fs.readFileSync(skippedFile, "utf-8").trim();
  const entries: SkippedPageEntry[] = [];
  for (const line of content.split("\n")) {
    const parsed = JSON.parse(line) as SkippedPageEntry;
    if (!parsed.format) {
      entries.push(parsed);
    }
  }
  return entries;
}

function runDockerCrawl(
  collection: string,
  args: string,
): { status: number; output: string } {
  const testCrawlsDir = path.resolve("test-crawls");
  fs.mkdirSync(testCrawlsDir, { recursive: true });
  fs.rmSync(path.join(testCrawlsDir, "collections", collection), {
    recursive: true,
    force: true,
  });

  let status = 0;
  let output = "";
  try {
    output = child_process.execSync(
      `docker run --rm -v "${testCrawlsDir}:/crawls" webrecorder/browsertrix-crawler crawl ${args}`,
      { encoding: "utf-8", stdio: "pipe" },
    );
  } catch (e) {
    const err = e as ErrorWithStatus & {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    status = err.status ?? 1;
    output = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
  }
  return { status, output };
}

test("test robots.txt is fetched and cached", async () => {
  const res = child_process.execSync(
    "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --url https://specs.webrecorder.net/ --url https://webrecorder.net/ --scopeType page --useRobots --logging debug",
  );

  const log = res.toString();

  // robots.txt not found
  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Fetching robots.txt","details":{"url":"https://specs.webrecorder.net/robots.txt"}}',
    ) > 0,
  ).toBe(true);

  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Robots.txt invalid, storing empty value","details":{"url":"https://specs.webrecorder.net/robots.txt","status":404}}',
    ) > 0,
  ).toBe(true);

  // robots.txt found and cached
  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Fetching robots.txt","details":{"url":"https://webrecorder.net/robots.txt"}}',
    ) > 0,
  ).toBe(true);

  expect(
    log.indexOf(
      '"logLevel":"debug","context":"robots","message":"Caching robots.txt body","details":{"url":"https://webrecorder.net/robots.txt"}}',
    ) > 0,
  ).toBe(true);
});

describe("robots.txt seed and link error logging", () => {
  let server: http.Server;
  let testHost = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      if (reqPath === "/robots.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(
          "User-agent: *\nDisallow: /disallowed-seed\nDisallow: /disallowed-link\n",
        );
        return;
      }
      if (reqPath === "/allowed") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          '<html><body><h1>Allowed</h1><a href="/disallowed-link">Blocked</a></body></html>',
        );
        return;
      }
      if (reqPath === "/disallowed-seed" || reqPath === "/disallowed-link") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body>Disallowed</body></html>");
        return;
      }
      if (reqPath === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "0.0.0.0", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    testHost = `http://${DOCKER_HOST_NAME}:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  test("logs error and writes skippedPages.jsonl when seed URL is disallowed by robots.txt", () => {
    const seedUrl = `${testHost}/disallowed-seed`;
    const collection = "robots-disallowed-seed";

    const { status, output } = runDockerCrawl(
      collection,
      `--url ${seedUrl} --scopeType page --robots --collection ${collection}`,
    );

    expect(status).toBe(1);

    const logs = parseJsonLogs(output);
    expect(
      logs.some(
        (entry) =>
          entry.logLevel === "error" &&
          entry.context === "robots" &&
          entry.message?.includes("robots.txt") &&
          entry.details?.url === seedUrl,
      ),
    ).toBe(true);

    expect(
      logs.some(
        (entry) =>
          entry.logLevel === "error" &&
          entry.context === "general" &&
          entry.message === "Crawl finished with no pages crawled",
      ),
    ).toBe(true);

    const skippedPages = readSkippedPages(collection);
    expect(
      skippedPages.some(
        (entry) =>
          entry.url === seedUrl &&
          entry.seed === true &&
          entry.reason === "robotsTxt",
      ),
    ).toBe(true);
  });

  test("does not log error for non-seed link disallowed by robots.txt", () => {
    const seedUrl = `${testHost}/allowed`;
    const disallowedLinkUrl = `${testHost}/disallowed-link`;
    const collection = "robots-disallowed-link";

    const { status, output } = runDockerCrawl(
      collection,
      `--url ${seedUrl} --scopeType host --robots --logging debug --collection ${collection}`,
    );

    expect(status).toBe(0);

    const logs = parseJsonLogs(output);
    expect(logs.filter((entry) => entry.logLevel === "error")).toEqual([]);
    expect(
      logs.some(
        (entry) =>
          entry.logLevel === "debug" &&
          entry.context === "links" &&
          entry.message === "Page URL not queued, disallowed by robots.txt" &&
          entry.details?.url === disallowedLinkUrl,
      ),
    ).toBe(true);

    const skippedPages = readSkippedPages(collection);
    expect(
      skippedPages.some(
        (entry) =>
          entry.url === disallowedLinkUrl &&
          entry.seed === false &&
          entry.reason === "robotsTxt",
      ),
    ).toBe(true);
  });

  test("logs error for disallowed seed while crawling remaining allowed seed with exit code 0", () => {
    const disallowedSeedUrl = `${testHost}/disallowed-seed`;
    const allowedSeedUrl = `${testHost}/allowed`;
    const collection = "robots-mixed-seeds";

    const { status, output } = runDockerCrawl(
      collection,
      `--url ${disallowedSeedUrl} --url ${allowedSeedUrl} --scopeType page --robots --collection ${collection}`,
    );

    expect(status).toBe(0);

    const logs = parseJsonLogs(output);
    expect(
      logs.some(
        (entry) =>
          entry.logLevel === "error" &&
          entry.context === "robots" &&
          entry.message?.includes("robots.txt") &&
          entry.details?.url === disallowedSeedUrl,
      ),
    ).toBe(true);

    expect(
      logs.some(
        (entry) => entry.message === "Crawl finished with no pages crawled",
      ),
    ).toBe(false);

    const skippedPages = readSkippedPages(collection);
    expect(
      skippedPages.some(
        (entry) =>
          entry.url === disallowedSeedUrl &&
          entry.seed === true &&
          entry.reason === "robotsTxt",
      ),
    ).toBe(true);

    const pagesContent = fs.readFileSync(
      path.join(
        "test-crawls",
        "collections",
        collection,
        "pages",
        "pages.jsonl",
      ),
      "utf-8",
    );
    expect(pagesContent).toContain(allowedSeedUrl);
  });
});

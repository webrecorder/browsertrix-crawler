import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { jest } from "@jest/globals";

import { Crawler } from "../src/crawler.js";
import { CrawlerArgs, parseArgs } from "../src/util/argParser.js";
import { ExitCodes, SkippedReason } from "../src/util/constants.js";
import { logger } from "../src/util/logger.js";
import { setRobotsConfig } from "../src/util/robots.js";
import { ScopedSeed } from "../src/util/seeds.js";
import { QueueState, RedisCrawlState } from "../src/util/state.js";

type JsonLogEntry = {
  logLevel: string;
  context: string;
  message: string;
  details: Record<string, unknown>;
};

type SkippedPageEntry = {
  format?: string;
  url?: string;
  seedUrl?: string;
  depth?: number;
  seed?: boolean;
  reason?: string;
};

type MockStateCounts = {
  done?: number;
  queueSize?: number;
  pending?: number;
  excluded?: number;
  failed?: number;
  stopped?: boolean;
  canceled?: boolean;
};

class TestCrawler extends Crawler {
  private readonly testArgs: CrawlerArgs;

  constructor(argv: string[]) {
    // Store args via overridden parseArgs without touching process.argv
    super();
    this.testArgs = parseArgs(argv) as CrawlerArgs;
    this.params = this.testArgs;
    this.collDir = path.join(
      this.params.cwd,
      "collections",
      this.params.collection,
    );
    this.pagesDir = path.join(this.collDir, "pages");
    this.reportsDir = path.join(this.collDir, "reports");
    this.skippedPagesFile = path.join(this.reportsDir, "skippedPages.jsonl");
    logger.setDebugLogging(this.params.logging.includes("debug"));
  }

  protected parseArgs() {
    return parseArgs([
      "node",
      "crawler",
      "--url",
      "https://example.com/",
    ]) as CrawlerArgs;
  }

  async runInitialSeeds() {
    await this._addInitialSeeds(null);
  }
}

function createMockCrawlState(counts: MockStateCounts = {}) {
  const robotsCache = new Map<string, string>();
  const state = {
    done: counts.done ?? 0,
    queueSize: counts.queueSize ?? 0,
    pending: counts.pending ?? 0,
    excluded: counts.excluded ?? 0,
    failed: counts.failed ?? 0,
    stopped: counts.stopped ?? false,
    canceled: counts.canceled ?? false,
  };

  const addToQueue = jest.fn(async () => QueueState.ADDED);
  const markExcluded = jest.fn(async () => {
    state.excluded++;
  });

  const mock = {
    getCachedRobots: jest.fn(
      async (robotsUrl: string) => robotsCache.get(robotsUrl) ?? null,
    ),
    setCachedRobots: jest.fn(async (robotsUrl: string, body: string) => {
      robotsCache.set(robotsUrl, body);
    }),
    addToQueue,
    markExcluded,
    numDone: jest.fn(async () => state.done),
    queueSize: jest.fn(async () => state.queueSize),
    numPending: jest.fn(async () => state.pending),
    numExcluded: jest.fn(async () => state.excluded),
    numFailed: jest.fn(async () => state.failed),
    isCrawlStopped: jest.fn(async () => state.stopped),
    isCrawlCanceled: jest.fn(async () => state.canceled),
    isFinished: jest.fn(
      async () =>
        state.queueSize === 0 && state.done > 0 && state.pending === 0,
    ),
    isFailed: jest.fn(
      async () =>
        state.done === 0 &&
        state.queueSize === 0 &&
        state.pending === 0 &&
        (state.excluded > 0 || state.failed > 0),
    ),
  };

  return {
    state,
    addToQueue,
    markExcluded,
    crawlState: mock as unknown as RedisCrawlState,
  };
}

function makeSeed(url: string) {
  return new ScopedSeed({
    url,
    scopeType: "host",
    include: [],
    exclude: [],
  });
}

function readSkippedEntries(filePath: string): SkippedPageEntry[] {
  const lines = fs.readFileSync(filePath, "utf-8").trim().split("\n");
  return lines
    .map((line) => JSON.parse(line) as SkippedPageEntry)
    .filter((entry) => !entry.format);
}

describe("robots.txt seed error logging (local Jest unit verification)", () => {
  const prevGeometry = process.env.GEOMETRY;
  let server: http.Server;
  let baseUrl = "";
  let tmpDir = "";
  let capturedLogs: JsonLogEntry[] = [];
  let logSpy: ReturnType<typeof jest.spyOn>;

  beforeAll(async () => {
    process.env.GEOMETRY = process.env.GEOMETRY || "1360x1020x16";

    server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      if (reqPath === "/robots.txt") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(
          "User-agent: *\nDisallow: /disallowed-seed\nDisallow: /disallowed-link\n",
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><body>ok</body></html>");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (prevGeometry === undefined) {
      delete process.env.GEOMETRY;
    } else {
      process.env.GEOMETRY = prevGeometry;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "btrix-robots-unit-"));
    capturedLogs = [];
    logSpy = jest.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      if (typeof msg === "string") {
        try {
          capturedLogs.push(JSON.parse(msg) as JsonLogEntry);
        } catch {
          // ignore non-JSON log
        }
      }
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    logger.setDebugLogging(false);
    logger.setLogLevel([]);
    logger.setContext([]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("logs error with context robots and skippedPages seed=true when seed is disallowed", async () => {
    const seedUrl = `${baseUrl}/disallowed-seed`;
    const crawler = new TestCrawler([
      "node",
      "crawler",
      "--cwd",
      tmpDir,
      "--collection",
      "unit-disallowed-seed",
      "--robots",
      "--url",
      seedUrl,
    ]);
    const { addToQueue, markExcluded, crawlState } = createMockCrawlState();
    crawler.crawlState = crawlState;
    crawler.seeds = [makeSeed(seedUrl)];
    crawler.numOriginalSeeds = 1;
    setRobotsConfig(crawler.headers, crawlState);
    crawler.skippedPagesFH = await crawler.initPages(
      crawler.skippedPagesFile,
      "Skipped Pages",
      true,
    );

    await crawler.runInitialSeeds();
    const finalState = await crawler.getFinalCrawlState();
    await crawler.closePages();

    expect(addToQueue).not.toHaveBeenCalled();
    expect(markExcluded).not.toHaveBeenCalled();

    expect(
      capturedLogs.some(
        (entry) =>
          entry.logLevel === "error" &&
          entry.context === "robots" &&
          entry.message === "Seed URL not queued, disallowed by robots.txt" &&
          entry.details.url === seedUrl,
      ),
    ).toBe(true);

    expect(
      capturedLogs.some(
        (entry) =>
          entry.logLevel === "error" &&
          entry.context === "general" &&
          entry.message === "Crawl finished with no pages crawled",
      ),
    ).toBe(true);

    expect(finalState).toEqual([ExitCodes.GenericError, "interrupted"]);

    const skipped = readSkippedEntries(crawler.skippedPagesFile);
    expect(skipped).toEqual([
      expect.objectContaining({
        url: seedUrl,
        seedUrl,
        depth: 0,
        seed: true,
        reason: SkippedReason.RobotsTxt,
      }),
    ]);
  });

  test("logs only debug (no error) when non-seed link is disallowed by robots.txt", async () => {
    const seedUrl = `${baseUrl}/allowed`;
    const disallowedLink = `${baseUrl}/disallowed-link`;
    const crawler = new TestCrawler([
      "node",
      "crawler",
      "--cwd",
      tmpDir,
      "--collection",
      "unit-disallowed-link",
      "--robots",
      "--logging",
      "debug",
      "--url",
      seedUrl,
    ]);
    const { addToQueue, markExcluded, crawlState } = createMockCrawlState();
    crawler.crawlState = crawlState;
    crawler.seeds = [makeSeed(seedUrl)];
    crawler.numOriginalSeeds = 1;
    setRobotsConfig(crawler.headers, crawlState);
    crawler.skippedPagesFH = await crawler.initPages(
      crawler.skippedPagesFile,
      "Skipped Pages",
      true,
    );

    await crawler.queueInScopeUrls({
      seedId: 0,
      urls: [disallowedLink],
      depth: 0,
      extraHops: 0,
    });
    await crawler.closePages();

    expect(addToQueue).not.toHaveBeenCalled();
    expect(markExcluded).not.toHaveBeenCalled();
    expect(capturedLogs.filter((e) => e.logLevel === "error")).toEqual([]);
    expect(
      capturedLogs.some(
        (entry) =>
          entry.logLevel === "debug" &&
          entry.context === "links" &&
          entry.message === "Page URL not queued, disallowed by robots.txt" &&
          entry.details.url === disallowedLink,
      ),
    ).toBe(true);

    const skipped = readSkippedEntries(crawler.skippedPagesFile);
    expect(skipped).toEqual([
      expect.objectContaining({
        url: disallowedLink,
        seedUrl,
        depth: 1,
        seed: false,
        reason: SkippedReason.RobotsTxt,
      }),
    ]);
  });

  test("logs error for disallowed seed while queuing allowed seed and returning ExitCodes.Success", async () => {
    const disallowedSeed = `${baseUrl}/disallowed-seed`;
    const allowedSeed = `${baseUrl}/allowed`;
    const crawler = new TestCrawler([
      "node",
      "crawler",
      "--cwd",
      tmpDir,
      "--collection",
      "unit-mixed-seeds",
      "--robots",
      "--url",
      disallowedSeed,
      "--url",
      allowedSeed,
    ]);
    const { state, addToQueue, crawlState } = createMockCrawlState();
    crawler.crawlState = crawlState;
    crawler.seeds = [makeSeed(disallowedSeed), makeSeed(allowedSeed)];
    crawler.numOriginalSeeds = 2;
    setRobotsConfig(crawler.headers, crawlState);
    crawler.skippedPagesFH = await crawler.initPages(
      crawler.skippedPagesFile,
      "Skipped Pages",
      true,
    );

    await crawler.runInitialSeeds();
    state.done = 1;
    const finalState = await crawler.getFinalCrawlState();
    await crawler.closePages();

    expect(addToQueue).toHaveBeenCalledTimes(1);
    expect(addToQueue).toHaveBeenCalledWith(
      expect.objectContaining({ url: allowedSeed, seedId: 1, depth: 0 }),
      0,
    );
    expect(
      capturedLogs.some(
        (entry) =>
          entry.logLevel === "error" &&
          entry.context === "robots" &&
          entry.message === "Seed URL not queued, disallowed by robots.txt" &&
          entry.details.url === disallowedSeed,
      ),
    ).toBe(true);
    expect(
      capturedLogs.some(
        (entry) => entry.message === "Crawl finished with no pages crawled",
      ),
    ).toBe(false);
    expect(finalState).toEqual([ExitCodes.Success, "done"]);

    const skipped = readSkippedEntries(crawler.skippedPagesFile);
    expect(skipped).toEqual([
      expect.objectContaining({
        url: disallowedSeed,
        seed: true,
        reason: SkippedReason.RobotsTxt,
      }),
    ]);
  });

  test("does not trigger seed error log when depth=0 is queued without isSeed=true (ReplayCrawler safety)", async () => {
    const disallowedSeed = `${baseUrl}/disallowed-seed`;
    const crawler = new TestCrawler([
      "node",
      "crawler",
      "--cwd",
      tmpDir,
      "--collection",
      "unit-replay-depth0",
      "--robots",
      "--logging",
      "debug",
      "--url",
      disallowedSeed,
    ]);
    const { crawlState } = createMockCrawlState();
    crawler.crawlState = crawlState;
    crawler.seeds = [makeSeed(disallowedSeed)];
    crawler.numOriginalSeeds = 1;
    setRobotsConfig(crawler.headers, crawlState);
    crawler.skippedPagesFH = await crawler.initPages(
      crawler.skippedPagesFile,
      "Skipped Pages",
      true,
    );

    const queued = await crawler.queueUrl({
      seedId: 0,
      url: disallowedSeed,
      depth: 0,
      extraHops: 0,
    });
    await crawler.closePages();

    expect(queued).toBe(false);
    expect(capturedLogs.filter((e) => e.logLevel === "error")).toEqual([]);
    expect(
      capturedLogs.some(
        (entry) =>
          entry.logLevel === "debug" &&
          entry.context === "links" &&
          entry.message === "Page URL not queued, disallowed by robots.txt",
      ),
    ).toBe(true);
  });

  test("preserves ExitCodes.Failed when isFailed() is true and skips no-pages-crawled log when pending > 0", async () => {
    const crawler = new TestCrawler([
      "node",
      "crawler",
      "--cwd",
      tmpDir,
      "--collection",
      "unit-failed-state",
      "--url",
      `${baseUrl}/allowed`,
    ]);

    const failedMock = createMockCrawlState({ done: 0, excluded: 1 });
    crawler.crawlState = failedMock.crawlState;
    expect(await crawler.getFinalCrawlState()).toEqual([
      ExitCodes.Failed,
      "failed",
    ]);
    expect(
      capturedLogs.some(
        (e) => e.message === "Crawl failed, no pages crawled successfully",
      ),
    ).toBe(true);
    expect(
      capturedLogs.some(
        (e) => e.message === "Crawl finished with no pages crawled",
      ),
    ).toBe(false);

    capturedLogs = [];
    const pendingMock = createMockCrawlState({ done: 0, pending: 1 });
    crawler.crawlState = pendingMock.crawlState;
    expect(await crawler.getFinalCrawlState()).toEqual([
      ExitCodes.GenericError,
      "interrupted",
    ]);
    expect(
      capturedLogs.some(
        (e) => e.message === "Crawl finished with no pages crawled",
      ),
    ).toBe(false);
  });
});

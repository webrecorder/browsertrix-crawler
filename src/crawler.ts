import child_process, { ChildProcess, StdioOptions } from "child_process";
import path from "path";
import fs, { WriteStream } from "fs";
import os from "os";
import fsp from "fs/promises";
import util from "util";

import { WARCRecord } from "warcio";

import {
  RedisCrawlState,
  LoadState,
  QueueState,
  PageState,
  WorkerId,
  QueueEntry,
} from "./util/state.js";

import { CrawlerArgs, parseArgs } from "./util/argParser.js";

import yaml from "js-yaml";

import { WACZ, WACZInitOpts, mergeCDXJ } from "./util/wacz.js";

import { HealthChecker } from "./util/healthcheck.js";
import { TextExtractViaSnapshot } from "./util/textextract.js";
import {
  initStorage,
  getFileSize,
  getDirSize,
  interpolateFilename,
  checkDiskUtilization,
  S3StorageSync,
  isDiskFull,
} from "./util/storage.js";
import { ScreenCaster, WSTransport } from "./util/screencaster.js";
import { Screenshots } from "./util/screenshots.js";
import { initRedisWaitForSuccess } from "./util/redis.js";
import { logger, formatErr, LogDetails, LogContext } from "./util/logger.js";
import { WorkerState, closeWorkers, runWorkers } from "./util/worker.js";
import { sleep, timedRun, secondsElapsed } from "./util/timing.js";
import {
  FileSources,
  collectCustomBehaviors,
  getInfoString,
} from "./util/file_reader.js";

import { Browser } from "./util/browser.js";

import {
  DISPLAY,
  ExtractSelector,
  PAGE_OP_TIMEOUT_SECS,
  SITEMAP_INITIAL_FETCH_TIMEOUT_SECS,
  ExitCodes,
  InterruptReason,
  SkippedReason,
  BxFunctionBindings,
  MAX_JS_DIALOG_PER_PAGE,
  CrawlStatus,
  STATUS_CONNECTION_ERROR,
  STATUS_IS_HTML_NO_DIRECT_FETCH,
  STATUS_DNS_ERROR,
} from "./util/constants.js";

import { AdBlockRules, BlockRuleDecl, BlockRules } from "./util/blockrules.js";
import { OriginOverride } from "./util/originoverride.js";

import {
  CDPSession,
  Frame,
  HTTPRequest,
  HTTPResponse,
  Page,
  Protocol,
} from "puppeteer-core";
import { Recorder } from "./util/recorder.js";
import { SitemapReader } from "./util/sitemapper.js";
import { LinkEntry, ScopedSeed, parseSeeds } from "./util/seeds.js";
import { WARCWriter, createWARCInfo, setWARCInfo } from "./util/warcwriter.js";
import { isHTMLMime, isRedirectStatus } from "./util/reqresp.js";
import { initProxy } from "./util/proxy.js";
import { initFlow, nextFlowStep } from "./util/flowbehavior.js";
import { isDisallowedByRobots, setRobotsConfig } from "./util/robots.js";
import { request } from "undici";
import { saveSnapshot } from "./util/domsnapshot.js";

const execFile = util.promisify(child_process.execFile);

const btrixBehaviors = fs.readFileSync(
  new URL(
    "../node_modules/browsertrix-behaviors/dist/behaviors.js",
    import.meta.url,
  ),
  { encoding: "utf8" },
);

const RUN_DETACHED = process.env.DETACHED_CHILD_PROC == "1";

const POST_CRAWL_STATES = [
  "generate-wacz",
  "uploading-wacz",
  "generate-cdx",
  "generate-warc",
];

type PageEntry = {
  id: string;
  url: string;
  title?: string;
  loadState?: number;
  mime?: string;
  seed?: boolean;
  text?: string;
  favIconUrl?: string;
  ts?: string;
  status?: number;
  depth?: number;
};

type YtdlpFormat = {
  protocol: string;
  format: string;
  url: string;
};

type YtdlpResponse = {
  formats: YtdlpFormat[];
};

// ============================================================================
export class Crawler {
  params: CrawlerArgs;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  origConfig: any;

  collDir: string;
  logDir: string;
  logFilename: string;

  headers: Record<string, string> = {};

  crawlState!: RedisCrawlState;

  pagesFH?: WriteStream | null = null;
  extraPagesFH?: WriteStream | null = null;
  skippedPagesFH?: WriteStream | null = null;

  crawlId: string;

  startTime: number;

  limitHit = false;
  pageLimit: number;
  queuePageLimit: number;

  saveStateFiles: string[] = [];
  lastSaveTime: number;

  maxPageTime: number;

  seeds: ScopedSeed[] = [];
  numOriginalSeeds = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  emulateDevice: any = {};

  captureBasePrefix = "";

  infoString!: string;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gotoOpts: Record<string, any>;

  pagesDir: string;
  seedPagesFile: string;
  otherPagesFile: string;

  reportsDir: string;
  skippedPagesFile: string;

  archivesDir: string;
  warcCdxDir: string;
  indexesDir: string;

  crawlIdsDir: string;

  downloadsDir: string;

  screenshotWriter: WARCWriter | null;
  textWriter: WARCWriter | null;
  domSnapshotWriter: WARCWriter | null;

  blockRules: BlockRules | null;
  adBlockRules: AdBlockRules | null;

  healthChecker: HealthChecker | null = null;
  originOverride: OriginOverride | null = null;

  screencaster: ScreenCaster | null = null;

  skipTextDocs = 0;

  interruptReason: InterruptReason | null = null;
  finalExit = false;
  uploadAndDeleteLocal = false;
  done = false;
  postCrawling = false;

  textInPages = false;

  customBehaviors = "";
  behaviorsChecked = false;
  hasFlowBehaviors = false;

  browser: Browser;
  storage: S3StorageSync | null = null;

  maxHeapUsed = 0;
  maxHeapTotal = 0;

  proxyServer?: string;
  proxyPacUrl?: string;

  driver:
    | ((opts: {
        page: Page;
        data: PageState;
        seed: ScopedSeed;
        // eslint-disable-next-line no-use-before-define
        crawler: Crawler;
        cdp: CDPSession;
      }) => Promise<void>)
    | null = null;

  recording: boolean;
  isExternalDedupeStore = false;

  constructor() {
    const args = this.parseArgs();
    this.params = args as CrawlerArgs;
    this.origConfig = this.params.origConfig;

    this.crawlId = this.params.crawlId;

    // root collections dir
    this.collDir = path.join(
      this.params.cwd,
      "collections",
      this.params.collection,
    );
    this.logDir = path.join(this.collDir, "logs");
    this.logFilename = path.join(
      this.logDir,
      `${interpolateFilename("@ts", "")}.log`,
    );

    const debugLogging = this.params.logging.includes("debug");
    logger.setDebugLogging(debugLogging);
    logger.setLogLevel(this.params.logLevel);
    logger.setContext(this.params.logContext);
    logger.setExcludeContext(this.params.logExcludeContext);

    logger.debug("Writing log to: " + this.logFilename, {}, "general");

    this.recording = !this.params.dryRun;
    if (this.params.dryRun) {
      logger.warn(
        "Dry run mode: no archived data stored, only pages and logging. Storage and archive creation related options will be ignored.",
      );
    }

    this.headers = {};

    // pages file
    this.pagesFH = null;

    this.startTime = Date.now();

    // was the limit hit?
    this.limitHit = false;
    this.pageLimit = this.params.pageLimit;

    // resolve maxPageLimit and ensure pageLimit is no greater than maxPageLimit
    if (this.params.maxPageLimit) {
      this.pageLimit = this.pageLimit
        ? Math.min(this.pageLimit, this.params.maxPageLimit)
        : this.params.maxPageLimit;
    }

    // if using page dedupe, set queuePageLimit to 0
    // so queue can be unlimited, as unknown how many pages may be skipped
    // and additional pages needed from the queue
    // otherwise, queuePageLimit == pagesLimit
    this.queuePageLimit =
      this.params.dedupePagesMinDepth >= 0 ? 0 : this.pageLimit;

    this.saveStateFiles = [];
    this.lastSaveTime = 0;

    // sum of page load + behavior timeouts + 2 x pageop timeouts (for cloudflare, link extraction) + extra page delay
    // if exceeded, will interrupt and move on to next page (likely behaviors or some other operation is stuck)
    this.maxPageTime =
      this.params.pageLoadTimeout +
      this.params.behaviorTimeout +
      PAGE_OP_TIMEOUT_SECS * 2 +
      this.params.pageExtraDelay;

    this.emulateDevice = this.params.emulateDevice || {};

    //this.captureBasePrefix = `http://${process.env.PROXY_HOST}:${process.env.PROXY_PORT}/${this.params.collection}/record`;
    //this.capturePrefix = "";//process.env.NO_PROXY ? "" : this.captureBasePrefix + "/id_/";
    //this.captureBasePrefix = "";

    this.gotoOpts = {
      waitUntil: this.params.waitUntil,
      timeout: this.params.pageLoadTimeout * 1000,
    };

    // pages directory
    this.pagesDir = path.join(this.collDir, "pages");

    // pages file
    this.seedPagesFile = path.join(this.pagesDir, "pages.jsonl");
    this.otherPagesFile = path.join(this.pagesDir, "extraPages.jsonl");

    // reports directory
    this.reportsDir = path.join(this.collDir, "reports");

    // reports files
    this.skippedPagesFile = path.join(this.reportsDir, "skippedPages.jsonl");

    // archives dir
    this.archivesDir = path.join(this.collDir, "archive");

    // indexes dirs
    this.warcCdxDir = path.join(this.collDir, "warc-cdx");
    this.indexesDir = path.join(this.collDir, "indexes");

    // crawl ids dir
    this.crawlIdsDir = path.join(this.collDir, "crawlIds");

    // download dirs
    this.downloadsDir = path.join(this.collDir, "downloads");

    this.screenshotWriter = null;
    this.textWriter = null;
    this.domSnapshotWriter = null;

    this.blockRules = null;
    this.adBlockRules = null;

    this.healthChecker = null;

    this.interruptReason = null;
    this.finalExit = false;
    this.uploadAndDeleteLocal = false;

    this.textInPages = this.params.text.includes("to-pages");

    this.done = false;

    this.customBehaviors = "";

    this.browser = new Browser(this.collDir);
  }

  protected parseArgs() {
    return parseArgs();
  }

  configureUA() {
    // override userAgent
    if (this.params.userAgent) {
      this.emulateDevice.userAgent = this.params.userAgent;
      return this.params.userAgent;
    }

    // if device set, it overrides the default Chrome UA
    if (!this.emulateDevice.userAgent) {
      this.emulateDevice.userAgent = this.browser.getDefaultUA();
    }

    // suffix to append to default userAgent
    if (this.params.userAgentSuffix) {
      this.emulateDevice.userAgent += " " + this.params.userAgentSuffix;
    }

    return this.emulateDevice.userAgent;
  }

  async initCrawlState() {
    const redisUrl = this.params.redisStoreUrl || "redis://localhost:6379/0";
    const dedupeRedisUrl = this.params.redisDedupeUrl || redisUrl;

    this.isExternalDedupeStore = dedupeRedisUrl !== redisUrl;

    if (!redisUrl.startsWith("redis://")) {
      await logger.fatal(
        "stateStoreUrl must start with redis:// -- Only redis-based store currently supported",
        {},
        "config",
        ExitCodes.InvalidConfig,
      );
    }

    const redis = await initRedisWaitForSuccess(redisUrl);

    logger.debug(
      `Storing state via Redis ${redisUrl} @ key prefix "${this.crawlId}"`,
      {},
      "state",
    );

    let dedupeRedis = redis;

    if (redisUrl !== dedupeRedisUrl) {
      dedupeRedis = await initRedisWaitForSuccess(dedupeRedisUrl);
    }

    logger.debug(`Max Page Time: ${this.maxPageTime} seconds`, {}, "state");

    this.crawlState = new RedisCrawlState(
      redis,
      this.crawlId,
      this.maxPageTime,
      os.hostname(),
      this.params.maxPageRetries,
      dedupeRedis,
      this.params.dedupeConcurrent,
      this.params.rateLimitTimeout,
      this.params.rateLimitInterruptCount,
      this.params.rateLimitMaxRetries,
    );

    if (this.params.logErrorsToRedis) {
      logger.setLogErrorsToRedis(true);
    }

    if (this.params.logBehaviorsToRedis) {
      logger.setLogBehaviorsToRedis(true);
    }

    logger.setCrawlState(this.crawlState);

    // if automatically restarts on error exit code,
    // exit with 0 from fatal always, to avoid unnecessary restart
    // otherwise, exit with provided fatal exit code
    if (this.params.restartsOnError) {
      logger.setOverrideFatalExitCode(0);
    }

    return this.crawlState;
  }

  async loadCrawlState() {
    // load full state from config
    if (this.params.state) {
      await this.crawlState.load(this.params.state, this.seeds, true);
      // otherwise, just load extra seeds
    } else {
      await this.loadExtraSeeds();
    }

    // clear any pending URLs from this instance
    await this.crawlState.clearOwnPendingLocks();

    if (this.params.saveState === "always" && this.params.saveStateInterval) {
      logger.debug(
        `Saving crawl state every ${this.params.saveStateInterval} seconds, keeping last ${this.params.saveStateHistory} states`,
        {},
        "state",
      );
    }
  }

  async loadExtraSeeds() {
    const extraSeeds = await this.crawlState.getExtraSeeds();

    for (const { origSeedId, newUrl } of extraSeeds) {
      const seed = this.seeds[origSeedId];
      this.seeds.push(seed.newScopedSeed(newUrl));
    }
  }

  initScreenCaster() {
    let transport;

    if (this.params.screencastPort) {
      transport = new WSTransport(this.params.screencastPort);
      logger.debug(
        `Screencast server started on: ${this.params.screencastPort}`,
        {},
        "screencast",
      );
    }
    // } else if (this.params.redisStoreUrl && this.params.screencastRedis) {
    //   transport = new RedisPubSubTransport(this.params.redisStoreUrl, this.crawlId);
    //   logger.debug("Screencast enabled via redis pubsub", {}, "screencast");
    // }

    if (!transport) {
      return null;
    }

    return new ScreenCaster(
      transport,
      this.params.workers,
      this.browser.screenWHRatio,
    );
  }

  launchRedis() {
    let redisStdio: StdioOptions;

    if (this.params.logging.includes("redis")) {
      const redisStderr = fs.openSync(path.join(this.logDir, "redis.log"), "a");
      redisStdio = [process.stdin, redisStderr, redisStderr];
    } else {
      redisStdio = "ignore";
    }

    let redisArgs: string[] = [];
    if (this.params.debugAccessRedis) {
      redisArgs = ["--protected-mode", "no"];
    }

    return child_process.spawn("redis-server", redisArgs, {
      cwd: os.tmpdir(),
      stdio: redisStdio,
      detached: RUN_DETACHED,
    });
  }

  async bootstrap() {
    // check first before disk space check, in case this clears up disk space
    if (this.params.overwrite) {
      logger.debug(`Clearing ${this.collDir} before starting`);
      try {
        fs.rmSync(this.collDir, { recursive: true, force: true });
      } catch (e) {
        logger.error(`Unable to clear ${this.collDir}`, e);
      }
    }

    if (
      this.params.diskUtilization != 0 &&
      (await isDiskFull(this.params.cwd))
    ) {
      await logger.interrupt(
        "Out of disk space, exiting",
        {},
        "general",
        ExitCodes.OutOfSpace,
      );
    }

    const subprocesses: ChildProcess[] = [];

    const redisUrl = this.params.redisStoreUrl || "redis://localhost:6379/0";

    if (
      redisUrl.startsWith("redis://localhost:") ||
      redisUrl.startsWith("redis://127.0.0.1:")
    ) {
      subprocesses.push(this.launchRedis());
    }

    await this.initCrawlState();

    await fsp.mkdir(this.logDir, { recursive: true });

    if (!this.params.dryRun) {
      await fsp.mkdir(this.archivesDir, { recursive: true });
      await fsp.mkdir(this.warcCdxDir, { recursive: true });
      await fsp.mkdir(this.crawlIdsDir, { recursive: true });
      await this.crawlState.loadAndAddIncludedCrawlIds(this.crawlIdsDir);
    }

    await fsp.mkdir(this.downloadsDir, { recursive: true });

    logger.setOutputFile(this.logFilename);

    this.infoString = await getInfoString();
    setWARCInfo(this.infoString, this.params.warcInfo);
    logger.info(this.infoString);

    const res = await initProxy(this.params, RUN_DETACHED);
    this.proxyServer = res.proxyServer;
    this.proxyPacUrl = res.proxyPacUrl;

    this.seeds = await parseSeeds(this.downloadsDir, this.params);
    this.numOriginalSeeds = this.seeds.length;

    logger.info("Seeds", {
      firstSeed: this.seeds[0],
      seedCount: this.numOriginalSeeds,
    });

    logger.info("Link Selectors", this.params.selectLinks);

    if (this.params.behaviorOpts) {
      logger.info("Behavior Options", this.params.behaviorOpts);
    } else {
      logger.info("Behaviors disabled");
    }

    if (this.params.profile) {
      logger.info("With Browser Profile", { url: this.params.profile });
    }

    if (this.params.customBehaviors) {
      let sources;
      [this.customBehaviors, sources] = await this.loadCustomBehaviors(
        this.params.customBehaviors,
      );
      this.hasFlowBehaviors = sources.some((source) => source.type === "flow");
    }

    this.headers = { "User-Agent": this.configureUA() };

    if (this.params.robots) {
      setRobotsConfig(this.headers, this.crawlState);
    }

    process.on("exit", () => {
      for (const proc of subprocesses) {
        proc.kill();
      }
    });

    if (this.params.debugAccessBrowser) {
      child_process.spawn(
        "socat",
        ["tcp-listen:9222,reuseaddr,fork", "tcp:localhost:9221"],
        { detached: RUN_DETACHED },
      );
    }

    if (!this.params.headless && !process.env.NO_XVFB) {
      child_process.spawn(
        "Xvfb",
        [
          DISPLAY,
          "-listen",
          "tcp",
          "-screen",
          "0",
          process.env.GEOMETRY || "",
          "-ac",
          "+extension",
          "RANDR",
        ],
        { detached: RUN_DETACHED },
      );
    }

    if (this.params.screenshot && !this.params.dryRun) {
      this.screenshotWriter = this.createExtraResourceWarcWriter("screenshots");
    }
    if (this.params.text && !this.params.dryRun) {
      this.textWriter = this.createExtraResourceWarcWriter("text");
    }
    if (this.params.domSnapshot && !this.params.dryRun) {
      this.domSnapshotWriter =
        this.createExtraResourceWarcWriter("domsnapshot");
    }

    await this.loadCrawlState();

    await this.crawlState.trimToLimit(this.queuePageLimit);
  }

  extraChromeArgs() {
    const args: string[] = [];
    if (this.params.lang) {
      if (this.params.profile) {
        logger.warn(
          "Ignoring --lang option with profile, using language configured in the profile",
          { lang: this.params.lang },
        );
      } else {
        args.push(`--accept-lang=${this.params.lang}`);
      }
    }

    const extra = this.params.extraChromeArgs;
    if (Array.isArray(extra) && extra.length > 0) {
      for (const v of extra) {
        if (v) {
          args.push(String(v));
        }
      }
    }

    return args;
  }

  async getFinalCrawlState(): Promise<[ExitCodes, CrawlStatus]> {
    // Precedence, if a crawl is in multiple states, prefer:
    // 1. Finished
    // 2. Stopped
    // 3. Canceled
    // 4. Interrupted, including paused
    // 5. Failed
    // e.g. if a crawl was stopped and canceled, and crawl managed to fully stop,
    // consider it stopped
    // if a crawl was canceled and also failed, consider it canceled
    const finished = await this.crawlState.isFinished();
    const stopped = await this.crawlState.isCrawlStopped();
    const canceled = await this.crawlState.isCrawlCanceled();
    if (finished) {
      return [ExitCodes.Success, "done"];
    } else if (stopped) {
      logger.info("Crawl gracefully stopped on request");
      return [ExitCodes.Success, "done"];
    } else if (canceled) {
      await this.cleanupOnCancel();
      return [ExitCodes.Success, "canceled"];
    } else if (this.interruptReason) {
      switch (this.interruptReason) {
        case InterruptReason.SizeLimit:
          return [ExitCodes.SizeLimit, "interrupted"];

        case InterruptReason.BrowserCrashed:
          return [ExitCodes.BrowserCrashed, "interrupted"];

        case InterruptReason.SignalInterrupted:
          return [ExitCodes.SignalInterrupted, "interrupted"];

        case InterruptReason.DiskUtilization:
          return [ExitCodes.DiskUtilization, "interrupted"];

        case InterruptReason.FailedLimit:
          return [ExitCodes.FailedLimit, "interrupted"];

        case InterruptReason.TimeLimit:
          return [ExitCodes.TimeLimit, "interrupted"];

        case InterruptReason.RateLimited:
          return [ExitCodes.RateLimited, "interrupted"];

        case InterruptReason.CrawlPaused:
          // pause returns success to avoid restarting, but sets state to interrupted
          return [ExitCodes.Success, "interrupted"];
      }
    } else if (await this.crawlState.isFailed()) {
      logger.error("Crawl failed, no pages crawled successfully");
      return [ExitCodes.Failed, "failed"];
    } else if (await this.crawlState.isAllPagesSkipped()) {
      logger.error(
        "Crawl failed, all pages skipped (likely due to exclusions or robots.txt policies)",
      );
      return [ExitCodes.AllPagesSkipped, "failed"];
    } else {
      // unknown error / interrupt
      return [ExitCodes.GenericError, "interrupted"];
    }
  }

  async run() {
    await this.bootstrap();

    try {
      await this.crawl();

      const [exitCode, status] = await this.getFinalCrawlState();
      await logger.setStatusAndExit(exitCode, status);
    } catch (e) {
      logger.error("Unexpected error, interrupting", e);
      await logger.setStatusAndExit(ExitCodes.GenericError, "interrupted");
    }
  }

  _behaviorLog(
    { data, type }: { data: string; type: string },
    pageUrl: string,
    workerid: WorkerId,
  ) {
    let message;
    let details;

    const logDetails = { page: pageUrl, workerid };

    let context: LogContext = "behaviorScript";

    if (typeof data === "string") {
      message = data;
      details = logDetails;
    } else {
      switch (type) {
        case "error":
          message = "Behavior error";
          break;
        case "debug":
          message = "Behavior debug";
          break;
        default:
          message = "Behavior log";
      }
      details =
        typeof data === "object"
          ? { ...(data as object), ...logDetails }
          : logDetails;

      if (typeof data === "object") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const objData = data as any;
        if (objData.siteSpecific) {
          context = "behaviorScriptCustom";
          delete objData.siteSpecific;
        }
        message = objData.msg || message;
        delete objData.msg;
        details = { ...objData, ...logDetails };
      } else {
        details = logDetails;
      }
    }

    switch (type) {
      case "info":
        logger.info(message, details, context);
        break;

      case "error":
        logger.error(message, details, context);
        break;

      case "debug":
      default:
        logger.debug(message, details, context);
    }
  }

  protected getScope(seedId: number, link: LinkEntry, logDetails: LogDetails) {
    return this.seeds[seedId].isIncluded(link, logDetails);
  }

  async isInScope(
    seedId: number,
    link: LinkEntry,
    logDetails: LogDetails = {},
  ): Promise<boolean> {
    // If we've been told to explicitly ignore the scope,
    // then this is always in scope.
    if (link.ignoreScope) {
      return true;
    }

    const seed = await this.crawlState.getSeedAt(
      this.seeds,
      this.numOriginalSeeds,
      seedId,
    );

    return !!seed.isIncluded(link, logDetails);
  }

  async setupPage(opts: WorkerState) {
    const { page, cdp, workerid, frameIdToExecId, recorder } = opts;

    const addLink = async (url: string, alwaysObeyScope: boolean = false) => {
      const { seedId, depth, extraHops = 0, logDetails } = opts.data;

      // if not always obeying scope and allowed to ignore scope, set to true
      const ignoreScope =
        !alwaysObeyScope && this.params.alwaysAddBehaviorLinks;

      await this.queueInScopeUrls({
        seedId,
        urls: [url],
        depth,
        extraHops,
        pageUrl: page.url(),
        logDetails,
        ignoreScope,
      });
    };

    const addLinkBatch = async (
      urls: string,
      alwaysObeyScope: boolean = false,
    ) => {
      const { seedId, depth, extraHops = 0, logDetails } = opts.data;

      const urlsSplit = urls.split("\n\n");

      // if not always obeying scope and allowed to ignore scope, set to true
      const ignoreScope =
        !alwaysObeyScope && this.params.alwaysAddBehaviorLinks;

      await this.queueInScopeUrls({
        seedId,
        urls: urlsSplit,
        depth,
        extraHops,
        pageUrl: page.url(),
        logDetails,
        ignoreScope,
      });
    };

    await this.browser.setupPage({ page, cdp });

    await cdp.send("Runtime.addBinding", {
      name: BxFunctionBindings.RegisterFrame,
    });

    cdp.on("Runtime.bindingCalled", async (event) => {
      // only handling registerFrame here
      if (event.name !== BxFunctionBindings.RegisterFrame) {
        return;
      }

      const contextId = event.executionContextId;
      const { linksStarted, behaviorsStarted, iframeContexts, url } = opts.data;
      const { workerid } = opts;

      iframeContexts.add(contextId);

      if (linksStarted || behaviorsStarted) {
        const processNewIframe = async () => {
          const newSet = new Set<number>([contextId]);
          const logDetails = { pageUrl: url, workerid };

          if (linksStarted) {
            const selectLinks = this.params.selectLinks;
            try {
              await this.extractLinks(cdp, newSet, selectLinks, logDetails);
            } catch (e) {
              logger.debug(
                "Dynamically added iframe link extraction failed",
                e,
                "links",
              );
            }
          }

          if (behaviorsStarted) {
            try {
              await this.runBehaviors(cdp, newSet, logDetails);
            } catch (e) {
              logger.debug(
                "Dynamically added iframe behaviors failed",
                e,
                "behavior",
              );
            }
          }
        };

        await processNewIframe();
      }
    });

    await this.setupExecContextEvents(cdp, frameIdToExecId, opts);

    if (
      (this.adBlockRules && this.params.blockAds) ||
      this.blockRules ||
      this.originOverride
    ) {
      await page.setRequestInterception(true);

      if (this.adBlockRules && this.params.blockAds) {
        await this.adBlockRules.initPage(this.browser, page);
      }

      if (this.blockRules) {
        await this.blockRules.initPage(this.browser, page);
      }

      if (this.originOverride) {
        await this.originOverride.initPage(this.browser, page);
      }
    }

    if (this.params.logging.includes("jserrors")) {
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          logger.warn(
            msg.text(),
            { location: msg.location(), page: page.url(), workerid },
            "jsError",
          );
        }
      });

      page.on("pageerror", (e) => {
        logger.warn(
          "Page Error",
          { ...formatErr(e), page: page.url(), workerid },
          "jsError",
        );
      });
    }

    if (this.screencaster) {
      logger.debug("Start Screencast", { workerid }, "screencast");
      await this.screencaster.screencastPage(page, cdp, workerid);
    }

    await page.exposeFunction(BxFunctionBindings.AddLinkFunc, addLink);
    await page.exposeFunction(
      BxFunctionBindings.AddLinkBatchFunc,
      addLinkBatch,
    );

    // used for both behaviors and link extraction now
    await this.browser.addInitScript(page, btrixBehaviors);

    if (this.params.behaviorOpts) {
      await page.exposeFunction(
        BxFunctionBindings.BehaviorLogFunc,
        (logdata: { data: string; type: string }) =>
          this._behaviorLog(logdata, page.url(), workerid),
      );

      const initScript = `
self.__bx_behaviors.init(${this.params.behaviorOpts}, false);
${this.customBehaviors}
self.__bx_behaviors.selectMainBehavior();
`;
      if (!this.behaviorsChecked && this.customBehaviors) {
        await this.checkBehaviorScripts(cdp);
        this.behaviorsChecked = true;
      }

      await page.exposeFunction(BxFunctionBindings.FetchFunc, (url: string) => {
        return recorder ? recorder.addExternalFetch(url, cdp) : false;
      });

      await this.browser.addInitScript(page, initScript);
    }

    let dialogCount = 0;

    // Handle JS dialogs:
    // - Ensure off-page navigation is canceled while behavior is running
    // - dismiss close all other dialogs if not blocking unload
    page.on("dialog", async (dialog) => {
      let accepted = true;
      let msg = {};
      try {
        if (dialog.type() === "beforeunload") {
          if (opts.pageBlockUnload) {
            accepted = false;
          }
        } else {
          // other JS dialog, just dismiss
          accepted = false;
          if (dialogCount >= MAX_JS_DIALOG_PER_PAGE) {
            // dialog likely in a loop, need to crash page to avoid being stuck
            logger.error(
              "JS Dialog appears to be in a loop, crashing page to continue",
            );
            await cdp.send("Page.crash");
            return;
          }
          dialogCount++;
        }
        msg = {
          accepted,
          blockingUnload: opts.pageBlockUnload,
          message: dialog.message(),
          type: dialog.type(),
          page: page.url(),
          workerid,
        };
        if (accepted) {
          await dialog.accept();
        } else {
          await dialog.dismiss();
        }
        logger.debug("JS Dialog", msg);
      } catch (e) {
        logger.warn("JS Dialog Error", { ...msg, ...formatErr(e) });
      }
    });

    // only add if running with autoclick behavior
    const isAutoclick = this.params.behaviors.includes("autoclick");
    if (isAutoclick) {
      // Close any windows opened during navigation from autoclick
      await cdp.send("Target.setDiscoverTargets", { discover: true });

      cdp.on("Target.attachedToTarget", async (params) => {
        const { targetInfo } = params;
        const { type, openerFrameId, targetId } = targetInfo;

        try {
          if (
            type === "page" &&
            openerFrameId &&
            opts.frameIdToExecId.has(openerFrameId)
          ) {
            await cdp.send("Target.closeTarget", { targetId });
          } else {
            logger.warn("Extra target not closed", { targetInfo });
          }
        } catch (e) {
          // target likely already closed
        }

        if (params.waitingForDebugger) {
          try {
            await cdp.send("Runtime.runIfWaitingForDebugger");
          } catch (e) {
            // closed
          }
        }
      });

      void cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });

      if (this.recording) {
        await cdp.send("Page.enable");

        cdp.on("Page.windowOpen", async (params) => {
          const { seedId, depth, extraHops = 0, url } = opts.data;

          const logDetails = { page: url, workerid };

          await this.queueInScopeUrls({
            seedId,
            urls: [params.url],
            depth,
            extraHops,
            noOOS: false,
            pageUrl: url,
            logDetails,
          });
        });
      }
    }

    await page.exposeFunction(
      BxFunctionBindings.AddToSeenSet,
      (data: string) => {
        if (data && (data.startsWith("https:") || data.startsWith("http:"))) {
          void addLink(data, true);
        }
        return this.crawlState.addToUserSet(data);
      },
    );

    if (this.hasFlowBehaviors) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await page.exposeFunction(BxFunctionBindings.InitFlow, (params: any) => {
        return initFlow(params, recorder, cdp, this.crawlState, workerid);
      });

      await page.exposeFunction(
        BxFunctionBindings.NextFlowStep,
        (id: string) => {
          return nextFlowStep(id, page, workerid);
        },
      );
    }

    if (this.params.failOnContentCheck) {
      await page.exposeFunction(
        BxFunctionBindings.ContentCheckFailed,
        async (reason: string) => {
          // if called outside of awaitPageLoad(), ignore
          if (!opts.data.contentCheckAllowed) {
            return;
          }
          await this.crawlState.setFailReason(reason);
          await logger.fatal(
            "Content check failed, failing crawl",
            { reason },
            "behavior",
            ExitCodes.Failed,
          );
        },
      );
    }
  }

  async setupExecContextEvents(
    cdp: CDPSession,
    frameIdToExecId: Map<string, number>,
    opts: WorkerState,
  ) {
    await cdp.send("Runtime.enable");

    cdp.on(
      "Runtime.executionContextCreated",
      (params: Protocol.Runtime.ExecutionContextCreatedEvent) => {
        const { id, auxData } = params.context;
        if (auxData && auxData.isDefault && auxData.frameId) {
          frameIdToExecId.set(auxData.frameId, id);
        }
      },
    );

    cdp.on(
      "Runtime.executionContextDestroyed",
      (params: Protocol.Runtime.ExecutionContextDestroyedEvent) => {
        const { executionContextId } = params;
        for (const [frameId, contextId] of frameIdToExecId.entries()) {
          if (contextId === executionContextId) {
            frameIdToExecId.delete(frameId);
            break;
          }
        }
        opts.data.iframeContexts.delete(executionContextId);
      },
    );

    cdp.on("Runtime.executionContextsCleared", () => {
      frameIdToExecId.clear();
    });
  }

  async loadCustomBehaviors(sources: string[]): Promise<[string, FileSources]> {
    let str = "";

    const fileSources = await collectCustomBehaviors(
      this.downloadsDir,
      sources,
    );
    for (const { contents } of fileSources) {
      str += `self.__bx_behaviors.load(${contents});\n`;
    }

    return [str, fileSources];
  }

  async checkBehaviorScripts(cdp: CDPSession) {
    const sources = this.params.customBehaviors;

    if (!sources) {
      return;
    }

    for (const { path, contents } of await collectCustomBehaviors(
      this.downloadsDir,
      sources,
    )) {
      await this.browser.checkScript(cdp, path, contents);
    }
  }

  async getFavicon(page: Page, logDetails: LogDetails): Promise<string> {
    try {
      const resp = await request("http://127.0.0.1:9221/json");
      if (resp.statusCode === 200) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const browserJson = (await resp.body.json()) as any[];
        for (const jsons of browserJson) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if (jsons.id === (page.target() as any)._targetId) {
            return jsons.faviconUrl;
          }
        }
      }
    } catch (e) {
      // ignore
    }
    logger.warn(
      "Failed to fetch favicon from browser /json endpoint",
      logDetails,
    );
    return "";
  }

  async queueYoutubeMedia(seedId: number, metadata: YtdlpResponse) {
    const urls = metadata.formats
      .filter((format) => {
        return format.protocol === "https";
      })
      .map((format) => format.url);

    logger.info(`Queueing YouTube URLs: ${urls.join(", ")}`);

    await this.queueInScopeUrls({
      seedId,
      urls,
      depth: 0,
      extraHops: 0,
      noOOS: this.params.alwaysAddBehaviorLinks,
    });
  }

  async downloadYoutubeMP4(seedId: number, url: string) {
    const videoId = youtubeId(url);
    if (videoId === undefined) {
      logger.info(
        `Unable to identify video ID for video at URL ${url}; not capturing`,
      );
      return;
    }

    try {
      await execFile("yt-dlp", [
        // --no-js-runtimes followed by --js-runtimes is so that we
        // can skip the default deno runtime and force the use of node.
        "--no-js-runtimes",
        "--js-runtimes",
        "node",
        "--preset-alias",
        // Downloads best MP4-compatible audio/video and remuxes into
        // a single MP4 file
        "mp4",
        url,
        // Output to a known path
        "--output",
        "/tmp/video.mp4",
      ]);
    } catch (e) {
      logger.error(`Failed to download video at URL ${url}`, e);
      return;
    }

    const reader = fs.createReadStream("/tmp/video.mp4");
    const record = WARCRecord.create(
      {
        url: `https://youtube.fuzzy.replayweb.page/?id=${videoId}`,
        date: new Date().toISOString(),
        type: "resource",
        warcHeaders: { "Content-Type": "video/mp4" },
      },
      reader,
    );
    const writer = this.browser.recorders[0].writer;
    writer.writeSingleRecord(record);

    // writer.writeNewResourceRecord({
    //   buffer: fs.readFileSync("/tmp/video.mp4"),
    //   resourceType: "media",
    //   contentType: "video/mp4",
    //   url: `https://youtube.fuzzy.replayweb.page/?id=${videoId}`,
    // }, {type: "youtube", url: url, videoId: videoId}, "writer");
  }

  async crawlPage(opts: WorkerState): Promise<void> {
    await this.writeStats();

    const { page, cdp, data, workerid, recorder } = opts;

    const { url, seedId, depth } = data;

    const auth = this.seeds[seedId].authHeader();

    if (auth) {
      logger.debug("Setting HTTP basic auth for seed", {
        seedId,
        seedUrl: this.seeds[seedId].url,
      });
    }

    if (isYoutubeWatchPage(url)) {
      const metadata = await ytdlpInfo(url);
      if (metadata) {
        await this.queueYoutubeMedia(seedId, metadata);
      }
      await this.downloadYoutubeMP4(seedId, url);
    }

    const logDetails = { page: url, workerid };
    data.logDetails = logDetails;
    data.workerid = workerid;

    const doDirectFetch = async (): Promise<boolean> => {
      if (!recorder) {
        return false;
      }
      if (await this.crawlState.isRateLimited(true)) {
        logger.warn(
          "Direct fetch skipped, rate limited",
          { url, ...logDetails },
          "fetch",
        );
        return false;
      }

      let status = 0;

      try {
        const headers = auth
          ? { Authorization: auth, ...this.headers }
          : { ...this.headers };

        status = await timedRun(
          recorder.directFetchCapture({
            url,
            headers,
            cdp,
            state: data,
            crawler: this,
          }),
          this.params.pageLoadTimeout,
          "Direct fetch of page URL timed out",
          logDetails,
          "fetch",
          false,
          true,
        );
      } catch (e) {
        logger.error(
          "Direct fetch of page URL failed",
          { e, ...logDetails },
          "fetch",
        );
        // indicate this was some other error
        status = STATUS_CONNECTION_ERROR;
      }

      // direct fetch succeeded
      if (status === 200) {
        return true;
      }

      // special status for HTML response, skipping direct fetch
      if (status === STATUS_IS_HTML_NO_DIRECT_FETCH) {
        logger.debug(
          "Direct fetch indicates HTML page, continuing with browser fetch",
          logDetails,
          "fetch",
        );
      } else {
        // other error, not direct fetching
        logger.debug(
          "Direct fetch resulted in error response, continuing with browser fetch",
          { status, ...logDetails },
          "fetch",
        );
        if (
          status === STATUS_CONNECTION_ERROR ||
          status === STATUS_DNS_ERROR ||
          this.params.rateLimitStatusCodes.includes(status)
        ) {
          await this.crawlState.incRateLimited(status, 0, true);
        }

        // skip any further loading
        if (status === STATUS_DNS_ERROR) {
          data.rateLimitStatus = STATUS_DNS_ERROR;
        }
      }

      return false;
    };

    if (recorder && (await doDirectFetch())) {
      // return if direct fetch succeeds
      await this.awaitPageExtraDelay(opts);
      return;
    }

    // if it was a DNS error, fail page
    if (data.rateLimitStatus === STATUS_DNS_ERROR) {
      recorder?.addPageFailedRecord(0, "net::ERR_NAME_NOT_RESOLVED");
      this.pageFailed("Page Load Aborted: DNS Error", data.retry, logDetails);
      return;
    }

    opts.markPageUsed();
    opts.pageBlockUnload = false;

    if (auth) {
      await page.setExtraHTTPHeaders({ Authorization: auth });
      opts.isAuthSet = true;
    } else if (opts.isAuthSet) {
      await page.setExtraHTTPHeaders({});
    }

    const seed = await this.crawlState.getSeedAt(
      this.seeds,
      this.numOriginalSeeds,
      seedId,
    );

    if (recorder) {
      recorder.pageSeed = seed;
      recorder.pageSeedDepth = depth;
    }

    // run custom driver here, if any
    if (this.driver) {
      await this.driver({ page, data, crawler: this, seed, cdp: opts.cdp });
    } else {
      await this.loadPage(page, data, seed, opts.cdp);
    }

    data.title = await timedRun(
      page.title(),
      PAGE_OP_TIMEOUT_SECS,
      "Timed out getting page title, something is likely wrong",
      logDetails,
    );
    data.favicon = await this.getFavicon(page, logDetails);

    opts.pageBlockUnload = true;

    await this.doPostLoadActions(opts);

    opts.pageBlockUnload = false;

    await this.awaitPageExtraDelay(opts);

    // wait for any browser network fetches to finish before moving on to another page
    if (recorder) {
      await recorder.browserFetchQ.onIdle();
    }
  }

  async doPostLoadActions(opts: WorkerState, saveOutput = false) {
    const { page, cdp, data, workerid } = opts;
    const { url } = data;

    if (!data.isHTMLPage) {
      return;
    }

    const logDetails = { page: url, workerid };

    if (this.params.screenshot && this.screenshotWriter) {
      const screenshots = new Screenshots({
        browser: this.browser,
        page,
        url,
        writer: this.screenshotWriter,
      });
      if (this.params.screenshot.includes("view")) {
        await screenshots.take("view", saveOutput ? data : null);
      }
      if (this.params.screenshot.includes("fullPage")) {
        await screenshots.takeFullPage();
      }
      if (this.params.screenshot.includes("thumbnail")) {
        await screenshots.takeThumbnail();
      }
    }

    let textextract = null;

    if (this.textWriter) {
      textextract = new TextExtractViaSnapshot(cdp, {
        writer: this.textWriter,
        url,
        skipDocs: this.skipTextDocs,
      });
      const { text } = await textextract.extractAndStoreText(
        "text",
        false,
        this.params.text.includes("to-warc"),
      );

      if (text !== null && (this.textInPages || saveOutput)) {
        data.text = text;
      }
    }

    data.loadState = LoadState.EXTRACTION_DONE;

    if (this.params.behaviorOpts && data.status < 400) {
      if (data.skipBehaviors) {
        logger.warn("Skipping behaviors for slow page", logDetails, "behavior");
      } else {
        // allow failing crawl via script from within behaviors also
        data.contentCheckAllowed = true;

        data.behaviorsStarted = true;

        const res = await timedRun(
          this.runBehaviors(cdp, data.iframeContexts, logDetails),
          this.params.behaviorTimeout,
          "Behaviors timed out",
          logDetails,
          "behavior",
          true,
        );

        data.contentCheckAllowed = false;

        await this.netIdle(page, logDetails);

        if (res) {
          data.loadState = LoadState.BEHAVIORS_DONE;
        }

        if (textextract && this.params.text.includes("final-to-warc")) {
          await textextract.extractAndStoreText("textFinal", true, true);
        }

        if (
          this.params.screenshot &&
          this.screenshotWriter &&
          this.params.screenshot.includes("fullPageFinal")
        ) {
          await timedRun(
            page.evaluate(() => {
              window.scrollTo(0, 0);
            }),
            PAGE_OP_TIMEOUT_SECS,
            "Page scroll timed out",
            logDetails,
          );

          const screenshots = new Screenshots({
            browser: this.browser,
            page,
            url,
            writer: this.screenshotWriter,
          });
          await screenshots.takeFullPageFinal();
        }
      }
    }

    if (this.domSnapshotWriter) {
      await saveSnapshot(cdp, url, this.domSnapshotWriter);
    }
  }

  async awaitPageExtraDelay(opts: WorkerState) {
    if (this.params.pageExtraDelay) {
      const {
        data: { url: page },
        workerid,
      } = opts;

      const logDetails = { page, workerid };

      logger.info(
        `Waiting ${this.params.pageExtraDelay} seconds before moving on to next page`,
        logDetails,
      );
      await sleep(this.params.pageExtraDelay);
    }
  }

  async markExcluded(data: QueueEntry | PageState, skipReason: SkippedReason) {
    const { url, seedId, depth } = data;
    await this.crawlState.markExcluded(url);

    this.writeSkippedPage(url, seedId, depth, skipReason);
  }

  async pageFinished(data: PageState, lastErrorText = "") {
    // if page loaded, considered page finished successfully
    // (even if behaviors timed out)
    const {
      loadState,
      logDetails,
      depth,
      url,
      pageSkipped,
      rateLimitStatus,
      rateLimitedRetryAfter,
      noRetries,
    } = data;

    if (data.loadState >= LoadState.FULL_PAGE_LOADED) {
      await this.writePage(data);

      logger.info("Page Finished", { loadState, ...logDetails }, "pageStatus");

      await this.crawlState.markFinished(url);

      if (this.healthChecker) {
        this.healthChecker.resetErrors();
      }

      await this.serializeConfig();

      await this.checkLimits();
    } else {
      if (pageSkipped || data.pageSkipReason) {
        await this.markExcluded(
          data,
          data.pageSkipReason || SkippedReason.Failed,
        );

        this.limitHit = false;
      } else {
        const useRateLimitRetries =
          !!rateLimitStatus &&
          rateLimitStatus !== STATUS_CONNECTION_ERROR &&
          rateLimitStatus !== STATUS_DNS_ERROR;

        const retry = await this.crawlState.markFailed(
          url,
          noRetries,
          useRateLimitRetries,
        );

        if (this.healthChecker) {
          this.healthChecker.incError();
        }
        if (rateLimitStatus) {
          await this.crawlState.incRateLimited(
            rateLimitStatus,
            rateLimitedRetryAfter,
            false,
          );
        }

        if (retry < 0) {
          await this.writePage(data);

          await this.serializeConfig();

          if (depth === 0 && this.params.failOnFailedSeed) {
            let errorCode = ExitCodes.GenericError;

            switch (lastErrorText) {
              case "net::ERR_SOCKS_CONNECTION_FAILED":
              case "net::SOCKS_CONNECTION_HOST_UNREACHABLE":
              case "net::ERR_PROXY_CONNECTION_FAILED":
              case "net::ERR_TUNNEL_CONNECTION_FAILED":
                errorCode = ExitCodes.ProxyError;
                break;

              case "net::ERR_TIMED_OUT":
              case "net::ERR_INVALID_AUTH_CREDENTIALS":
                if (this.proxyServer || this.proxyPacUrl) {
                  errorCode = ExitCodes.ProxyError;
                }
                break;
            }
            await logger.fatal(
              "Seed Page Load Failed, failing crawl",
              {},
              "general",
              errorCode,
            );
          }
        }
      }

      await this.checkLimits(true);
    }
  }

  async teardownPage({ workerid }: WorkerState) {
    if (this.screencaster) {
      await this.screencaster.stopById(workerid);
    }
  }

  async workerIdle(workerid: WorkerId) {
    if (this.screencaster) {
      //logger.debug("End Screencast", {workerid}, "screencast");
      await this.screencaster.stopById(workerid, true);
    }
  }

  async runInExecContext(
    expression: string,
    cdp: CDPSession,
    contextId: number,
    desc: string,
    logDetails: LogDetails,
    logContext: LogContext,
  ) {
    const url = await this.shouldIncludeFrameContext(
      cdp,
      contextId,
      logDetails,
      logContext,
    );
    if (!url) {
      return false;
    }

    logger.debug(
      `Run ${desc} in frame context`,
      { url, contextId, ...logDetails },
      logContext,
    );

    try {
      const res = await cdp.send("Runtime.evaluate", {
        expression,
        contextId,
        awaitPromise: true,
        returnByValue: true,
        allowUnsafeEvalBlockedByCSP: true,
        includeCommandLineAPI: true,
      });
      if (res.exceptionDetails) {
        logger.debug(
          "Run in frame failed",
          { url, details: res.exceptionDetails },
          logContext,
        );
        return false;
      }
      return true;
    } catch (e) {
      logger.debug("Run in frame failed", { url, ...formatErr(e) }, logContext);
      return false;
    }
  }

  async runBehaviors(
    cdp: CDPSession,
    iframeContexts: Set<number>,
    logDetails: LogDetails,
  ) {
    const RUN_BEHAVIORS = `
      if (!self.__bx_behaviors) {
        console.error("__bx_behaviors missing, can't run behaviors");
      } else {
        self.__bx_behaviors.run();
      }`;

    try {
      const results = await Promise.allSettled(
        Array.from(iframeContexts, (ctx) =>
          this.runInExecContext(
            RUN_BEHAVIORS,
            cdp,
            ctx,
            "behaviors",
            logDetails,
            "behavior",
          ),
        ),
      );

      for (const res of results) {
        const { status, reason }: { status: string; reason?: unknown } = res;
        if (status === "rejected") {
          logger.warn(
            "Behavior run partially failed",
            { reason: formatErr(reason), ...logDetails },
            "behavior",
          );
        }
      }

      logger.debug(
        "Behaviors finished",
        { finished: results.length, ...logDetails },
        "behavior",
      );
      return true;
    } catch (e) {
      logger.warn(
        "Behavior run failed",
        { ...formatErr(e), ...logDetails },
        "behavior",
      );
      return false;
    }
  }

  async shouldIncludeFrameContext(
    cdp: CDPSession,
    contextId: number,
    logDetails: LogDetails,
    context: LogContext,
  ): Promise<string> {
    let tagName = "";
    let frameUrl = "";
    let isTop = false;

    const expression =
      "({tag: self?.frameElement?.tagName, loc: (self && self?.location?.href), isTop: (self === top)})";

    try {
      const res = await timedRun(
        cdp.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          contextId,
        }),
        PAGE_OP_TIMEOUT_SECS,
        "Frame check timed out",
        logDetails,
      );
      if (res.result && res.result.type === "object") {
        const value = res.result.value;
        tagName = value.tag;
        frameUrl = value.loc;
        isTop = value.isTop;
      } else {
        logger.debug("Error checking iframe", res, context);
        return "";
      }
    } catch (e) {
      logger.debug("Error executing frame check", e, context);
      return "";
    }

    if (isTop) {
      return this.shouldIncludeFrameUrl(frameUrl, isTop) ? frameUrl : "";
    }

    // this is all designed to detect and skip PDFs, and other frames that are actually EMBEDs
    // if there's no tag or an iframe tag, then assume its a regular frame
    if (tagName && tagName !== "IFRAME" && tagName !== "FRAME") {
      logger.debug(
        "Skipping processing non-frame object",
        { tagName, frameUrl, ...logDetails },
        context,
      );
      return "";
    }

    if (!frameUrl || frameUrl === "about:blank") {
      logger.debug(
        "Skipping processing about:blank or empty frame",
        { frameUrl, ...logDetails },
        context,
      );
      return "";
    }

    const includeFrame =
      this.shouldIncludeFrameUrl(frameUrl, isTop) &&
      (!this.adBlockRules || !this.adBlockRules.isAdUrl(frameUrl));

    if (!includeFrame) {
      logger.debug(
        "Skipping processing frame",
        { frameUrl, ...logDetails },
        context,
      );
      return "";
    }

    return frameUrl;
  }

  shouldIncludeFrameUrl(_frameUrl: string, _isTop: boolean) {
    return true;
  }

  async updateCurrSize(): Promise<number> {
    if (this.params.dryRun) {
      return 0;
    }

    const size = await getDirSize(this.archivesDir);

    await this.crawlState.setArchiveSize(size);

    return size;
  }

  async checkLimits(checkRateLimit = false) {
    let interrupt: InterruptReason | null = null;

    const size = await this.updateCurrSize();

    if (this.params.sizeLimit) {
      if (size >= this.params.sizeLimit) {
        logger.info(
          `Size threshold reached ${size} >= ${this.params.sizeLimit}, stopping`,
        );
        interrupt = InterruptReason.SizeLimit;
      }
    }

    if (this.params.timeLimit) {
      const elapsed = secondsElapsed(this.startTime);
      if (elapsed >= this.params.timeLimit) {
        logger.info(
          `Time threshold reached ${elapsed} > ${this.params.timeLimit}, stopping`,
        );
        interrupt = InterruptReason.TimeLimit;
      }
    }

    if (this.params.diskUtilization) {
      // Check that disk usage isn't already or soon to be above threshold
      const diskUtil = await checkDiskUtilization(
        this.collDir,
        this.params,
        size,
      );
      if (diskUtil.stop === true) {
        interrupt = InterruptReason.DiskUtilization;
      }
    }

    if (this.params.failOnFailedLimit) {
      const numFailed = await this.crawlState.numFailed();
      const failedLimit = this.params.failOnFailedLimit;
      if (numFailed >= failedLimit) {
        await logger.fatal(
          `Failed threshold reached ${numFailed} >= ${failedLimit}, failing crawl`,
          {},
          "general",
          ExitCodes.FailedLimit,
        );
      }
    }

    if (await this.crawlState.isCrawlPaused()) {
      interrupt = InterruptReason.CrawlPaused;
    }

    if (interrupt) {
      this.uploadAndDeleteLocal = true;
      this.gracefulFinishOnInterrupt(interrupt);
      return true;
    }

    if (checkRateLimit && (await this.crawlState.isRateLimited(false))) {
      // don't set updateAndDelete local, as don't necessarily need to create WACZ yet
      this.gracefulFinishOnInterrupt(InterruptReason.RateLimited);
      return true;
    }

    return false;
  }

  gracefulFinishOnInterrupt(interruptReason: InterruptReason) {
    this.interruptReason = interruptReason;
    logger.info(
      `Crawler interrupted: (reason: ${interruptReason}), gracefully finishing current pages`,
    );
    if (!this.params.waitOnDone && !this.params.restartsOnError) {
      this.finalExit = true;
    }
  }

  async checkCanceled() {
    if (this.crawlState && (await this.crawlState.isCrawlCanceled())) {
      await this.cleanupOnCancel();
      await logger.setStatusAndExit(ExitCodes.Success, "canceled");
      return true;
    }

    return false;
  }

  async cleanupOnCancel() {
    if (this.isExternalDedupeStore && !this.params.restartsOnError) {
      await this.crawlState.clearUncommitted();
    }
  }

  async serializeAndExit() {
    const initState = await this.crawlState.getStatus();
    // don't do anything if already post-processing!
    if (this.postCrawling || POST_CRAWL_STATES.includes(initState)) {
      return false;
    }

    await this.serializeConfig();

    if (this.interruptReason) {
      await closeWorkers(0);
      await this.browser.close();
      await this.closeFiles();

      if (!this.done) {
        await logger.interrupt(
          "Forced interrupt by signal",
          {},
          "general",
          ExitCodes.SignalInterruptedForce,
        );
        return true;
      }
    }

    await logger.setStatusAndExit(ExitCodes.Success, "done");
    return true;
  }

  async isCrawlRunning() {
    if (this.interruptReason) {
      return false;
    }

    if (await this.checkCanceled()) {
      return false;
    }

    if (await this.crawlState.isCrawlStopped()) {
      logger.info("Crawler is stopped");
      return false;
    }

    return true;
  }

  async crawl() {
    if (this.params.healthCheckPort) {
      this.healthChecker = new HealthChecker(
        this.params.healthCheckPort,
        this.params.workers,
        this.browser,
        async () => {
          await this.updateCurrSize();
        },
      );
    }

    if (this.params.driver) {
      try {
        const driverUrl = new URL(this.params.driver, import.meta.url);
        this.driver = (await import(driverUrl.href)).default;
      } catch (e) {
        logger.warn(`Error importing driver ${this.params.driver}`, e);
        return;
      }
    }

    let initState = await this.crawlState.getStatus();

    while (initState === "debug") {
      logger.info("Paused for debugging, will continue after manual resume");

      await sleep(60);

      initState = await this.crawlState.getStatus();
    }

    // if already done, don't crawl anymore
    if (initState === "done") {
      this.done = true;

      if (this.params.waitOnDone) {
        logger.info("Already done, waiting for signal to exit...");

        // wait forever until signal
        await new Promise(() => {});
      }

      return;
    }

    if (this.params.generateWACZ || this.params.saveProfile) {
      this.storage = initStorage();
    }

    if (
      this.params.generateWACZ &&
      (this.storage || this.isExternalDedupeStore)
    ) {
      await this.crawlState.setWACZFilename();
    }
    if (this.isExternalDedupeStore) {
      await this.crawlState.addCrawlForDedupe();
    }

    if (POST_CRAWL_STATES.includes(initState)) {
      logger.info("crawl already finished, running post-crawl tasks", {
        state: initState,
      });
      this.finalExit = true;
      await this.postCrawl();
      return;
    } else if (await this.crawlState.isCrawlStopped()) {
      logger.info("crawl stopped, running post-crawl tasks");
      this.finalExit = true;
      await this.postCrawl();
      return;
    } else if (await this.crawlState.isCrawlCanceled()) {
      logger.info("crawl canceled, will exit");
      return;
    }

    if (await this.checkLimits()) {
      // if interrupted
      await this.postCrawl();
      return;
    }

    await this.crawlState.setStatus("running");

    this.pagesFH = await this.initPages(this.seedPagesFile, "Seed Pages");
    this.extraPagesFH = await this.initPages(
      this.otherPagesFile,
      "Non-Seed Pages",
    );
    if (this.params.reportSkipped) {
      this.skippedPagesFH = await this.initPages(
        this.skippedPagesFile,
        "Skipped Pages",
        true,
      );
    }

    this.adBlockRules = new AdBlockRules(
      this.captureBasePrefix,
      this.params.adBlockMessage,
    );

    if (this.params.blockRules && this.params.blockRules.length) {
      this.blockRules = new BlockRules(
        this.params.blockRules as BlockRuleDecl[],
        this.captureBasePrefix,
        this.params.blockMessage,
      );
    }

    this.screencaster = this.initScreenCaster();

    if (this.params.originOverride && this.params.originOverride.length) {
      this.originOverride = new OriginOverride(
        this.params.originOverride as string[],
      );
    }

    await this.browser.launch({
      profileUrl: this.params.profile,
      headless: this.params.headless,
      emulateDevice: this.emulateDevice,
      swOpt: this.params.serviceWorker,
      browserStartTimeout: this.params.browserStartTimeout,
      chromeOptions: {
        proxyServer: this.proxyServer,
        proxyPacUrl: this.proxyPacUrl,
        userAgent: this.emulateDevice.userAgent,
        extraArgs: this.extraChromeArgs(),
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ondisconnect: (err: any) => {
        this.markBrowserCrashed();
        logger.error(
          "Browser disconnected (crashed?), interrupting crawl",
          err,
          "browser",
        );
      },

      recording: this.recording,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

    const sitemapper = await this.createSitemapper();

    await this._addInitialSeeds(sitemapper);

    // --------------
    // Run Crawl Here!
    await runWorkers(
      this,
      this.params.workers,
      this.maxPageTime,
      false,
      !!this.params.saveProfile,
    );
    // --------------

    await this.browser.close();

    await this.serializeConfig(true);

    await this.closePages();

    await this.closeFiles();

    await this.writeStats();

    // if crawl has been stopped or finished, mark as final exit for post-crawl tasks
    if (
      (await this.crawlState.isCrawlStopped()) ||
      (await this.crawlState.isFinished())
    ) {
      this.finalExit = true;
    }

    await this.postCrawl();
  }

  async closePages() {
    if (this.pagesFH) {
      try {
        await new Promise<void>((resolve) =>
          this.pagesFH!.close(() => resolve()),
        );
      } catch (e) {
        // ignore
      } finally {
        this.pagesFH = null;
      }
    }

    if (this.extraPagesFH) {
      try {
        await new Promise<void>((resolve) =>
          this.extraPagesFH!.close(() => resolve()),
        );
      } catch (e) {
        // ignore
      } finally {
        this.extraPagesFH = null;
      }
    }

    if (this.skippedPagesFH) {
      try {
        await new Promise<void>((resolve) =>
          this.skippedPagesFH!.close(() => resolve()),
        );
      } catch (e) {
        // ignore
      } finally {
        this.skippedPagesFH = null;
      }
    }
  }

  async closeFiles() {
    if (this.textWriter) {
      await this.textWriter.flush();
    }
    if (this.screenshotWriter) {
      await this.screenshotWriter.flush();
    }
    if (this.domSnapshotWriter) {
      await this.domSnapshotWriter.flush();
    }
  }

  protected async _addInitialSeeds(sitemapper: SitemapReader | null) {
    for (let seedId = 0; seedId < this.seeds.length; seedId++) {
      const seed = this.seeds[seedId];
      const { url, sitemap } = seed;
      if (
        !(await this.queueUrl({
          seedId,
          url,
          depth: 0,
          extraHops: 0,
        }))
      ) {
        if (this.limitHit) {
          break;
        }
      }

      if (sitemap && sitemapper) {
        let found = false;
        try {
          found = await timedRun(
            sitemapper.parse(sitemap, url, seedId),
            SITEMAP_INITIAL_FETCH_TIMEOUT_SECS,
            "Sitemap initial fetch timed out",
            { sitemap: seed.sitemap, seed: seed.url },
            "sitemap",
          );
        } catch (e) {
          //ignore
        }

        if (!found) {
          logger.warn("No sitemap for seed", { url, sitemap }, "sitemap");
        }
      }
    }
  }

  async postCrawl() {
    this.postCrawling = true;
    logger.info("Crawling done");

    if (this.params.combineWARC && !this.params.dryRun) {
      await this.combineWARC();
    }

    const generateFiles =
      !this.params.dryRun && (this.finalExit || this.uploadAndDeleteLocal);

    if (
      (this.params.generateCDX || this.params.generateWACZ) &&
      generateFiles
    ) {
      logger.info("Merging CDX");
      await this.crawlState.setStatus(
        this.params.generateWACZ ? "generate-wacz" : "generate-cdx",
      );

      await mergeCDXJ(
        this.warcCdxDir,
        this.indexesDir,
        this.params.generateWACZ ? null : false,
      );
    }

    let doDeleteDir = false;

    if (this.params.generateWACZ && generateFiles) {
      const wacz = await this.generateWACZ();

      if (wacz) {
        if (this.isExternalDedupeStore) {
          await this.crawlState.updateDedupeSourceWACZ(wacz);
        }

        await this.crawlState.clearWACZFilename();

        if (this.storage && this.uploadAndDeleteLocal) {
          // set to delete before exit, but after uploading profile, if saving profile
          doDeleteDir = true;
        }
      }
    }

    // from here, actions that should happen on final crawler exit (not temp interrupt)
    if (!this.finalExit) {
      // if doDeleteDir is set, need to delete before exiting
      if (doDeleteDir) {
        await this.doDeleteDir();
      }
      return;
    }

    if (this.isExternalDedupeStore && !this.params.restartsOnError) {
      // commit crawl data to main index
      logger.info("Committing dedupe index", {}, "dedupe");
      await this.crawlState.commitDedupeDone();
    }

    // need to do this before deletion
    if (this.params.saveProfile && generateFiles) {
      const resource = await this.browser.saveProfile(
        this.params.saveProfile,
        this.storage,
        this.params.saveProfile,
      );
      if (resource && resource.path) {
        await this.crawlState.markProfileUploaded(resource);
      }
    }

    // this should second-to-last
    if (doDeleteDir) {
      await this.doDeleteDir();
    }

    // this should be last
    if (this.params.waitOnDone) {
      this.done = true;
      logger.info("All done, waiting for signal...");
      await this.crawlState.setStatus("done");

      // wait forever until signal
      await new Promise(() => {});
    }
  }

  async doDeleteDir() {
    await this.crawlState.setArchiveSize(0);

    logger.info(
      `Uploaded WACZ, deleting local data to free up space: ${this.collDir}`,
    );
    try {
      fs.rmSync(this.collDir, { recursive: true, force: true });
    } catch (e) {
      logger.warn(`Unable to clear ${this.collDir} before exit`, e);
    }
  }

  markBrowserCrashed() {
    this.interruptReason = InterruptReason.BrowserCrashed;
    this.browser.crashed = true;
  }

  async generateWACZ(): Promise<WACZ | null> {
    logger.info("Generating WACZ");
    await this.crawlState.setStatus("generate-wacz");

    // Get a list of the warcs inside
    const warcFileList = await fsp.readdir(this.archivesDir);

    // is finished (>0 pages and all pages written)
    const isFinished = await this.crawlState.isFinished();

    logger.info(`Num WARC Files: ${warcFileList.length}`);
    if (!warcFileList.length) {
      // if finished, just return
      if (isFinished || (await this.crawlState.isCrawlCanceled())) {
        return null;
      }
      // possibly restarted after committing, so assume done here!
      if ((await this.crawlState.numDone()) > 0) {
        return null;
      }
      // interrupt crawl otherwise
      await logger.fatal("No WARC Files, assuming crawl failed");
      return null;
    }

    const waczPath = path.join(this.collDir, this.params.collection + ".wacz");

    const streaming = !!this.storage;

    if (!streaming) {
      logger.debug("WACZ will be written to disk", { path: waczPath }, "wacz");
    } else {
      logger.debug("WACZ will be stream uploaded to remote storage");
    }

    logger.debug("End of log file in WACZ, storing logs to WACZ file");

    await logger.closeLog();

    const requires = await this.crawlState.getDupeDependentCrawls();

    const waczOpts: WACZInitOpts = {
      input: warcFileList.map((x) => path.join(this.archivesDir, x)),
      output: waczPath,
      pages: this.pagesDir,
      logDirectory: this.logDir,
      warcCdxDir: this.warcCdxDir,
      indexesDir: this.indexesDir,
      softwareString: this.infoString,
      requires,
    };

    if (process.env.WACZ_SIGN_URL) {
      waczOpts.signingUrl = process.env.WACZ_SIGN_URL;
      if (process.env.WACZ_SIGN_TOKEN) {
        waczOpts.signingToken = "bearer " + process.env.WACZ_SIGN_TOKEN;
      }
    }

    if (this.params.reportSkipped) {
      waczOpts.reportsDir = this.reportsDir;
    }

    if (this.params.title) {
      waczOpts.title = this.params.title;
    }

    if (this.params.description) {
      waczOpts.description = this.params.description;
    }

    try {
      const wacz = new WACZ(waczOpts, this.collDir);
      if (!streaming) {
        await wacz.generateToFile(waczPath);
      }

      if (this.storage) {
        await this.crawlState.setStatus("uploading-wacz");

        const targetFilename = await this.crawlState.getWACZFilename();

        await this.storage.uploadCollWACZ(wacz, targetFilename, isFinished);
      }
      return wacz;
    } catch (e) {
      await logger.interrupt(
        "Error creating / uploading WACZ",
        formatErr(e),
        "wacz",
        ExitCodes.UploadFailed,
      );
    }

    return null;
  }

  logMemory() {
    const memUsage = process.memoryUsage();
    const { heapUsed, heapTotal } = memUsage;
    this.maxHeapUsed = Math.max(this.maxHeapUsed || 0, heapUsed);
    this.maxHeapTotal = Math.max(this.maxHeapTotal || 0, heapTotal);
    logger.debug(
      "Memory",
      {
        maxHeapUsed: this.maxHeapUsed,
        maxHeapTotal: this.maxHeapTotal,
        ...memUsage,
      },
      "memoryStatus",
    );
  }

  async writeStats() {
    if (!this.params.logging.includes("stats")) {
      return;
    }

    const pendingPagesFull = await this.crawlState.getPendingList();
    const pending = pendingPagesFull.length;
    const pendingPages = pendingPagesFull.slice(0, 10);
    const crawled = await this.crawlState.numDone();
    const failed = await this.crawlState.numFailed();
    const total = await this.crawlState.numFound();
    const excluded = await this.crawlState.numExcluded();
    const limit = { max: this.pageLimit || 0, hit: this.limitHit };
    const stats = {
      crawled,
      total,
      pending,
      failed,
      excluded,
      limit,
      pendingPages,
    };

    logger.info("Crawl statistics", stats, "crawlStatus");
    this.logMemory();

    if (this.params.statsFilename) {
      try {
        await fsp.writeFile(
          this.params.statsFilename,
          JSON.stringify(stats, null, 2),
        );
      } catch (err) {
        logger.warn("Stats output failed", err);
      }
    }
  }

  pageSkipped(
    reason: string,
    loadDetails: Record<string, string>,
    data: PageState,
  ) {
    data.pageSkipped = true;
    logger.warn(
      reason,
      { ...loadDetails, loadState: data.loadState },
      "pageStatus",
    );
    throw new Error("logged");
  }

  pageFailed(msg: string, retry: number, msgData: LogDetails) {
    const retries = this.params.maxPageRetries;
    if (retry < retries) {
      logger.warn(
        msg + ": will retry",
        { retry, retries, ...msgData },
        "pageStatus",
      );
    } else {
      logger.error(
        msg + ": retry limit reached",
        { retry, retries, ...msgData },
        "pageStatus",
      );
    }
    throw new Error("logged");
  }

  async loadPage(
    page: Page,
    data: PageState,
    seed: ScopedSeed,
    cdp: CDPSession,
  ) {
    const { url, depth, retry, iframeContexts } = data;

    const logDetails = data.logDetails;

    // Attempt to load the page:
    // - Already tried direct fetch w/o browser before getting here, and that resulted in an HTML page or non-200 response
    //   so now loading using the browser
    // - If page.load() fails, but downloadResponse is set, then its a download, consider successful
    //   set page status to FULL_PAGE_LOADED (2)
    // - If page.load() fails, but firstResponse is set to CONTENT_LOADED (1) state,
    //   consider a slow page, proceed to link extraction, but skip behaviors, issue warning
    // - If page.load() fails otherwise and if failOnFailedSeed is set, fail crawl, otherwise fail page
    // - If page.load() succeeds, check if page url is a chrome-error:// page, fail page (and or crawl if failOnFailedSeed and seed)
    // - If at least one response, check if HTML, proceed with post-crawl actions only if HTML.

    let downloadResponse: HTTPResponse | null = null;
    let firstResponse: HTTPResponse | null = null;
    let fullLoadedResponse: HTTPResponse | null = null;

    // Detect if failure is actually caused by trying to load a non-page (eg. downloadable PDF),
    // store the downloadResponse, if any
    page.once("requestfailed", (req: HTTPRequest) => {
      downloadResponse = getDownloadResponse(req);
    });

    // store the first successful non-redirect response, even if page doesn't load fully
    const waitFirstResponse = (resp: HTTPResponse) => {
      if (!isRedirectStatus(resp.status())) {
        firstResponse = resp;
        // don't listen to any additional responses
        page.off("response", waitFirstResponse);
      }
    };

    const handleFirstLoadEvents = () => {
      page.on("response", waitFirstResponse);

      // store that domcontentloaded was finished
      page.once("domcontentloaded", () => {
        data.loadState = LoadState.CONTENT_LOADED;
      });
    };

    const gotoOpts = data.isHTMLPage
      ? this.gotoOpts
      : { waitUntil: "domcontentloaded" };

    logger.info("Awaiting page load", logDetails);

    const urlNoHash = url.split("#")[0];

    const fullRefresh = urlNoHash === page.url().split("#")[0];

    try {
      if (!fullRefresh) {
        handleFirstLoadEvents();
      }
      // store the page load response when page fully loads
      fullLoadedResponse = await page.goto(url, gotoOpts);

      if (fullRefresh) {
        logger.debug("Hashtag-only change, doing full page reload");

        handleFirstLoadEvents();

        fullLoadedResponse = await page.reload(gotoOpts);
      }
    } catch (e) {
      if (!(e instanceof Error)) {
        throw e;
      }
      const msg = e.message || "";

      // got firstResponse and content loaded, not a failure
      if (firstResponse && data.loadState == LoadState.CONTENT_LOADED) {
        // if timeout error, and at least got to content loaded, continue on
        logger.warn(
          "Page load timed out, loading but slowly, skipping behaviors",
          {
            msg,
            ...logDetails,
          },
        );
        data.skipBehaviors = true;
      } else if (!downloadResponse) {
        // log if not already log and rethrow, consider page failed
        if (msg !== "logged") {
          const loadState = data.loadState;

          if (msg.startsWith("net::ERR_BLOCKED_BY_RESPONSE")) {
            // excluded in recorder
            return this.pageSkipped(
              "Page Load Blocked, skipping",
              { msg },
              data,
            );
          } else {
            // treat as rate limit, page blocked
            data.rateLimitStatus = STATUS_CONNECTION_ERROR;

            return this.pageFailed("Page Load Failed", retry, {
              msg,
              url,
              loadState,
              ...logDetails,
            });
          }
        }
      }
    }

    const resp = fullLoadedResponse || downloadResponse || firstResponse;

    if (!resp) {
      return this.pageFailed("Page Load Failed, no response", retry, {
        url,
        ...logDetails,
      });
    }

    const respUrl = resp.url().split("#")[0];
    const pageUrl = page.url();
    const isChromeError = pageUrl.startsWith("chrome-error://");

    if (
      depth === 0 &&
      !isChromeError &&
      respUrl !== urlNoHash &&
      respUrl + "/" !== url &&
      !downloadResponse
    ) {
      const newUrl = respUrl;
      const origUrl = url;
      const seedId = data.seedId;

      if (
        !(await this.isInScope(seedId, { url: newUrl, depth, extraHops: 0 }))
      ) {
        let msg = "";
        if (this.params.addRedirectedSeeds) {
          data.seedId = await this.crawlState.addExtraSeed(
            this.seeds,
            this.numOriginalSeeds,
            data.seedId,
            respUrl,
          );
          msg = "Seed page redirected out of scope, adding redirected seed";
        } else {
          msg = "Seed page redirected out of scope, not adding new seed";
        }
        logger.info(msg, {
          origUrl,
          newUrl,
          seedId,
        });
      }
    }

    const status = resp.status();
    data.status = status;

    if (!isChromeError && data.rateLimitStatus) {
      logger.warn(
        "Page possibly rate limited, retrying",
        { url, status, ...logDetails },
        "pageStatus",
      );
      throw new Error("logged");
    }

    let failed = isChromeError;

    if (this.params.failOnInvalidStatus && status >= 400) {
      // Handle 4xx or 5xx response as a page load error
      failed = true;
    }

    if (failed) {
      const failText = resp.request().failure()?.errorText;
      if (isChromeError && failText === "net::ERR_HTTP_RESPONSE_CODE_FAILURE") {
        data.noRetries = true;
        logger.warn(
          "Page is an empty non-200 response, not retrying",
          { url, status, ...logDetails },
          "pageStatus",
        );
        throw new Error("logged");
      }

      return this.pageFailed(
        isChromeError ? "Page Crashed on Load" : "Page Invalid Status",
        retry,
        { url, status, ...logDetails },
      );
    }

    const contentType = resp.headers()["content-type"];

    if (contentType) {
      data.mime = contentType.split(";")[0];
      data.isHTMLPage = isHTMLMime(data.mime);
    } else {
      // guess that its html if it fully loaded as a page
      data.isHTMLPage = !!fullLoadedResponse;
    }

    // Full Page Loaded if:
    // - it was a download response
    // - page.load() succeeded
    // but not:
    // - if first response was received, but not fully loaded
    if (fullLoadedResponse || downloadResponse) {
      data.loadState = LoadState.FULL_PAGE_LOADED;
    }

    if (!isChromeError && pageUrl !== urlNoHash) {
      if (!(await this.crawlState.addToUserSet(pageUrl))) {
        return this.pageSkipped(
          "Page dynamically changed to seen page, skipping",
          { pageUrl, url },
          data,
        );
      }
    }

    if (!data.isHTMLPage) {
      logger.info(
        "Non-HTML Page URL, skipping all post-crawl actions",
        { isDownload: !!downloadResponse, mime: data.mime, ...logDetails },
        "pageStatus",
      );
      return;
    }

    const { seedId, extraHops } = data;

    if (!seed) {
      logger.error(
        "Seed not found, likely invalid crawl state - skipping link extraction and behaviors",
        { seedId, ...logDetails },
      );
      return;
    }

    await this.checkCF(page, logDetails);

    await this.netIdle(page, logDetails);

    // allow failing crawl via script only within awaitPageLoad()
    data.contentCheckAllowed = true;

    await this.awaitPageLoad(page.mainFrame(), logDetails);

    data.contentCheckAllowed = false;

    // skip extraction if at max depth
    if (seed.isAtMaxDepth(depth, extraHops)) {
      logger.debug("Skipping Link Extraction, At Max Depth", {}, "links");
      return;
    }

    logger.debug(
      "Extracting links",
      { selectors: this.params.selectLinks, ...logDetails },
      "links",
    );

    data.linksStarted = true;

    await this.extractLinks(
      cdp,
      iframeContexts,
      this.params.selectLinks,
      logDetails,
    );
  }

  async netIdle(page: Page, details: LogDetails) {
    if (!this.params.netIdleWait) {
      return;
    }
    // in case page starts loading via fetch/xhr immediately after page load,
    // we want to ensure we don't exit too early
    await sleep(0.5);

    try {
      await this.browser.waitForNetworkIdle(page, {
        timeout: this.params.netIdleWait * 1000,
        concurrency: this.params.netIdleMaxRequests,
      });
    } catch (e) {
      logger.debug("waitForNetworkIdle timed out, ignoring", details);
      // ignore, continue
    }
  }

  async awaitPageLoad(frame: Frame, logDetails: LogDetails) {
    if (this.params.behaviorOpts) {
      try {
        await timedRun(
          frame.evaluate(
            "self.__bx_behaviors && self.__bx_behaviors.awaitPageLoad();",
          ),
          PAGE_OP_TIMEOUT_SECS * 4,
          "Custom page load check timed out",
          logDetails,
        );
      } catch (e) {
        logger.warn("Waiting for custom page load failed", e, "behavior");
      }
    }

    if (this.params.postLoadDelay) {
      logger.info("Awaiting post load delay", {
        seconds: this.params.postLoadDelay,
      });
      await sleep(this.params.postLoadDelay);
    }
  }

  async extractLinks(
    cdp: CDPSession,
    iframeContexts: Set<number>,
    selectors: ExtractSelector[],
    logDetails: LogDetails,
  ) {
    try {
      for (const { selector, extract, attrOnly } of selectors) {
        const expression = `
self.__bx_behaviors.extractLinks(${JSON.stringify(selector)}, ${JSON.stringify(
          extract,
        )}, ${attrOnly});\
`;
        const results = await Promise.allSettled(
          Array.from(iframeContexts, (ctx) =>
            this.runInExecContext(
              expression,
              cdp,
              ctx,
              "link extraction",
              logDetails,
              "links",
            ),
          ),
        );

        for (const res of results) {
          const { status, reason }: { status: string; reason?: unknown } = res;
          if (status === "rejected") {
            logger.warn(
              "Link extraction partially failed",
              { reason: formatErr(reason), ...logDetails },
              "behavior",
            );
          }
        }
      }
    } catch (e) {
      logger.warn("Link Extraction failed", e, "links");
    }
  }

  async queueInScopeUrls({
    seedId,
    urls,
    depth,
    extraHops = 0,
    noOOS = false,
    pageUrl = undefined,
    ignoreScope = false,
    logDetails = {},
  }: {
    seedId: number;
    urls: string[];
    depth: number;
    extraHops?: number;
    noOOS?: boolean;
    pageUrl?: string;
    ignoreScope?: boolean;
    logDetails?: LogDetails;
  }) {
    try {
      depth += 1;

      // new number of extra hops, set if this hop is out-of-scope (oos)
      const newExtraHops = extraHops + 1;

      for (const possibleUrl of urls) {
        const res = this.getScope(
          seedId,
          {
            url: possibleUrl,
            extraHops: newExtraHops,
            depth,
            noOOS,
            pageUrl,
            ignoreScope,
          },
          logDetails,
        );

        if (!res) {
          logger.warn(
            "Skipping Link; not in scope",
            { url: possibleUrl },
            "links",
          );
          this.writeSkippedPage(
            possibleUrl,
            seedId,
            depth,
            SkippedReason.OutOfScope,
          );
          continue;
        }

        const { url, isOOS } = res;

        if (url) {
          await this.queueUrl({
            seedId,
            url,
            depth,
            extraHops: isOOS ? newExtraHops : extraHops,
            logDetails,
            ignoreScope,
          });
        }
      }
    } catch (e) {
      logger.error("Queuing Error", e, "links");
    }
  }

  async checkCF(page: Page, logDetails: LogDetails) {
    try {
      logger.debug("Check CF Blocking", logDetails);

      while (
        await timedRun(
          page.$("div.cf-browser-verification.cf-im-under-attack"),
          PAGE_OP_TIMEOUT_SECS,
          "Cloudflare check timed out",
          logDetails,
          "general",
          true,
        )
      ) {
        logger.debug(
          "Cloudflare Check Detected, waiting for reload...",
          logDetails,
        );
        await sleep(5.5);
      }
    } catch (e) {
      //logger.warn("Check CF failed, ignoring");
    }
  }

  async queueUrl({
    seedId,
    url,
    depth,
    extraHops,
    logDetails = {},
    ts = 0,
    pageid = undefined,
    ignoreScope = false,
  }: {
    seedId: number;
    url: string;
    depth: number;
    extraHops: number;
    logDetails?: LogDetails;
    ts?: number;
    pageid?: string;
    ignoreScope?: boolean;
  }) {
    if (this.limitHit) {
      logger.debug(
        "Page URL not queued, at page limit",
        { url, ...logDetails },
        "links",
      );
      this.writeSkippedPage(url, seedId, depth, SkippedReason.PageLimit);
      return false;
    }

    if (
      this.params.robots &&
      (await isDisallowedByRobots(url, logDetails, this.params.robotsAgent))
    ) {
      if (depth > 0) {
        logger.debug(
          "Page URL not queued, disallowed by robots.txt",
          { url, ...logDetails },
          "links",
        );
      } else {
        logger.error(
          "Seed Page URL not queued, disallowed by robots.txt, may result in empty crawl",
          { url, ...logDetails },
          "links",
        );
      }
      this.writeSkippedPage(url, seedId, depth, SkippedReason.RobotsTxt);
      return false;
    }

    const result = await this.crawlState.addToQueue(
      { url, seedId, depth, extraHops, ts, pageid, ignoreScope },
      this.queuePageLimit,
    );

    switch (result) {
      case QueueState.ADDED:
        logger.debug("Queued new page URL", { url, ...logDetails }, "links");
        return true;

      case QueueState.LIMIT_HIT:
        logger.debug(
          "Page URL not queued, at page limit",
          { url, ...logDetails },
          "links",
        );
        if (!this.limitHit && depth === 0) {
          logger.error(
            "Page limit reached when adding URL list, some URLs not crawled.",
          );
        }
        this.limitHit = true;
        this.writeSkippedPage(url, seedId, depth, SkippedReason.PageLimit);
        return false;

      case QueueState.DUPE_URL:
        logger.debug(
          "Page URL not queued, already seen",
          { url, ...logDetails },
          "links",
        );
        return false;
    }

    return false;
  }

  async initPages(filename: string, title: string, isReport: boolean = false) {
    let fh = null;

    try {
      await fsp.mkdir(isReport ? this.reportsDir : this.pagesDir, {
        recursive: true,
      });

      const createNew = !fs.existsSync(filename);

      fh = fs.createWriteStream(filename, { flags: "a" });

      if (createNew) {
        const header: Record<string, string> = {
          format: "json-pages-1.0",
          id: "pages",
          title,
        };
        header.hasText = this.params.text.includes("to-pages") + "";
        if (this.params.text.length) {
          logger.debug("Text Extraction: " + this.params.text.join(","));
        } else {
          logger.debug("Text Extraction: None");
        }
        fh.write(JSON.stringify(header) + "\n");
      }
    } catch (err) {
      logger.error(`"${filename}" creation failed`, err);
    }
    return fh;
  }

  protected pageEntryForRedis(
    entry: Record<string, string | number | boolean | object>,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    state: PageState,
  ) {
    return entry;
  }

  async writePage(state: PageState) {
    const {
      pageid,
      url,
      depth,
      title,
      text,
      loadState,
      mime,
      favicon,
      status,
    } = state;

    const row: PageEntry = { id: pageid, url, title, loadState };

    let { ts } = state;
    if (!ts) {
      ts = new Date();
      if (!this.params.dryRun) {
        logger.warn(
          "Page date missing, setting to now",
          { url, ts },
          "pageStatus",
        );
      }
    }

    row.ts = ts.toISOString();

    if (mime) {
      row.mime = mime;
    }

    if (status) {
      row.status = status;
    }

    if (depth === 0) {
      row.seed = true;
    }

    if (Number.isInteger(depth)) {
      row.depth = depth;
    }

    if (favicon) {
      row.favIconUrl = favicon;
    }

    if (this.params.writePagesToRedis) {
      await this.crawlState.writeToPagesQueue(
        this.pageEntryForRedis(row, state),
      );
    }

    if (text && this.textInPages) {
      row.text = text;
    }

    const processedRow = JSON.stringify(row) + "\n";

    const pagesFH = depth > 0 ? this.extraPagesFH : this.pagesFH;

    if (!pagesFH) {
      logger.error("Can't write pages, missing stream", {}, "pageStatus");
      return;
    }

    try {
      pagesFH.write(processedRow);
    } catch (err) {
      logger.warn(
        "Page append failed",
        { pagesFile: depth > 0 ? this.otherPagesFile : this.seedPagesFile },
        "pageStatus",
      );
    }
  }

  writeSkippedPage(
    url: string,
    seedId: number,
    depth: number,
    reason: SkippedReason,
  ) {
    if (!this.params.reportSkipped) {
      return;
    }

    const seedUrl = this.seeds[seedId]?.url || "";

    const ts = new Date();

    let seed = false;
    if (depth === 0) {
      seed = true;
    }

    const row = { url, seedUrl, depth, seed, reason, ts: ts.toISOString() };
    const processedRow = JSON.stringify(row) + "\n";

    if (!this.skippedPagesFH) {
      logger.error(
        "Can't write skipped pages, missing stream",
        {},
        "pageStatus",
      );
      return;
    }

    try {
      this.skippedPagesFH.write(processedRow);
    } catch (err) {
      logger.warn(
        "Page append failed",
        { pagesFile: this.skippedPagesFile },
        "pageStatus",
      );
    }
  }

  async createSitemapper() {
    if (
      (this.params.scopeType === "page" ||
        this.params.scopeType === "page-spa") &&
      !this.params.extraHops
    ) {
      logger.info("Single page crawl, skipping sitemap", {}, "sitemap");
      return null;
    }

    if (await this.crawlState.isSitemapDone()) {
      logger.info("Sitemap already processed, skipping", {}, "sitemap");
      return null;
    }

    const fromDate = this.params.sitemapFromDate
      ? new Date(this.params.sitemapFromDate)
      : undefined;
    const toDate = this.params.sitemapToDate
      ? new Date(this.params.sitemapToDate)
      : undefined;
    const headers = this.headers;

    logger.info(
      "Fetching sitemap",
      { from: fromDate || "<any date>", to: fromDate || "<any date>" },
      "sitemap",
    );
    const limit = this.queuePageLimit;
    const workers = this.params.sitemapWorkers;

    const sitemapper = new SitemapReader({
      headers,
      fromDate,
      toDate,
      limit,
      workers,
    });

    let power = 1;

    sitemapper.on("end", () => {
      logger.info(
        "Sitemap Parsing Finished",
        { urlsFound: sitemapper.count, limitHit: sitemapper.atLimit() },
        "sitemap",
      );
      this.crawlState
        .markSitemapDone()
        .catch((e) => logger.warn("Error marking sitemap done", e));
    });

    sitemapper.on("url", ({ url, seedId }) => {
      const count = sitemapper.count;
      if (count % 10 ** power === 0) {
        if (count % 10 ** (power + 1) === 0 && power <= 3) {
          power++;
        }
        const sitemapsQueued = sitemapper.getSitemapsQueued();
        const pending = sitemapper.getNumPending();
        logger.debug(
          "Sitemap URLs processed so far",
          { count, sitemapsQueued, pending },
          "sitemap",
        );
      }
      this.queueInScopeUrls({
        seedId,
        urls: [url],
        depth: 0,
        extraHops: 0,
        noOOS: true,
      }).catch((e) => logger.warn("Error queuing urls", e, "links"));
    });

    return sitemapper;
  }

  async combineWARC() {
    logger.info("Generating Combined WARCs");
    await this.crawlState.setStatus("generate-warc");

    // Get the list of created Warcs
    const warcLists = await fsp.readdir(this.archivesDir);

    logger.debug(`Combining ${warcLists.length} WARCs...`);

    const fileSizeObjects = []; // Used to sort the created warc by fileSize

    // Go through a list of the created works and create an array sorted by their filesize with the largest file first.
    for (let i = 0; i < warcLists.length; i++) {
      const fileName = path.join(this.archivesDir, warcLists[i]);
      const fileSize = await getFileSize(fileName);
      fileSizeObjects.push({ fileSize: fileSize, fileName: fileName });
      fileSizeObjects.sort((a, b) => b.fileSize - a.fileSize);
    }

    const generatedCombinedWarcs = [];

    // Used to name combined warcs, default to -1 for first increment
    let combinedWarcNumber = -1;

    // write combine WARC to collection root
    let combinedWarcFullPath = "";

    // fileHandler
    let fh = null;

    // Iterate through the sorted file size array.
    for (let j = 0; j < fileSizeObjects.length; j++) {
      // if need to rollover to new warc
      let doRollover = false;

      // set to true for first warc
      if (combinedWarcNumber < 0) {
        doRollover = true;
      } else {
        // Check the size of the existing combined warc.
        const currentCombinedWarcSize = await getFileSize(combinedWarcFullPath);

        //  If adding the current warc to the existing combined file creates a file smaller than the rollover size add the data to the combinedWarc
        const proposedWarcSize =
          fileSizeObjects[j].fileSize + currentCombinedWarcSize;

        doRollover = proposedWarcSize >= this.params.rolloverSize;
      }

      if (doRollover) {
        // If adding the current warc to the existing combined file creates a file larger than the rollover size do the following:
        // 1. increment the combinedWarcNumber
        // 2. create the name of the new combinedWarcFile
        // 3. Write the header out to the new file
        // 4. Write out the current warc data to the combinedFile
        combinedWarcNumber = combinedWarcNumber + 1;

        const combinedWarcName = `${this.params.collection}_${combinedWarcNumber}.warc.gz`;

        // write combined warcs to root collection dir as they're output of a collection (like wacz)
        combinedWarcFullPath = path.join(this.collDir, combinedWarcName);

        if (fh) {
          fh.end();
        }

        fh = fs.createWriteStream(combinedWarcFullPath, { flags: "a" });

        generatedCombinedWarcs.push(combinedWarcName);

        const warcBuffer = await createWARCInfo(combinedWarcName);
        fh.write(warcBuffer);
      }

      logger.debug(`Appending WARC ${fileSizeObjects[j].fileName}`);

      const reader = fs.createReadStream(fileSizeObjects[j].fileName);

      const p = new Promise<void>((resolve) => {
        reader.on("end", () => resolve());
      });

      if (fh) {
        reader.pipe(fh, { end: false });
      }

      await p;
    }

    if (fh) {
      fh.end();
    }

    logger.debug(`Combined WARCs saved as: ${generatedCombinedWarcs}`);
  }

  async serializeConfig(done = false) {
    switch (this.params.saveState) {
      case "never":
        return;

      case "partial":
        if (!done) {
          return;
        }
        if (await this.crawlState.isFinished()) {
          return;
        }
        break;

      case "always":
      default:
        break;
    }

    const now = new Date();

    if (!done) {
      // if not done, save state only after specified interval has elapsed
      if (
        secondsElapsed(this.lastSaveTime, now) < this.params.saveStateInterval
      ) {
        return;
      }
    }

    this.lastSaveTime = now.getTime();

    const crawlDir = path.join(this.collDir, "crawls");

    await fsp.mkdir(crawlDir, { recursive: true });

    const filenameOnly = `${interpolateFilename("@ts-@id", this.crawlId)}.yaml`;

    const filename = path.join(crawlDir, filenameOnly);

    const state = await this.crawlState.serialize();

    if (this.origConfig) {
      this.origConfig.state = state;
    }

    try {
      const res = yaml.dump(this.origConfig, { lineWidth: -1 });
      logger.info(`Saving crawl state to: ${filename}`);
      await fsp.writeFile(filename, res);
    } catch (e) {
      logger.error(`Failed to write save state file: ${filename}`, e);
      return;
    }

    if (!this.saveStateFiles.includes(filename)) {
      this.saveStateFiles.push(filename);
    }

    if (this.saveStateFiles.length > this.params.saveStateHistory) {
      const oldFilename = this.saveStateFiles.shift();
      logger.info(`Removing old save-state: ${oldFilename}`);
      try {
        await fsp.unlink(oldFilename || "");
      } catch (e) {
        logger.error(`Failed to delete old save state file: ${oldFilename}`);
      }
    }

    if (this.storage && done && this.params.saveState === "always") {
      await this.storage.uploadFile(filename, filenameOnly);
    }
  }

  getWarcPrefix(defaultValue = "") {
    let warcPrefix =
      process.env.WARC_PREFIX || this.params.warcPrefix || defaultValue;

    if (warcPrefix) {
      warcPrefix += "-" + this.crawlId + "-";
    }

    return warcPrefix;
  }

  createExtraResourceWarcWriter(resourceName: string, gzip = true) {
    const filenameBase = `${this.getWarcPrefix()}${resourceName}-$ts`;

    return this.createWarcWriter(filenameBase, gzip, { resourceName });
  }

  createWarcWriter(
    filenameBase: string,
    gzip: boolean,
    logDetails: Record<string, string>,
  ) {
    const filenameTemplate = `${filenameBase}.warc${gzip ? ".gz" : ""}`;
    const useSHA1 = this.params.useSHA1;

    return new WARCWriter({
      archivesDir: this.archivesDir,
      warcCdxDir: this.warcCdxDir,
      filenameTemplate,
      rolloverSize: this.params.rolloverSize,
      gzip,
      useSHA1,
      logDetails,
    });
  }

  createRecorder(id: number): Recorder | null {
    if (!this.recording) {
      return null;
    }

    const filenameBase = `${this.getWarcPrefix("rec")}$ts-${id}`;

    const writer = this.createWarcWriter(filenameBase, true, {
      id: id.toString(),
    });

    const res = new Recorder({
      workerid: id,
      crawler: this,
      writer,
    });

    this.browser.recorders.push(res);
    return res;
  }
}

function getDownloadResponse(req: HTTPRequest) {
  try {
    if (!req.isNavigationRequest()) {
      return null;
    }

    const failure = req.failure();
    const failureText = (failure && failure.errorText) || "";
    if (
      failureText !== "net::ERR_ABORTED" ||
      req.resourceType() !== "document"
    ) {
      return null;
    }

    const resp = req.response();

    if (!resp) {
      return null;
    }

    const headers = resp.headers();

    if (
      headers["content-disposition"] ||
      (headers["content-type"] && !isHTMLMime(headers["content-type"]))
    ) {
      return resp;
    }
  } catch (e) {
    // ignore
  }

  return null;
}

function isYoutubeWatchPage(url: string) {
  const parsed = new URL(url);
  if (parsed.host.match(/(www.)?youtu.be/)) {
    return true;
  }
  if (parsed.host.match(/(www.)?(youtube.com|youtube-nocookie.com)/)) {
    return (
      parsed.pathname === "/watch" || parsed.pathname.startsWith("/shorts")
    );
  }
  return false;
}

async function ytdlpInfo(url: string): Promise<YtdlpResponse | undefined> {
  let subprocess;
  try {
    subprocess = await execFile("yt-dlp", [
      // --no-js-runtimes followed by --js-runtimes is so that we
      // can skip the default deno runtime and force the use of node.
      "--no-js-runtimes",
      "--js-runtimes",
      "node",
      // dumps to stdout, as opposed to --write-info-json,
      // which writes to disk.
      "--dump-json",
      // --skip-download ensures we only fetch metadata.
      "--skip-download",
      url,
    ]);
  } catch (e) {
    logger.error(`Unable to fetch metadata for video at URL ${url}`, e);
    return;
  }

  try {
    return JSON.parse(subprocess.stdout);
  } catch (e) {
    logger.error(`yt-dlp returned invalid JSON for video at url ${url}`, e);
    return;
  }
}

function youtubeId(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed) {
    return;
  }
  // https://youtu.be/videoid
  if (parsed.hostname.match(/(www.?)youtu.be/)) {
    return parsed.pathname.replace(/^\//, "");
  }
  if (parsed.hostname.match(/(www.)youtube.com/)) {
    // https://www.youtube.com/watch?v=videoid
    if (parsed.pathname === "/watch") {
      return parsed.searchParams.get("v") || undefined;
    }
    // https://www.youtube.com/embed/videoid
    if (parsed.pathname.startsWith("/embed")) {
      return parsed.pathname.replace(/^\/embed\//, "");
    }
  }
}

import child_process from "child_process";
import fs from "fs";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import util from "util";

import { logger } from "./util/logger.js";
import { getProxyForUrl } from "./util/proxy.js";
import { WARCWriter } from "./util/warcwriter.js";

import { WARCRecord } from "warcio";

const execFile = util.promisify(child_process.execFile);

type YtdlpFormat = {
  protocol: string;
  format: string;
  url: string;
};

export type VideoMetadata = {
  format: string;
  url: string;
  videoId?: string;
};

export type YtdlpOptions = {
  format?: string;
};

export type YtdlpRequest = {
  metadata: VideoMetadata;
  options: YtdlpOptions;
};

export type YtdlpResponse = {
  formats: YtdlpFormat[];
};

function proxyUrl(url: string): string {
  const proxyConfig = getProxyForUrl(url);
  if (proxyConfig) {
    return proxyConfig.proxyUrl;
  } else {
    // yt-dlp accepts an empty string to mean no proxy
    return "";
  }
}

export async function ytdlpInfo(
  url: string,
): Promise<YtdlpResponse | undefined> {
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
      // Make sure to use the configured proxy
      "--proxy",
      proxyUrl(url),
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

export async function runYtdlp(
  url: string,
  requests: YtdlpRequest[],
  writer: WARCWriter,
  downloadsDir: string,
  cookies: string | undefined,
): Promise<VideoMetadata[]> {
  const metadata = [];

  let cookiedir;
  let cookiefile;
  if (cookies) {
    cookiedir = await mkdtemp(join(downloadsDir, "cookies-"));
    cookiefile = join(cookiedir, "cookies.txt");
  }

  for (const request of requests) {
    switch (request.metadata.format) {
      case "youtube":
        await ytdlpYoutube(
          url,
          request.metadata.url,
          request.metadata.videoId!,
          writer,
          downloadsDir,
          cookiefile,
          request.options,
        );
        metadata.push(request.metadata);
        break;
      default:
        logger.warn("Unrecognized video format passed", {
          format: request.metadata.format,
          url,
        });
    }
  }

  if (cookiedir) {
    await rm(cookiedir, { recursive: true });
  }

  return metadata;
}

async function ytdlpYoutube(
  url: string,
  targetUrl: string,
  videoId: string,
  writer: WARCWriter,
  downloadsDir: string,
  cookies: string | undefined,
  options: YtdlpOptions = {},
): Promise<void> {
  const videoPath = `${downloadsDir}/${videoId}.mp4`;
  logger.info("Downloading YouTube video", { videoId });

  try {
    await ytdlpDownload(url, videoPath, cookies, options);
  } catch (e) {
    logger.error(`Failed to download video at URL ${url}`, e);
    return;
  }

  const reader = fs.createReadStream(videoPath);
  const record = WARCRecord.create(
    {
      url: targetUrl,
      date: new Date().toISOString(),
      type: "resource",
      warcHeaders: { "Content-Type": "video/mp4" },
    },
    reader,
  );
  writer.writeSingleRecord(record, () => fs.rmSync(videoPath));

  logger.info("YouTube video written", { videoId });
}

export async function ytdlpDownload(
  url: string,
  path: string,
  cookies: string | undefined,
  options: YtdlpOptions = {},
) {
  const args = [
    // --no-js-runtimes followed by --js-runtimes is so that we
    // can skip the default deno runtime and force the use of node.
    "--no-js-runtimes",
    "--js-runtimes",
    "node",
  ];

  if (options.format === "video/mp4") {
    // Downloads best MP4-compatible audio/video and remuxes into
    // a single MP4 file
    args.push("--preset-alias", "mp4");
  }

  if (cookies) {
    args.push("--cookies", cookies);
  }

  args.push(
    // Make sure to use the configured proxy
    "--proxy",
    proxyUrl(url),
    url,
    // Output to a known path
    "--output",
    path,
  );

  logger.info("yt-dlp running with args", { args });
  return execFile("yt-dlp", args);
}

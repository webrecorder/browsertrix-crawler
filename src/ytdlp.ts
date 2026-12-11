import child_process from "child_process";
import fs from "fs";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

export type MediaMetadata = {
  mediaType: string;
  url: string;
  videoId?: string;
  selector?: string;
  replaceWith?: string;
};

type MediaRequest = {
  mediaType: string;
  url: string;
  videoId?: string;
};

export type YtdlpOptions = {
  format?: string;
};

export type YtdlpRequest = {
  request: MediaRequest;
  options: YtdlpOptions;
};

type YtdlpVersion = {
  version: string;
};

export type YtdlpResponse = {
  formats: YtdlpFormat[];
  _version: YtdlpVersion;
};

type ToolMetadata = {
  name: string;
  rawToolOutput: object;
  version: string;
};

// The type written into urn:mediainfo
export type MediaInfo = {
  media: MediaMetadata[];
  toolMetadata?: ToolMetadata[];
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
): Promise<ToolMetadata[]> {
  let cookiedir;
  let cookiefile;
  if (cookies) {
    cookiedir = await mkdtemp(join(downloadsDir, "cookies-"));
    cookiefile = join(cookiedir, "cookies.txt");
  }

  const metadata = [];

  for (const config of requests) {
    let filename;
    let infojson;
    switch (config.request.mediaType) {
      case "youtube":
        filename = `${config.request.videoId!}.mp4`;
        infojson = await ytdlpSingle(
          url,
          config.request.url,
          filename,
          writer,
          downloadsDir,
          cookiefile,
          config.options,
        );
        if (infojson) {
          metadata.push(infojson);
        }
        break;
      case "genericSingle":
        filename = `video.mp4`;
        infojson = await ytdlpSingle(
          url,
          config.request.url,
          filename,
          writer,
          downloadsDir,
          cookiefile,
          config.options,
        );
        if (infojson) {
          metadata.push(infojson);
        }
        break;
      default:
        logger.warn("Unrecognized video format passed", {
          format: config.request.mediaType,
          url,
        });
    }
  }

  if (cookiedir) {
    await rm(cookiedir, { recursive: true });
  }

  return metadata;
}

async function ytdlpSingle(
  url: string,
  targetUrl: string,
  filename: string,
  writer: WARCWriter,
  downloadsDir: string,
  cookies: string | undefined,
  options: YtdlpOptions = {},
): Promise<ToolMetadata | undefined> {
  const videoDir = await mkdtemp(join(downloadsDir, "media-"));
  const videoPath = `${videoDir}/${filename}`;
  logger.info("Downloading single video");

  try {
    await ytdlpDownload(url, videoPath, cookies, options);
  } catch (e) {
    logger.error(`Failed to download video at URL ${url}`, e);
    return;
  }

  // yt-dlp doesn't let the filename for the infojson be specified;
  // it just uses the output filename with the extension replaced by
  // .info.json.
  const infojsonPath = videoPath.replace(/\.mp4$/, ".info.json");
  let metadata = undefined;
  if (fs.existsSync(infojsonPath)) {
    const infoJsonRaw = await readFile(infojsonPath, "utf8");
    const infoJson = JSON.parse(infoJsonRaw);
    metadata = {
      name: "yt-dlp",
      version: infoJson._version.version,
      rawToolOutput: infoJson,
    };
  } else {
    logger.warn("infojson not found at expected path", { path: infojsonPath });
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
  writer.writeSingleRecord(record, () =>
    fs.rmSync(videoDir, { recursive: true }),
  );

  logger.info("Single video written");
  return metadata;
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
    "--write-info-json",
  );

  logger.info("yt-dlp running with args", { args });
  return execFile("yt-dlp", args);
}

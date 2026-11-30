import child_process from "child_process";
import fs from "fs";
import util from "util";

import { logger } from "./util/logger.js";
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

export type YtdlpResponse = {
  formats: YtdlpFormat[];
};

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
  targetUrl: string,
  metadata: VideoMetadata[],
  writer: WARCWriter,
  downloadsDir: string,
  options: YtdlpOptions = {},
): Promise<void> {
  for (const video of metadata) {
    switch (video.format) {
      case "youtube":
        await ytdlpYoutube(
          url,
          targetUrl,
          video.videoId!,
          writer,
          downloadsDir,
          options,
        );
        break;
      default:
        logger.warn("Unrecognized video format passed", {
          format: video.format,
          url,
        });
    }
  }
}

async function ytdlpYoutube(
  url: string,
  targetUrl: string,
  videoId: string,
  writer: WARCWriter,
  downloadsDir: string,
  options: YtdlpOptions = {},
): Promise<void> {
  const videoPath = `${downloadsDir}/${videoId}.mp4`;
  logger.info("Downloading YouTube video", { videoId });

  try {
    await ytdlpDownload(url, videoPath, options);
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

  args.push(
    url,
    // Output to a known path
    "--output",
    path,
  );

  logger.info("yt-dlp running with args", { args });
  return execFile("yt-dlp", args);
}

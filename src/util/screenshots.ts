import sharp from "sharp";

import { logger, formatErr } from "./logger.js";
import { Browser } from "./browser.js";
import { Page, Viewport } from "puppeteer-core";
import { PageState } from "./state.js";
import { WARCWriter } from "./warcwriter.js";

// ============================================================================

type ScreenShotDesc = {
  type: "png" | "jpeg";
  omitBackground: boolean;
  fullPage: boolean;
  encoding: "binary";
};

type ScreeshotType = "view" | "thumbnail" | "fullPage" | "fullPageFinal";

export const screenshotTypes: Record<string, ScreenShotDesc> = {
  view: {
    type: "png",
    omitBackground: true,
    fullPage: false,
    encoding: "binary",
  },
  thumbnail: {
    type: "jpeg",
    omitBackground: true,
    fullPage: false,
    encoding: "binary",
  },
  fullPage: {
    type: "png",
    omitBackground: true,
    fullPage: true,
    encoding: "binary",
  },
  fullPageFinal: {
    type: "png",
    omitBackground: true,
    fullPage: true,
    encoding: "binary",
  },
};

export type ScreenshotOpts = {
  browser: Browser;
  page: Page;
  url: string;
  writer: WARCWriter;
};

export class Screenshots {
  browser: Browser;
  page: Page;
  url: string;
  writer: WARCWriter;

  constructor({ browser, page, writer, url }: ScreenshotOpts) {
    this.browser = browser;
    this.page = page;
    this.url = url;
    this.writer = writer;
  }

  async take(
    screenshotType: ScreeshotType = "view",
    state: PageState | null = null,
  ) {
    const viewport = this.page.viewport();
    const setViewport =
      screenshotType !== "fullPage" && screenshotType !== "fullPageFinal";
    try {
      if (setViewport) {
        await this.browser.setViewport(this.page, {
          width: 1920,
          height: 1080,
        });
      }
      const options = screenshotTypes[screenshotType];
      const screenshotBuffer = Buffer.from(await this.page.screenshot(options));
      if (state && screenshotType === "view") {
        state.screenshotView = screenshotBuffer;
      }
      this.writer.writeNewResourceRecord(
        {
          buffer: screenshotBuffer,
          resourceType: screenshotType,
          contentType: "image/" + options.type,
          url: this.url,
        },
        {
          resource: "screenshot",
          type: screenshotType,
          url: this.url,
          filename: this.writer.filename,
        },
        "screenshots",
      );
      // logger.info(
      //   `Screenshot (type: ${screenshotType}) for ${this.url} written to ${this.writer.filename}`,
      // );
    } catch (e) {
      logger.error(
        "Taking screenshot failed",
        { page: this.url, type: screenshotType, ...formatErr(e) },
        "screenshots",
      );
    } finally {
      if (setViewport) {
        await this.restoreViewport(viewport);
      }
    }
  }

  async takeFullPage() {
    await this.take("fullPage");
  }

  async takeFullPageFinal() {
    await this.take("fullPageFinal");
  }

  async takeThumbnail() {
    const screenshotType = "thumbnail";
    const viewport = this.page.viewport();
    try {
      await this.browser.setViewport(this.page, { width: 1920, height: 1080 });
      const options = screenshotTypes[screenshotType];
      const screenshotBuffer = await this.page.screenshot(options);
      const thumbnailBuffer = await sharp(screenshotBuffer)
        // 16:9 thumbnail
        .resize(640, 360)
        .toBuffer();
      this.writer.writeNewResourceRecord(
        {
          buffer: thumbnailBuffer,
          resourceType: screenshotType,
          contentType: "image/" + options.type,
          url: this.url,
        },
        {
          resource: "screenshot",
          type: screenshotType,
          url: this.url,
          filename: this.writer.filename,
        },
        "screenshots",
      );
    } catch (e) {
      logger.error(
        "Taking screenshot failed",
        { page: this.url, type: screenshotType, ...formatErr(e) },
        "screenshots",
      );
    } finally {
      await this.restoreViewport(viewport);
    }
  }

  // restore the viewport the page had before the 1920x1080 screenshot viewport,
  // eg. the --mobileDevice viewport, so later screenshots and behaviors use it
  async restoreViewport(viewport: Viewport | null) {
    if (!viewport) {
      return;
    }
    try {
      await this.browser.setViewport(this.page, viewport);
    } catch (e) {
      logger.warn(
        "Restoring viewport after screenshot failed",
        { page: this.url, ...formatErr(e) },
        "screenshots",
      );
    }
  }
}

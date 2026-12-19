import child_process from "child_process";
import fs from "fs";
import path from "path";
import { PNG } from "pngjs";
import { WARCParser } from "warcio";

// screenshot

function screenshotWarcExists(name: string) {
  const warcList = fs.readdirSync(`test-crawls/collections/${name}/archive/`);

  for (const warc of warcList) {
    if (warc.startsWith("screenshots-")) {
      return true;
    }
  }

  return false;
}

test("ensure basic crawl run with --screenshot passes", async () => {
  child_process.execSync(
    "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection test-with-screenshots --url http://www.example.com/ --screenshot view --workers 2",
  );
});

test("check that a screenshots warc file exists in the test collection", () => {
  expect(screenshotWarcExists("test-with-screenshots")).toBe(true);
});

// fullPageScreenshot

test("ensure basic crawl run with --fullPageScreenshot passes", async () => {
  child_process.execSync(
    "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection fullpage --url http://www.example.com/ --screenshot fullPage --workers 2",
  );
});

test("check that a screenshots warc file exists in the fullpage collection", () => {
  expect(screenshotWarcExists("fullpage")).toBe(true);
});

// thumbnail

test("ensure basic crawl run with --thumbnail passes", async () => {
  child_process.execSync(
    "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection thumbnail --url http://www.example.com/ --screenshot thumbnail --workers 2",
  );
});

test("check that a screenshots warc file exists in the thumbnail collection", () => {
  expect(screenshotWarcExists("thumbnail")).toBe(true);
});

// combination

test("ensure basic crawl run with multiple screenshot types and --generateWACZ passes", async () => {
  child_process.execSync(
    "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection combined --url http://www.example.com/ --screenshot thumbnail,view,fullPage --generateWACZ --workers 2",
  );
});

test("check that a screenshots warc file exists in the combined collection", () => {
  expect(screenshotWarcExists("combined")).toBe(true);
});

test("check that a wacz file exists in the combined collection", () => {
  const waczExists = fs.existsSync(
    "test-crawls/collections/combined/combined.wacz",
  );
  expect(waczExists).toBe(true);
});

// mobile device emulation

async function getPngScreenshotWidths(name: string) {
  const archiveDir = `test-crawls/collections/${name}/archive/`;
  const widths: Record<string, number> = {};

  for (const warc of fs.readdirSync(archiveDir)) {
    if (!warc.startsWith("screenshots-")) {
      continue;
    }

    const parser = new WARCParser(
      fs.createReadStream(path.join(archiveDir, warc)),
    );

    for await (const record of parser) {
      if (
        record.warcType === "resource" &&
        record.warcContentType === "image/png"
      ) {
        // urn:<screenshot type>:<url>
        const screenshotType = record.warcTargetURI!.split(":")[1];
        const png = PNG.sync.read(Buffer.from(await record.readFully()));
        widths[screenshotType] = png.width;
      }
    }
  }

  return widths;
}

test("ensure --mobileDevice viewport is kept for fullPageFinal after a view screenshot", async () => {
  child_process.execSync(
    'docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection mobile-view --url https://example-com.webrecorder.net/ --scopeType page --mobileDevice "Pixel 5" --screenshot view,fullPageFinal',
  );

  const widths = await getPngScreenshotWidths("mobile-view");

  // view screenshot is still taken at 1920x1080
  expect(widths.view).toBe(1920);

  // fullPageFinal is taken with the Pixel 5 viewport: 393px at deviceScaleFactor 3
  expect(widths.fullPageFinal).toBe(393 * 3);
});

test("ensure --mobileDevice viewport is kept for fullPageFinal after a thumbnail screenshot", async () => {
  child_process.execSync(
    'docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection mobile-thumbnail --url https://example-com.webrecorder.net/ --scopeType page --mobileDevice "Pixel 5" --screenshot thumbnail,fullPageFinal',
  );

  const widths = await getPngScreenshotWidths("mobile-thumbnail");

  expect(widths.fullPageFinal).toBe(393 * 3);
});

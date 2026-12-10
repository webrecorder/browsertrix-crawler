import fs from "fs";
import path from "path";
import child_process, { ExecException } from "child_process";
import { WARCParser } from "warcio";

test("check that urn:domsnapshot are records are written to WARC", async () => {
  try {
    child_process.execSync(
      "docker run -v $PWD/test-crawls:/crawls webrecorder/browsertrix-crawler crawl --collection dom-snapshot --url https://old.webrecorder.net/ --url https://old.webrecorder.net/about --scopeType page --generateCDX --domSnapshot --combineWARC",
    );
  } catch (error) {
    //console.log(new TextDecoder().decode(error));
    console.log((error as ExecException).stderr);
  }

  const data = fs.readFileSync(
    "test-crawls/collections/dom-snapshot/indexes/index.cdxj",
    { encoding: "utf-8" },
  );

  expect(data.indexOf("urn:domsnapshot:https://old.webrecorder.net/") > 0).toBe(
    true,
  );

  expect(
    data.indexOf("urn:domsnapshot:https://old.webrecorder.net/about") > 0,
  ).toBe(true);

  const filename = path.join(
    "test-crawls",
    "collections",
    "dom-snapshot",
    "dom-snapshot_0.warc.gz",
  );

  const nodeStream = fs.createReadStream(filename);

  const parser = new WARCParser(nodeStream);

  for await (const record of parser) {
    if (
      record.warcType === "resource" &&
      record.warcTargetURI!.startsWith("urn:domsnapshot:")
    ) {
      expect(
        record.warcHeaders.headers.get("WARC-JSON-Metadata"),
      ).not.toBeFalsy();

      const raw = record.warcHeaders.headers.get("WARC-JSON-Metadata");
      const parsed = JSON.parse(raw!);
      expect(parsed.darkColorScheme).toBeDefined();
    }
  }
});

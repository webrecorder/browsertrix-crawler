import fs from "fs";
import { Writable } from "stream";
import path from "path";

import { CDXIndexer, WARCRecord, DEFAULT_CDX_FIELDS } from "warcio";
import { WARCSerializer } from "warcio/node";
import { logger, formatErr, LogDetails, LogContext } from "./logger.js";
import type { IndexerOffsetLength } from "warcio";
import { timestampNow } from "./timing.js";
import PQueue from "p-queue";

const DEFAULT_ROLLOVER_SIZE = 1_000_000_000;

let warcInfo = {};

export type ResourceRecordData = {
  buffer: Uint8Array;
  resourceType: string;
  contentType: string;
  url: string;
  date?: Date;
  warcHeaders?: Record<string, string>;
};

// =================================================================
export class WARCWriter implements IndexerOffsetLength {
  archivesDir: string;
  warcCdxDir?: string;
  filenameTemplate: string;
  filename?: string;
  gzip: boolean;
  useSHA1: boolean;
  logDetails: Record<string, string>;

  offset = 0;
  recordLength = 0;
  done = false;

  rolloverSize: number;

  indexer?: CDXIndexer;

  fh: Writable | null;
  cdxFH: Writable | null;

  warcQ = new PQueue({ concurrency: 1 });

  constructor({
    archivesDir,
    warcCdxDir,
    filenameTemplate,
    rolloverSize = DEFAULT_ROLLOVER_SIZE,
    gzip,
    useSHA1,
    logDetails,
  }: {
    archivesDir: string;
    warcCdxDir?: string;
    filenameTemplate: string;
    rolloverSize?: number;
    gzip: boolean;
    useSHA1: boolean;
    logDetails: Record<string, string>;
  }) {
    this.archivesDir = archivesDir;
    this.warcCdxDir = warcCdxDir;
    this.logDetails = logDetails;
    this.gzip = gzip;
    this.useSHA1 = useSHA1;
    this.rolloverSize = rolloverSize;

    this.filenameTemplate = filenameTemplate;
    this.cdxFH = null;
    this.fh = null;
  }

  private _initNewFile() {
    const filename = this.filenameTemplate.replace("$ts", timestampNow());

    this.offset = 0;
    this.recordLength = 0;

    if (this.warcCdxDir) {
      this.indexer = new CDXIndexer({
        format: "cdxj",
        fields: [...DEFAULT_CDX_FIELDS, "req.http:cookie", "referrer"],
      });
    }

    return filename;
  }

  private async initFH() {
    if (this.filename && this.offset >= this.rolloverSize) {
      const oldFilename = this.filename;
      const size = this.offset;
      this.filename = this._initNewFile();
      logger.info(
        `Rollover size exceeded, creating new WARC`,
        {
          size,
          oldFilename,
          newFilename: this.filename,
          rolloverSize: this.rolloverSize,
          ...this.logDetails,
        },
        "writer",
      );
      await this._close();
    } else if (!this.filename) {
      this.filename = this._initNewFile();
    }

    let fh = this.fh;

    if (!fh) {
      fh = fs.createWriteStream(path.join(this.archivesDir, this.filename), {
        flags: "a",
      });
    }
    if (!this.cdxFH && this.warcCdxDir) {
      this.cdxFH = fs.createWriteStream(
        path.join(this.warcCdxDir, this.filename + ".cdx"),
        { flags: "a" },
      );
    }

    const buffer = await createWARCInfo(this.filename);
    fh.write(buffer);

    // account for size of warcinfo record, (don't index as warcinfo never added to cdx)
    this.recordLength = buffer.length;
    this.offset += buffer.length;

    return fh;
  }

  writeRecordPair(
    responseRecord: WARCRecord,
    requestRecord: WARCRecord,
    responseSerializer: WARCSerializer | undefined = undefined,
    callback?: ((length: number, offset: number) => void) | undefined,
  ) {
    this.addToQueue(() =>
      this._writeRecordPair(
        responseRecord,
        requestRecord,
        responseSerializer,
        callback,
      ),
    );
  }

  private async _writeRecordPair(
    responseRecord: WARCRecord,
    requestRecord: WARCRecord,
    responseSerializer: WARCSerializer | undefined = undefined,
    callback: ((length: number, offset: number) => void) | undefined,
  ) {
    if (this.offset >= this.rolloverSize) {
      this.fh = await this.initFH();
    }

    const opts = this.useSHA1
      ? {
          gzip: this.gzip,
          digest: {
            algo: "sha-1",
            prefix: "sha1:",
            base32: true,
          },
        }
      : {
          gzip: this.gzip,
        };

    if (!responseSerializer) {
      responseSerializer = new WARCSerializer(responseRecord, opts);
    }

    this.recordLength = await this._writeRecord(
      responseRecord,
      responseSerializer,
    );

    if (callback) {
      callback(this.recordLength, this.offset);
    }

    this._writeCDX(responseRecord);

    if (requestRecord.httpHeaders?.method !== "GET") {
      await requestRecord.readFully(false);
    }

    const requestSerializer = new WARCSerializer(requestRecord, opts);
    this.recordLength = await this._writeRecord(
      requestRecord,
      requestSerializer,
    );

    this._writeCDX(requestRecord);
  }

  private addToQueue(
    func: () => Promise<void>,
    details: LogDetails | null = null,
    logContext: LogContext = "writer",
  ) {
    void this.warcQ.add(async () => {
      try {
        await func();
        if (details) {
          logger.debug("WARC Record Written", details, logContext);
        }
      } catch (e) {
        logger.error(
          "WARC Record Write Failed",
          { ...details, ...formatErr(e) },
          logContext,
        );
      }
    });
  }

  writeSingleRecord(
    record: WARCRecord,
    callback?: ((length: number, offset: number) => void) | undefined,
  ) {
    this.addToQueue(() => this._writeSingleRecord(record, callback));
  }

  private async _writeSingleRecord(
    record: WARCRecord,
    callback: ((length: number, offset: number) => void) | undefined,
  ) {
    if (this.offset >= this.rolloverSize) {
      this.fh = await this.initFH();
    }

    const opts = this.useSHA1
      ? {
          gzip: this.gzip,
          digest: {
            algo: "sha-1",
            prefix: "sha1:",
            base32: true,
          },
        }
      : {
          gzip: this.gzip,
        };

    const requestSerializer = new WARCSerializer(record, opts);

    this.recordLength = await this._writeRecord(record, requestSerializer);

    if (callback) {
      callback(this.recordLength, this.offset);
    }

    this._writeCDX(record);
  }

  writeNewResourceRecord(
    record: ResourceRecordData,
    details: LogDetails,
    logContext: LogContext,
    callback?: ((length: number, offset: number) => void) | undefined,
  ) {
    this.addToQueue(
      () => this._writeNewResourceRecord(record, callback),
      details,
      logContext,
    );
  }

  private async _writeNewResourceRecord(
    {
      buffer,
      resourceType,
      contentType,
      url,
      date,
      warcHeaders,
    }: ResourceRecordData,
    callback: ((length: number, offset: number) => void) | undefined,
  ) {
    const warcVersion = "WARC/1.1";
    const warcRecordType = "resource";
    if (!warcHeaders) {
      warcHeaders = {};
    }
    warcHeaders = { "Content-Type": contentType, ...warcHeaders };
    async function* content() {
      yield buffer;
    }
    // resourceType provided, convert to urn:<resourceType>:url form
    // otherwise, use 'url' as is
    const resourceUrl = resourceType ? `urn:${resourceType}:${url}` : url;

    if (!date) {
      date = new Date();
    }

    return await this._writeSingleRecord(
      WARCRecord.create(
        {
          url: resourceUrl,
          date: date.toISOString(),
          type: warcRecordType,
          warcVersion,
          warcHeaders,
        },
        content(),
      ),
      callback,
    );
  }

  private async _writeRecord(record: WARCRecord, serializer: WARCSerializer) {
    if (this.done) {
      logger.warn(
        "Writer closed, not writing records",
        this.logDetails,
        "writer",
      );
      return 0;
    }

    let total = 0;
    const url = record.warcTargetURI;

    if (!this.fh) {
      this.fh = await this.initFH();
    }

    for await (const chunk of serializer) {
      total += chunk.length;
      try {
        this.fh.write(chunk);
      } catch (e) {
        logger.error(
          "Error writing to WARC, corruption possible",
          { ...formatErr(e), url, ...this.logDetails },
          "writer",
        );
      }
    }

    return total;
  }

  private _writeCDX(record: WARCRecord | null) {
    if (this.done) {
      logger.warn("Writer closed, not writing CDX", this.logDetails, "writer");
      return;
    }

    if (this.indexer && this.filename) {
      const cdx = this.indexer.indexRecord(record, this, this.filename);

      if (this.indexer && this.cdxFH && cdx) {
        this.indexer.write(cdx, this.cdxFH as NodeJS.WriteStream);
      }
    }

    this.offset += this.recordLength;
  }

  private async _close() {
    if (this.fh) {
      await streamFinish(this.fh);
      this.fh = null;
    }

    if (this.cdxFH) {
      this._writeCDX(null);

      await streamFinish(this.cdxFH);
      this.cdxFH = null;
    }
  }

  async flush() {
    await this.warcQ.onIdle();

    await this._close();

    this.done = true;
  }
}

// =================================================================
export function setWARCInfo(
  software: string,
  otherParams?: Record<string, string>,
) {
  warcInfo = {
    software,
    format: "WARC File Format 1.1",
    ...otherParams,
  };
}

// =================================================================
export async function createWARCInfo(filename: string) {
  const warcVersion = "WARC/1.1";
  const type = "warcinfo";

  const record = WARCRecord.createWARCInfo(
    { filename, type, warcVersion },
    warcInfo,
  );
  const buffer = await WARCSerializer.serialize(record, {
    gzip: true,
  });
  return buffer;
}

// =================================================================
export function streamFinish(fh: Writable) {
  const p = new Promise<void>((resolve) => {
    fh.once("finish", () => resolve());
  });
  fh.end();
  return p;
}

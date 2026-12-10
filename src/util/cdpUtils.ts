import { CDPSession } from "puppeteer-core";

import { logger } from "./logger.js";

export async function getColorSchemeIsDark(
  cdp: CDPSession,
): Promise<boolean | undefined> {
  try {
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: "window.matchMedia('(prefers-color-scheme: dark)').matches;",
      returnByValue: true,
    });
    return result.value;
  } catch (e) {
    logger.warn("Error getting preferred color scheme", e, "recorder");
  }
}

export async function getStorage(
  url: string,
  cdp: CDPSession,
): Promise<string | undefined> {
  try {
    const securityOrigin = new URL(url).origin;

    const local = await cdp.send("DOMStorage.getDOMStorageItems", {
      storageId: { securityOrigin, isLocalStorage: true },
    });
    const session = await cdp.send("DOMStorage.getDOMStorageItems", {
      storageId: { securityOrigin, isLocalStorage: false },
    });

    if (local.entries.length || session.entries.length) {
      return JSON.stringify({
        local: local.entries,
        session: session.entries,
      });
    }
  } catch (e) {
    logger.warn("Error getting local/session storage", e, "recorder");
  }
}

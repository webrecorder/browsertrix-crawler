import { CDPSession, Protocol } from "puppeteer-core";
import { JSDOM } from "jsdom";
import { getColorSchemeIsDark, getStorage } from "./cdpUtils.js";
import { WARCWriter } from "./warcwriter";

type Snapshot = {
  doc: Document;
  nodes: (Node | null)[];
  doctype: string;
};

export async function saveSnapshot(
  cdp: CDPSession,
  url: string,
  writer: WARCWriter,
) {
  const extraOpts = {
    darkColorScheme: await getColorSchemeIsDark(cdp),
    storage: await getStorage(url, cdp),
  };
  const warcHeaders = {
    "WARC-JSON-Metadata": JSON.stringify(extraOpts),
  };

  const snapshot = await getDOMSnapshot(cdp);

  const dom = snapshotToDom(snapshot);

  writer.writeNewResourceRecord(
    {
      buffer: new TextEncoder().encode(dom),
      resourceType: "domsnapshot",
      contentType: "text/html",
      url,
      date: new Date(),
      warcHeaders,
    },
    { url, resourceType: "domsnapshot" },
    "recorder",
  );
}

export async function getDOMSnapshot(cdp: CDPSession) {
  const snapshot = await cdp.send("DOMSnapshot.captureSnapshot", {
    computedStyles: [],
  });
  return snapshot;
}

export function snapshotToDom(
  response: Protocol.DOMSnapshot.CaptureSnapshotResponse,
) {
  const dom = new JSDOM();
  const doc = dom.window.document;

  const snapshot: Snapshot = {
    doc,
    nodes: [],
    doctype: "",
  };

  // will be re-created below
  doc.removeChild(doc.documentElement);

  snapshot.nodes.push(doc);

  const { documents, strings } = response;
  if (!documents.length) {
    throw new Error("no snapshot documents");
  }

  const nodes = documents[0].nodes;

  if (
    !nodes.nodeType ||
    !nodes.nodeName ||
    !nodes.nodeValue ||
    !nodes.parentIndex ||
    !nodes.attributes
  ) {
    throw new Error("invalid snapshot");
  }

  const length = nodes.nodeType?.length || 0;

  for (let i = 1; i < length; i++) {
    createNode(
      snapshot,
      nodes.nodeType[i],
      strings[nodes.nodeName[i]],
      strings[nodes.nodeValue[i]],
      nodes.attributes[i].map((x) => (x >= 0 ? strings[x] : "")),
      nodes.parentIndex[i],
    );
  }

  return snapshot.doctype + dom.serialize().replaceAll("stylex", "style");
}

function createNode(
  snapshot: Snapshot,
  nodeType: number,
  nodeName: string,
  nodeValue: string,
  attrs: string[],
  parentIndex: number,
) {
  let node: Node | null = null;

  const { doc, nodes } = snapshot;

  switch (nodeType) {
    case doc.ELEMENT_NODE:
      {
        // skip pseudo-elements
        if (nodeName.startsWith("::")) {
          node = null;
          break;
        }

        // this is temporary to avoid parsing, will be renamed back to 'style'
        if (nodeName === "STYLE") {
          nodeName = "STYLEX";
        }
        // note: not filtering SCRIPT tags,
        // as they can be rewritten/removed at replay time

        const elem = doc.createElement(nodeName);
        for (let i = 0; i < attrs.length; i += 2) {
          elem.setAttribute(attrs[i], attrs[i + 1]);
        }
        node = elem;
      }
      break;

    case doc.TEXT_NODE:
      node = doc.createTextNode(nodeValue);
      break;

    case doc.CDATA_SECTION_NODE:
      node = doc.createCDATASection(nodeValue);
      break;

    case doc.PROCESSING_INSTRUCTION_NODE:
      node = doc.createProcessingInstruction("", "");
      break;

    case doc.COMMENT_NODE:
      node = doc.createComment(nodeValue);
      break;

    case doc.DOCUMENT_NODE:
      node = doc.createComment("invalid node: document");
      break;

    case doc.DOCUMENT_FRAGMENT_NODE:
      node = doc.createDocumentFragment();
      break;

    case doc.DOCUMENT_TYPE_NODE:
      node = null;
      snapshot.doctype = `<!doctype ${nodeName}>\n`;
      break;

    default:
      node = doc.createComment("unknown node");
  }

  if (parentIndex >= 0) {
    const elem = nodes[parentIndex] as Element;
    if (elem && node) {
      elem.appendChild(node);
    }
  }

  nodes.push(node);
}

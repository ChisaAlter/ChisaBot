import { GlobalRegistrator } from "@happy-dom/global-registrator";
// Initialize i18n before happy-dom exists so tests start in the product's default locale (zh-CN).
import "../src/lib/i18n";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

function formatHappyDomNode(node: Node): string {
  if (node.nodeType === 1) {
    const el = node as Element;
    const tag = el.tagName ? el.tagName.toLowerCase() : "element";
    const id = el.id ? `#${el.id}` : "";
    const testId =
      typeof el.getAttribute === "function"
        ? el.getAttribute("data-testid")
        : null;
    const testIdAttr = testId ? ` data-testid="${testId}"` : "";
    return `<${tag}${id}${testIdAttr}>`;
  }
  if (node.nodeType === 3) {
    const raw = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    const preview = raw.length > 40 ? `${raw.slice(0, 40)}…` : raw;
    return `#text(${JSON.stringify(preview)})`;
  }
  if (node.nodeType === 9) {
    return "#document";
  }
  return `[${node.constructor?.name ?? "Node"}]`;
}

/**
 * Happy DOM nodes reference ownerDocument, window, and React fiber trees
 * (`__reactFiber$*`). Without a custom inspect hook, `bun:test`'s assertion
 * formatter (`expect(el).toBeNull()`, etc.) serializes the full object graph
 * (~600 MB string / +3.5 GB RSS) on failed `waitFor` polls, causing SIGABRT
 * OOM crashes in `bun test`.
 */
export function installHappyDomInspectGuards(): void {
  const nodeProto: object | undefined = globalThis.Node?.prototype;
  if (
    nodeProto &&
    nodeProto !== Object.prototype &&
    !(INSPECT_CUSTOM in nodeProto)
  ) {
    Object.defineProperty(nodeProto, INSPECT_CUSTOM, {
      configurable: true,
      value(this: Node) {
        return formatHappyDomNode(this);
      },
    });
  }

  const windowProtos: Array<object | null | undefined> = [
    globalThis.Window?.prototype,
  ];
  const defaultView: unknown = globalThis.document?.defaultView;
  if (
    defaultView &&
    typeof defaultView === "object" &&
    defaultView !== globalThis
  ) {
    windowProtos.push(Object.getPrototypeOf(defaultView));
  }
  for (const proto of windowProtos) {
    if (
      proto &&
      proto !== Object.prototype &&
      proto !== globalThis &&
      !(INSPECT_CUSTOM in proto)
    ) {
      Object.defineProperty(proto, INSPECT_CUSTOM, {
        configurable: true,
        value() {
          return "[HappyDOM Window]";
        },
      });
    }
  }
}

// Register happy-dom before any test file's top-level imports evaluate so
// react-dom detects browser DOM (`isInputEventSupported = true`) regardless of
// the order in which bun executes test files.
if (
  typeof window === "undefined" ||
  typeof globalThis.getComputedStyle !== "function"
) {
  GlobalRegistrator.register({ url: "http://localhost/" });
}

// happy-dom reports en-US by default; existing UI tests assert the Chinese default copy.
try {
  Object.defineProperty(window.navigator, "language", {
    configurable: true,
    get: () => "zh-CN",
  });
  Object.defineProperty(window.navigator, "languages", {
    configurable: true,
    get: () => ["zh-CN"],
  });
} catch {
  // Older DOM implementations may not allow redefining navigator fields.
}

installHappyDomInspectGuards();

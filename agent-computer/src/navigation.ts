import type { Page } from "playwright";
import { checkPublicUrl } from "../../shared/net/ssrf";
import type { BrowserRuntime } from "./browser-runtime";
import { parseNavigateUrl } from "./request-validation";
import { isWorkspaceUrl } from "./workspace-origin";

type Backend = BrowserRuntime["backend"];
export type PagePurpose = "read" | "navigate";

/** Navigation can leave an unreadable Chrome error/local page, but cannot inspect it. */
export function assertPageAccess(
  backend: Backend,
  url: string,
  purpose: PagePurpose = "read",
): void {
  if (purpose === "navigate") return;
  if (
    backend === "local-chrome" &&
    url !== "about:blank" &&
    !/^https?:\/\//i.test(url)
  ) {
    throw new Error(
      "Local Chrome computer tools can access only web pages. Use the approved host-access tools for local files.",
    );
  }
}

/**
 * Where the page actually ended up, checked again.
 *
 * The destination is checked before `goto`, but a redirect can land somewhere that check never saw —
 * `http://example.com` answering `302 Location: http://127.0.0.1:8080/admin`, or a cloud metadata
 * endpoint. The egress filter refuses those at connect time as well; this is the literal-url floor
 * under it so a bypassed filter cannot turn the browser into a request-forgery primitive. The
 * workspace origin is this process's own files and is not a site.
 */
export function assertFinalNavigationAllowed(url: string): void {
  if (!url || url === "about:blank") return;
  if (isWorkspaceUrl(url)) return;
  if (!/^https?:\/\//i.test(url)) return;
  const verdict = checkPublicUrl(url);
  if (!verdict.ok) {
    throw new Error(`Redirected to an address the browser may not open: ${verdict.reason}`);
  }
}

/** Validate the destination before goto and the resulting page before callers read its content. */
export async function navigateWebPage(
  page: Pick<Page, "goto" | "url">,
  url: string,
  backend: Backend,
  timeoutMs: number,
) {
  const parsed = parseNavigateUrl(url);
  if (!parsed.ok) throw new Error(parsed.error);
  const response = await page.goto(parsed.url, {
    waitUntil: "domcontentloaded",
    timeout: timeoutMs,
  });
  assertFinalNavigationAllowed(page.url());
  assertPageAccess(backend, page.url());
  return response;
}

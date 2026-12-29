import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "bun";
import type { BrowserContext, Page } from "playwright";
import { isHandoffSource } from "../../shared/computer-control";
import { downloadHeaders } from "../../shared/file-download";
import type { Release } from "./action-barrier";
import {
  parseAriaSnapshot,
  type SnapshotElement,
} from "./aria-snapshot";
import {
  actsOnTheComputer,
  isOpenPath,
  matchesToken,
  mutatesBrowser,
  offeredToken,
} from "./authorisation";
import { isPlainBotId } from "./bot-id";
import { browserRuntimeFromEnv } from "./browser-runtime";
import { CaptureBusyError, captureMaskedScreenshot } from "./capture-gate";
import { detectChallenge, handoffChallenge } from "./challenge";
import {
  ControlError,
  ControlRequestError,
  NO_SECRET_PENDING,
  SnapshotRequiredError,
  TAKE_CONTROL_FIRST,
} from "./control";
import { forgetControlState } from "./control-store";
import { describeHumanGesture } from "./demonstration";
import { type BrowserDownload, DOWNLOAD_SETTLE_WAIT_MS } from "./downloads";
import { handleEgressPolicyRequest, startEgressFilter } from "./egress";
import { identity } from "./identity";
import {
  collectActionProbeSnapshot,
  diffNewLimitNotice,
  LIMIT_NOTICE_MAX_LENGTH,
  LIMIT_NOTICE_SELECTOR,
  type PostActionProbeChallengeSignal,
} from "./limit-notice";
import {
  chooseClickedOption,
  chooseNativeOption,
  focusNativeSelect,
  NATIVE_SELECT_HINT,
  resolveNativeSelectKind,
  SelectOptionError,
} from "./native-select";
import {
  assertPageAccess,
  navigateWebPage,
  type PagePurpose,
} from "./navigation";
import {
  PreviewShotBusyError,
  PreviewShotRefusedError,
  previewShot,
} from "./preview-shot";
import { createProfiles, numberFromEnv, VIEWPORT } from "./profiles";
import { inspectPage } from "./readable-text";
import { redactDiagnosticText } from "./redaction";
import {
  EXEC_MAX_TIMEOUT_MS,
  parseExecTimeout,
  parseInputMessage,
  parseNavigateUrl,
  parseScrollDelta,
} from "./request-validation";
import { type InputMessage, startScreencast } from "./screencast";
import {
  markElementSecret,
  maskSensitiveValues,
  SECRET_ATTRIBUTE,
  sensitiveRefs,
} from "./secret-masking";
import { type BotSession, createSessions } from "./sessions";
import { createShell } from "./shell";
import { fillSignIn, parseSignInFill } from "./sign-in";
import {
  DEFAULT_START_LINKS,
  ensureStartPage,
  redrawStartPage,
  type StartLink,
  whileNavigating,
} from "./start-page";
import {
  isKeepAlivePing,
  isKeepAlivePong,
  keepAlivePingPayload,
  keepAlivePongPayload,
  STREAM_IDLE_TIMEOUT_S,
  STREAM_KEEPALIVE_MS,
} from "./stream-keepalive";
import { TabError, within } from "./tabs";
import { typeIntoField } from "./typing";
import { shouldDropViewerFrame } from "./viewer";
import { startVirtualDisplay } from "./virtual-display";
import {
  createWorkspace,
  WorkspaceFileError,
  WorkspaceFileNotFoundError,
  WorkspaceFileTooLargeError,
  WorkspacePathError,
} from "./workspace";
import {
  contentTypeFor,
  WORKSPACE_ORIGIN,
  workspacePathFromUrl,
  workspaceProblemPage,
  workspaceRequestAllowed,
} from "./workspace-origin";

/**
 * The Bot's computer: one long-lived browser, reachable over HTTP.
 *
 * Acting on a page lives in this process because only this process holds the browser. In the
 * intended deployment path, the server gateway decides whether an action may run and records the
 * audit row before calling this process. This process has no policy engine and no audit trail of its
 * own; its direct-port boundary is the computer token.
 *
 * `/files/read`, `/files/download` and `/files/write` reach the durable workspace volume, confined
 * to it by workspace.ts. Reading and writing are the two operations a Bot needs to keep notes between
 * turns; download returns the exact bytes so a PDF, image or archive is not damaged by text decoding.
 *
 * Elements are addressed by reference, not by pixel. `/snapshot` stamps every interactive element
 * with a ref and hands back a compact list; `/click` and `/type` take one of those refs. That is the
 * accessibility-tree-first driver this is built on, and it is why filling in a form needs no
 * vision model at all: the Bot reads a list of fields rather than squinting at a picture and guessing
 * coordinates. Pixels remain the eventual fallback for canvas-style pages that expose no elements.
 *
 * One browser stays open so state survives between
 * turns: a session it signed into an hour ago is still signed in now. Launching per request would
 * make every task start from a cold, logged-out browser, which is the behaviour we are specifically
 * trying not to have.
 *
 * It authenticates its caller: every request must present the secret below, and the process refuses
 * to start without one. That is a lock on the door rather than a reason to put the door somewhere
 * public. It still belongs on the deployment network, behind the server that decides who is asking.
 */

/**
 * The secret every caller must present.
 *
 * This process drives a browser that holds real logins. Policy, audit, actor identity and SPIFFE
 * identity live in the server and are not on the direct computer port.
 *
 * Refusing to start without a token makes missing authentication a deployment failure, never an open
 * computer.
 */
const COMPUTER_TOKEN = process.env.COMPUTER_TOKEN?.trim();
if (!COMPUTER_TOKEN) {
  console.error(
    "COMPUTER_TOKEN is not set. This process drives a browser holding real logins and will not start without the secret its caller must present.",
  );
  process.exit(1);
}

const RUNTIME = browserRuntimeFromEnv(process.env);
const BROWSER_MODE = RUNTIME.mode;
const VIRTUAL_DISPLAY = await startVirtualDisplay(
  RUNTIME.useVirtualDisplay ? "headed" : "headless",
);
if (VIRTUAL_DISPLAY) process.env.DISPLAY = VIRTUAL_DISPLAY.name;
console.info(
  JSON.stringify({
    type: "computer-browser-mode",
    mode: BROWSER_MODE,
    display: VIRTUAL_DISPLAY?.name ?? null,
  }),
);

/*
 * A whole port in range, or the default: a fraction never binds and an out-of-range one
 * misbinds at boot, which is a deployment failure instead of the documented fallback.
 */
const PORT = numberFromEnv("PORT", 4100, { min: 1, max: 65535 });
const NAVIGATION_TIMEOUT_MS = numberFromEnv("NAVIGATION_TIMEOUT_MS", 30000);

/**
 * How long one action waits for its element.
 *
 * Much shorter than a navigation. Playwright waits for a control to become clickable, which is the
 * behaviour we want, but a ref that no longer resolves would otherwise hang for the full navigation
 * timeout before saying so, and the person is sitting watching a screen that is not changing.
 */
const ACTION_TIMEOUT_MS = numberFromEnv("ACTION_TIMEOUT_MS", 10000);

/**
 * How much page text a navigation hands back.
 *
 * Bounded because a page can be megabytes and the text goes into a model's context, where a single
 * unbounded page can push the rest of the conversation out. Generous enough that the visible part of
 * an ordinary page arrives whole, which is what the answer is usually made of.
 */
const TEXT_EXTRACT_LIMIT = 6000;

/**
 * Which snapshot the caller's refs came from.
 *
 * Kept as a caller-facing guard even though Playwright enforces the real thing underneath. The
 * published tool contract says an action carries the `snapshotId` it got, and a mismatch is answered
 * with "take a new snapshot", which is a clearer message for a model than an element that merely fails
 * to resolve. Playwright's `aria-ref` engine is the runtime enforcement: it resolves a ref only against
 * the most recent snapshot, only while the element is still connected to the document, and it mints a
 * new ref if an element's role or accessible name changed, so a recycled node cannot inherit an old one.
 *
 * The counter, the run it belongs to, and the sessions holding both live in their own module: the
 * rules about when a run changes are testable there, and not here, because this file launches a
 * browser the moment it is imported.
 */
const sessions = createSessions({
  isLive: (botId) => profiles.isLive(botId),
  profilesDirectory: process.env.PROFILES_DIR?.trim() || "/profiles",
  // 2026-10-17：一个从没结束的操作（半死浏览器上的调用）一直占着租约，「接管」每次 30 秒超时，
  // 这个机器人的浏览器直到容器重启都用不了。租约到期后屏障自己放行；浏览器操作还要把那台浏览器丢掉，
  // 这样卡住的 Playwright 调用随浏览器关闭而失败，下一次请求从同一个配置目录（登录都在）重新启动。
  onLeaseExpired: (botId, lease) => {
    console.info(
      JSON.stringify({
        type: "computer-action-lease-expired",
        botId,
        action: lease.label,
        heldMs: lease.heldMs,
      }),
    );
    if (lease.label !== "/exec" && !lease.label.startsWith("/files/"))
      profiles.abandon(botId, `an action (${lease.label}) never finished`);
  },
  onDrainTimeout: (botId, holders) => {
    console.info(
      JSON.stringify({
        type: "computer-take-control-waiting",
        botId,
        holders: holders.map((h) => ({ action: h.label, heldMs: h.heldMs })),
      }),
    );
  },
});

/**
 * How long one admitted action may hold the wheel (action-barrier.ts) before it is given back.
 *
 * Longer than anything the action may legitimately take: a cold launch (bounded by
 * COMPUTER_LAUNCH_DEADLINE_MS) plus its own work. A command carries its own timeout.
 */
/** After the caller hung up, how long an unfinished browser action may still hold the wheel. */
const CALLER_GONE_GRACE_MS = numberFromEnv(
  "COMPUTER_CALLER_GONE_GRACE_MS",
  15_000,
);

function actionLeaseMs(pathname: string): number {
  if (pathname === "/exec") return EXEC_MAX_TIMEOUT_MS + 60_000;
  return 150_000 + NAVIGATION_TIMEOUT_MS;
}

/**
 * Sent by the server as a header on every call. Absent means the caller does not know or does not
 * care, such as a health check, and that gets the default computer rather than an error, because
 * refusing it would make the container undemonstrable on its own.
 */
function botIdOf(request: Request, fallback?: string | null): string {
  return (
    request.headers.get("x-chisabot-bot-id")?.trim() ||
    fallback?.trim() ||
    DEFAULT_BOT_ID
  );
}

/**
 * The Bot's durable files.
 *
 * Rooted at WORKSPACE_DIR, which the image creates and docker-compose mounts as a volume, so what a
 * Bot saves outlives the container. Built once at boot: the root is fixed, and resolving it per request
 * would only add a syscall to every call. Everything about why confinement is harder than it looks
 * lives in workspace.ts.
 */
/**
 * The two directories this process cannot do its job without, checked before it says it is ready.
 *
 * WHY A CHECK AND NOT A CRASH LATER. Neither of these fails loudly on its own. A persistent
 * Chromium profile it cannot write is not an error to Chromium: `launchPersistentContext` falls
 * back to a throwaway profile, so the Bot is signed out of everything and the container is healthy.
 * `profiles.ts` swallows the EACCES on cleanup for its own good reasons. So the failure that
 * actually happens in the field is a green pod and an empty profile, which is the worst shape a
 * failure can take: nothing to read, and a week of logins gone.
 *
 * WHEN IT HAPPENS. The volume is created root-owned and something has to hand it over. In Docker
 * the image does it at build time; on Kubernetes the kubelet does it from `fsGroup`, which it
 * applies only where the volume plugin reports it can. `hostPath` reports it cannot, and that is
 * what rancher/local-path-provisioner hands out by default, which is the default StorageClass on
 * k3s. There, uid 1001 gets a directory it cannot even list.
 *
 * Exiting non-zero turns that into a CrashLoopBackOff with a readable reason, which an operator can
 * act on: chown the directory, or set `computers.podSecurityContext: null`.
 */
async function assertWritable(label: string, directory: string) {
  const probe = join(directory, `.chisabot-write-probe-${process.pid}`);
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(probe, "");
    await rm(probe, { force: true });
  } catch (error) {
    console.error(
      `${label} at ${directory} is not writable by uid ${process.getuid?.() ?? "unknown"}: ${String(error)}. ` +
        "A Bot's files and browser profile live here, and a profile this process cannot write is one Chromium silently replaces with a throwaway, so this refuses to start instead. " +
        "On Kubernetes this usually means the volume's storage class does not apply fsGroup, which hostPath-backed provisioners such as local-path do not: chown it to the pod's uid, or set computers.podSecurityContext to null.",
    );
    process.exit(1);
  }
}

const WORKSPACE_DIR = process.env.WORKSPACE_DIR?.trim() || "/workspace";

await assertWritable("The workspace", WORKSPACE_DIR);
await assertWritable(
  "The browser profiles directory",
  process.env.PROFILES_DIR?.trim() || "/profiles",
);

const workspace = createWorkspace(WORKSPACE_DIR);

/**
 * Who has the wheel, as a state machine in its own module.
 *
 * The state machine lives in `control.ts` so it can be tested without importing Playwright.
 */

/**
 * The Bot's browser and the profile that outlives it. See profiles.ts.
 *
 * `chromium.launch()` gives a fresh anonymous profile every time. Persistent profiles live on a
 * mounted volume so sign-in state survives the container.
 */
/**
 * The browsers, and what a closing one takes with it.
 *
 * Every close announces itself here, whether it came from a request, the cap, or the idle sweep, and
 * the live screen watching that Bot comes down with it. Hanging this off the close rather than
 * calling it from the stop and reset handlers is what covers the two closes no request makes: a
 * viewer that outlived one of those kept a 1Hz loop asking for a page, which starts a browser, so
 * the Bot was immune to the idle timeout and came straight back after a cap eviction.
 *
 * `sessions.get`, never `sessions.for`: a Bot with no session has nobody watching, and inventing one
 * here would put an entry in the map on the path that closes browsers, which is where the map is
 * meant to shrink.
 */
// Every browser and shell launched below goes through the policy filter, which still chains to the
// per-Bot upstream proxy. Started before any browser exists so nothing escapes it.
// Only the running computer points its shell at it: a test that imports this module shares its
// process with every later test.
await startEgressFilter({ forShell: import.meta.main });
/** 标签变了时立刻让直播画面跟过去，不用等下一次 1 秒的轮询。 */
const kickers = new Map<string, Set<() => void>>();
function kick(botId: string): void {
  for (const run of kickers.get(botId) ?? []) run();
}

const profiles = createProfiles(
  process.env.PROFILES_DIR?.trim() || "/profiles",
  async (botId) => {
    if (sessions.get(botId)) await sessions.renewRun(botId);
    await sessions.get(botId)?.viewer.releaseAll(COMPUTER_STOPPED);
  },
  (botId) => kick(botId),
  {
    downloadsDir: join(WORKSPACE_DIR, "downloads"),
    workspace,
  },
);

/**
 * 每个机器人起始页上的常用网站 = 它主人的收藏夹（服务器在收藏夹变化、打开浏览器画面时推过来）。
 * 只在内存里：进程重启后先用默认五个，下一次推送就换回来。
 */
const startLinks = new Map<string, StartLink[]>();
const linksFor = (botId: string): StartLink[] =>
  startLinks.get(botId) ?? DEFAULT_START_LINKS;

/** 标签接口的统一出错处理：TabError 带自己的状态码，别的当 502。 */
function tabFailure(error: unknown): Response {
  if (error instanceof TabError)
    return json({ error: error.message }, error.status);
  return json({ error: describe(error, "标签页操作没有成功。") }, 502);
}
// Rooted in the same workspace the file tools use, so a command and a written file see one
// directory rather than two.
const shell = createShell(process.env.WORKSPACE_DIR?.trim() || "/workspace");

/**
 * The id normally arrives as a header on every request. This is the fallback for a caller that has no
 * Bot to name, such as a health check, so the container stays demonstrable on its own rather than
 * refusing everything that is not the server.
 */
const DEFAULT_BOT_ID = (() => {
  const configured = process.env.COMPUTER_BOT_ID ?? "shared";
  // At boot rather than per request. This is the id every unheadered call falls back to, so a value
  // the path rules refuse would answer 400 to everything and read as a broken computer.
  if (!isPlainBotId(configured)) {
    throw new Error(
      "COMPUTER_BOT_ID may contain only letters, digits, hyphen and underscore, and must start with a letter or digit.",
    );
  }
  return configured;
})();

/**
 * 工作区的虚拟网址 https://workspace.local/…，每个浏览器上下文装一次。见 workspace-origin.ts。
 * 装在 currentPage 里，因为它是拿到页面的唯一入口：机器人的工具、截图、直播和接管都经过它。
 */
const workspaceOriginContexts = new WeakSet<BrowserContext>();
async function installWorkspaceOrigin(context: BrowserContext): Promise<void> {
  if (workspaceOriginContexts.has(context)) return;
  workspaceOriginContexts.add(context);
  try {
    await context.route(`${WORKSPACE_ORIGIN}/**`, async (route) => {
      const request = route.request();
      let frameUrl: string | null = null;
      let isMainFrame = false;
      try {
        const frame = request.frame();
        frameUrl = frame.url();
        isMainFrame = frame.parentFrame() === null;
      } catch {
        // Service worker 发的请求没有 frame：不给。
      }
      if (
        !workspaceRequestAllowed({
          isNavigationRequest: request.isNavigationRequest(),
          isMainFrame,
          frameUrl,
        })
      ) {
        await route.fulfill({ status: 403, body: "" }).catch(() => undefined);
        return;
      }
      const path = workspacePathFromUrl(request.url()) ?? "";
      try {
        const file = await workspace.download(path);
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": contentTypeFor(path),
            "cache-control": "no-store",
          },
          body: Buffer.from(await file.body.arrayBuffer()),
        });
      } catch (error) {
        const notFound = error instanceof WorkspaceFileNotFoundError;
        const problem = notFound
          ? "工作区里没有这个文件。先用 computer_write_file 写好再打开。"
          : error instanceof WorkspacePathError
            ? "只能打开工作区里的文件。"
            : error instanceof Error
              ? error.message
              : "读取失败。";
        await route
          .fulfill({
            status: notFound
              ? 404
              : error instanceof WorkspacePathError
                ? 403
                : 500,
            headers: { "content-type": "text/html; charset=utf-8" },
            body: workspaceProblemPage(path, problem),
          })
          .catch(() => undefined);
      }
    });
  } catch (error) {
    workspaceOriginContexts.delete(context);
    console.info(
      JSON.stringify({
        type: "computer-workspace-origin-not-installed",
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

async function currentPage(
  botId: string,
  purpose: PagePurpose = "read",
): Promise<Page> {
  const session = await sessions.for(botId);
  const page = await profiles.page(botId);
  await installWorkspaceOrigin(page.context());
  await sessions.observeBrowser(botId, page.context());
  assertPageAccess(RUNTIME.backend, page.url(), purpose);
  // A ref names an element on the page it was taken from, so moving to a window the site opened has
  // to retire the outstanding ones exactly as a navigation does, or a click lands on the wrong document.
  if (session.livePage && session.livePage !== page) session.snapshotId += 1;
  session.livePage = page;
  return page;
}

/**
 * Describe everything on the page a Bot can act on.
 *
 * Uses Playwright's AI snapshot rather than stamping attributes into the DOM. `ariaSnapshot` keeps
 * refs outside the page, survives framework re-renders, resolves accessible names, reports current
 * values and checked state, filters to actionable elements and descends into iframes.
 */
async function snapshotPage(
  session: BotSession,
  target: Page,
): Promise<{
  snapshotId: number;
  url: string;
  title: string;
  elements: SnapshotElement[];
  truncated: boolean;
}> {
  const snapshotId = ++session.snapshotId;
  const before = session.control.get();
  const yaml = await target.ariaSnapshot({ mode: "ai" });
  const title = await target.title();
  if (
    session.snapshotId === snapshotId &&
    before.holder === "bot" &&
    !before.requested
  )
    session.control.snapshotTaken();
  const parsed = parseAriaSnapshot(yaml);
  return {
    snapshotId,
    url: target.url(),
    title,
    truncated: parsed.truncated,
    // A password field's value is in the aria snapshot in plain text. See secret-masking.ts.
    elements: maskSensitiveValues(
      parsed.elements,
      await sensitiveRefs(target, parsed.elements),
    ),
  };
}

/**
 * Resolve a ref to a locator, refusing anything from a superseded snapshot.
 *
 * `aria-ref=` is a first-party Playwright selector engine, and it is the same one its MCP server uses.
 * The generation check here is the caller-facing half; see the note on `snapshotId` for why both exist.
 */
function locateRef(
  session: BotSession,
  target: Page,
  ref: string,
  expectedSnapshotId: number | undefined,
) {
  if (
    expectedSnapshotId !== undefined &&
    expectedSnapshotId !== session.snapshotId
  ) {
    throw new StaleSnapshotError(
      `That list of elements is out of date: it was taken for snapshot ${expectedSnapshotId} and the page is now at ${session.snapshotId}. Take a new snapshot and use the refs from it.`,
    );
  }
  return target.locator(`aria-ref=${ref}`);
}

/**
 * The element, or a refusal that says what to do about it.
 *
 * A generation check is not an existence check. A ref from
 * the current snapshot that names nothing on the page, because a model invented it or because the
 * page moved on without a new snapshot being taken, passes `locateRef` and then simply waits. The
 * action times out, and the caller gets a generic failure carrying Playwright's internal call log
 * instead of the actionable answer: take a fresh snapshot.
 *
 * `count()` resolves immediately rather than waiting, so a ref that names nothing is refused in
 * milliseconds instead of holding the action open for the full timeout.
 */
async function resolveRefWithNativeKind(
  session: BotSession,
  target: Page,
  ref: string,
  expectedSnapshotId: number | undefined,
) {
  const locator = locateRef(session, target, ref, expectedSnapshotId);
  const { exists, kind } = await resolveNativeSelectKind(locator);
  if (!exists) {
    throw new StaleSnapshotError(
      `Nothing on this page has the ref ${ref}. Take a new snapshot and use the refs it returns.`,
    );
  }
  return { locator, native: kind };
}

class StaleSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleSnapshotError";
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** What a person watching is told when the browser they were watching went away. */
const COMPUTER_STOPPED =
  "This computer stopped, so the screen ended. Start it again to carry on watching.";

/** What a person is told when their screen is still opening and they have already started typing. */
const SCREEN_STILL_STARTING =
  "This screen is still starting. Try that again in a moment.";

/** What a person is told when they act on a screen that is no longer theirs, or no longer anything. */
const SCREEN_NO_LONGER_LIVE =
  "This screen is no longer live. Reopen it to carry on watching.";

/** How often the cast checks that it is still showing the page the Bot is on. */
const FOLLOW_INTERVAL_MS = 1_000;

/** What a live-screen socket carries: the Bot whose screen it is showing. */
type StreamData = { botId: string; recordingId?: string };

serve<StreamData>({
  port: PORT,
  ...(RUNTIME.hostname ? { hostname: RUNTIME.hostname } : {}),
  // HTTP idle (non-WS). /exec disables this per-request; long computer actions must not die at 10s.
  idleTimeout: STREAM_IDLE_TIMEOUT_S,
  /**
   * The live screen, pushed by Chrome rather than polled.
   *
   * Upgraded here rather than served as HTTP because the whole point is that frames arrive when the
   * page changes and input goes back over the same connection. See screencast.ts for why polling was
   * not good enough once a person had to type into this.
   *
   * CR-P2-12 / CB-CR-17: protocol sendPings + application `{type:"ping"}` so a static page with an
   * idle viewer is not dropped at idleTimeout. Application pings are required because the app-server
   * proxy only forwards data frames.
   */
  websocket: {
    sendPings: true,
    idleTimeout: STREAM_IDLE_TIMEOUT_S,
    async open(ws) {
      const session = await sessions.for(ws.data.botId);
      const slot = session.viewer;
      const say = (frame: unknown) => {
        try {
          ws.send(JSON.stringify(frame));
        } catch {
          // Best effort. The socket may already be gone, which is not a reason to stop anything.
        }
      };
      const sendEncoded = (encoded: string, frame: unknown) => {
        try {
          const buffered =
            typeof ws.getBufferedAmount === "function"
              ? ws.getBufferedAmount()
              : 0;
          if (shouldDropViewerFrame(buffered, frame)) return;
          ws.send(encoded);
        } catch {
          // A closed socket is removed by its close handler; until then it simply misses frames.
        }
      };
      const send = (frame: unknown) => {
        sendEncoded(JSON.stringify(frame), frame);
      };
      /*
       * A second window watching the same Bot joins the screen already running instead of replacing
       * it. Before 2026-10-22 the newcomer took the screen, and the window already open was told
       * "这块屏幕现在在另一个窗口看着，这边停下了" — which is what "用着浏览器还是报错" turned out to be
       * (the PC client and a browser tab, or two tabs, both watching).
       *
       * The first viewer starts the one cast, the follow loop and the keepalive; everybody after that
       * receives the same frames. Joining hands the newcomer the latest frame before returning, so a
       * static page does not leave it on a black canvas until something moves.
       */
      const first = slot.join({
        socket: ws,
        notify: (reason) => say({ type: "error", error: reason }),
        send,
        sendEncoded,
      });
      if (!first) {
        // The owner's loop pushes tabs when they change; the newcomer still needs today's list.
        const view = await profiles.tabs(ws.data.botId).catch(() => null);
        if (view) say({ type: "tabs", ...view });
        return;
      }
      try {
        /*
         * The cast follows the Bot's current page. Re-checking also handles a page being closed
         * underneath us without a listener per page.
         */
        let casting: Page | undefined;
        /** 上一次推给界面的标签列表，没变就不再推。 */
        let lastTabs = "";
        /** 上一次已同步的标签版本，静止页面不再每秒跑 CDP evaluate。 */
        let lastTabsVersion = -1;
        const pushTabs = async (version: number) => {
          lastTabsVersion = version;
          const view = await profiles.tabs(ws.data.botId).catch(() => null);
          if (!view) return;
          const encoded = JSON.stringify(view);
          if (encoded === lastTabs) return;
          lastTabs = encoded;
          slot.broadcast({ type: "tabs", ...view });
        };
        let attachInFlight: Promise<void> | null = null;
        let attachQueued = false;
        let queuedForceTabs = false;
        const runAttach = async (forceTabs: boolean) => {
          const target = await currentPage(ws.data.botId);
          const pageChanged = target !== casting;
          // 仅在切换页面或仍是空白页时画起始页，避免静止页面每秒重复探测。
          if (pageChanged || target.url() === "about:blank") {
            void ensureStartPage(target, linksFor(ws.data.botId));
          }
          const version = profiles.tabsVersion(ws.data.botId);
          if (forceTabs || pageChanged || version !== lastTabsVersion) {
            void pushTabs(version);
          }
          if (!pageChanged) return;
          const cast = await startScreencast(target, (frame) =>
            slot.broadcast(frame),
          );
          // The slot refuses (and stops) a cast that lost its viewers while it was starting.
          if (await slot.install(cast)) casting = target;
          else casting = undefined;
        };
        const attach = (forceTabs = false): Promise<void> => {
          if (attachInFlight) {
            attachQueued = true;
            if (forceTabs) queuedForceTabs = true;
            return attachInFlight;
          }
          const work = (async () => {
            let nextForce = forceTabs;
            do {
              attachQueued = false;
              queuedForceTabs = false;
              await runAttach(nextForce);
              nextForce = queuedForceTabs;
            } while (attachQueued);
          })().finally(() => {
            attachInFlight = null;
          });
          attachInFlight = work;
          return work;
        };

        await attach(true);
        const follow = setInterval(() => {
          void attach(false).catch(() => undefined);
        }, FOLLOW_INTERVAL_MS);
        const kicked = () => {
          void attach(true).catch(() => undefined);
        };
        const botKickers = kickers.get(ws.data.botId) ?? new Set();
        botKickers.add(kicked);
        kickers.set(ws.data.botId, botKickers);
        /*
         * Application keepalive. Screencast frames only arrive when the page changes; without this
         * a static page + idle viewer goes quiet and Bun / the proxy / nginx drop the socket at
         * idleTimeout. Cleared with the follow loop so the last viewer leaving leaves no timer behind.
         */
        const keepAlive = setInterval(() => {
          slot.broadcast(keepAlivePingPayload());
        }, STREAM_KEEPALIVE_MS);
        keepAlive.unref?.();
        const following = slot.setFollow(() => {
          clearInterval(follow);
          clearInterval(keepAlive);
          botKickers.delete(kicked);
          if (
            botKickers.size === 0 &&
            kickers.get(ws.data.botId) === botKickers
          )
            kickers.delete(ws.data.botId);
        });
        /*
         * Everybody left while the browser was still starting. The slot has already cancelled these
         * loops, and returning here keeps a follow tick from relaunching a computer somebody stopped.
         */
        if (!following) return;
      } catch (error) {
        /*
         * Removed before the socket is told, because this path is reachable in exactly the timing
         * the join exists for. A viewer left behind here would keep the session occupied for the
         * life of the process, and the sweep in sessions.ts could never take it: the unbounded
         * growth that function was written to stop, reintroduced by the error path of the fix for it.
         */
        await slot.leave(ws);
        /*
         * A second window may have joined while this one was starting the browser. It has no loop of
         * its own (the first viewer owns those), so leaving it behind would show "starting" forever.
         * It is told the same reason and dropped; both windows then show it and a Retry.
         */
        if (slot.viewers() > 0)
          await slot.releaseAll(
            describe(error, "The screen could not be started."),
          );
        say({
          type: "error",
          error: describe(error, "The screen could not be started."),
        });
        ws.close();
      }
    },

    async message(ws, raw) {
      // Application keepalive answered before ownership / control: a static idle viewer must be
      // able to keep the socket alive without holding the wheel or waiting for the cast to start.
      try {
        const maybe = JSON.parse(String(raw)) as unknown;
        if (isKeepAlivePing(maybe)) {
          try {
            ws.send(JSON.stringify(keepAlivePongPayload()));
          } catch {
            /* socket already gone */
          }
          return;
        }
        // The viewer answers our own `{type:"ping"}` with `{type:"pong"}` (live-screen.tsx). It is
        // a heartbeat, not input: dropping it here keeps it away from parseInputMessage, which used
        // to refuse it as an unknown type and cover the takeover screen with an error every 30s.
        if (isKeepAlivePong(maybe)) return;
      } catch {
        /* fall through to the ordinary parser below */
      }
      const session = await sessions.for(ws.data.botId);
      /*
       * Whose screen this is, asked before anything is done with the input.
       *
       * Input from a socket that is not watching this Bot's screen used to dispatch through whatever
       * the session held, so a replaced window's typing landed in the page the current viewer was
       * watching. It heard nothing about it either, because the old missing-viewer check returned
       * before reaching anything that could report, which is why this answers the sender.
       *
       * Starting and gone are told apart deliberately. Both own no cast, and answering them the same
       * way tells somebody whose screen is still opening that their session ended.
       */
      const standing = session.viewer.standingOf(ws);
      if (standing.state !== "casting") {
        ws.send(
          JSON.stringify({
            type: "error",
            error:
              standing.state === "starting"
                ? SCREEN_STILL_STARTING
                : SCREEN_NO_LONGER_LIVE,
          }),
        );
        return;
      }
      let message: InputMessage;
      try {
        const parsed: unknown = JSON.parse(String(raw));
        const validated = parseInputMessage(parsed);
        if (!validated.ok) {
          // 地址栏里打不开的地址（file:///etc/…、javascript: 等）只是这一下没成功：回一个导航失败，
          // 地址栏下面显示原因，而不是一个盖住整个画面的「看不到屏幕」。
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            (parsed as { type?: unknown }).type === "navigate"
          ) {
            ws.send(
              JSON.stringify({
                type: "navigation",
                ok: false,
                url: "",
                error:
                  "只能打开网页（http/https）或工作区里的文件（https://workspace.local/…）。",
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ type: "error", error: validated.error }));
          return;
        }
        message = validated.message;
      } catch {
        // The validated-but-wrong branch above sends an error frame; unparseable input used to
        // be dropped silently, so a buggy surface saw input "ignored" with no diagnostic.
        ws.send(JSON.stringify({ type: "error", error: "Input is not JSON." }));
        return;
      }
      // A person's input is accepted only while they hold the wheel. The socket being open is not permission:
      // without this check, anything that could reach this port could drive the browser while a Bot
      // was working, which is the one thing the control state exists to prevent.
      //
      // Owning the screen is not permission either, which is why this stands after the ownership
      // question above and not instead of it: the two refuse different things, and the one asked
      // first only decides whether the input has anywhere to land.
      //
      // Refuse with an error so the surface can explain why input is ignored.
      if (!session.control.humanMayDrive()) {
        ws.send(JSON.stringify({ type: "error", error: TAKE_CONTROL_FIRST }));
        return;
      }
      try {
        const recorded = ws.data.recordingId
          ? await describeHumanGesture(
              await currentPage(ws.data.botId),
              message,
            )
          : null;
        await standing.cast.send(message);
        if (recorded)
          ws.send(
            JSON.stringify({
              type: "demonstration.action",
              recordingId: ws.data.recordingId,
              action: recorded,
            }),
          );
      } catch (error) {
        // Reported rather than swallowed. A dispatch that fails means the person's input did nothing,
        // and they must not be left believing it landed.
        console.error(
          JSON.stringify({
            type: "screencast-input-error",
            message: message.type,
            // Playwright 错误文本常引用页面 URL（带签名 query），日志里只留打码后的文本。
            error: redactDiagnosticText(
              error instanceof Error ? error.message : error,
            ),
          }),
        );
        ws.send(
          JSON.stringify({
            type: "error",
            error: describe(error, "That input could not be applied."),
          }),
        );
      }
    },

    async close(ws) {
      // Names the socket, so one window closing only ever removes its own subscription. The cast
      // and the follow loop stop when the last viewer has gone; see viewer.ts.
      //
      // `get`, not `for`: a socket closing for a Bot with no session has nothing to leave, and
      // creating one here would add a map entry on a teardown path, which is the direction the map
      // is meant to shrink in.
      await sessions.get(ws.data.botId)?.viewer.leave(ws);
    },
  },
  async fetch(request, server) {
    const url = new URL(request.url);
    // /exec 最长可运行 600 秒，超过全局 idleTimeout(120)；为它单独关闭空闲超时（命令自身有超时）。
    if (url.pathname === "/exec") server.timeout(request, 0);

    /*
     * Nothing below this line happens for an untrusted caller.
     *
     * `/health` is the single exception: it names no Bot, touches no browser and reports nothing but
     * whether this process is up, and a container orchestrator has to be able to ask that without
     * holding a secret.
     *
     * The websocket upgrade is checked here too. A browser cannot set headers on an upgrade, so the
     * stream carries the token as a query
     * parameter the same way it already carries the Bot.
     */
    const authenticated = matchesToken(
      COMPUTER_TOKEN,
      offeredToken(request.headers, url),
    );
    if (!isOpenPath(url.pathname) && !authenticated) {
      // Says nothing about what is here. A refusal that describes the endpoint it is protecting is a
      // directory listing for whoever is knocking.
      return json({ error: "Not authorised." }, 401);
    }

    // Health probes must not create or restore control sessions. Keep the public readiness fields,
    // but expose profile and workload identity details only to the authenticated API server.
    if (url.pathname === "/health") {
      const healthBotId = authenticated ? botIdOf(request) : DEFAULT_BOT_ID;
      if (authenticated && !isPlainBotId(healthBotId))
        return json({ error: "That is not a usable bot id." }, 400);
      const profile = profiles
        .summary([healthBotId])
        .find((item) => item.botId === healthBotId);
      return json({
        status: "ok",
        browser: profile?.running ?? false,
        browserMode: BROWSER_MODE,
        browserBackend: RUNTIME.backend,
        browserChannel: RUNTIME.channel,
        ...(authenticated ? { profile, identity: await identity() } : {}),
      });
    }

    // Resolved once per request. Everything below that touches a browser, a takeover or a snapshot
    // goes through this Bot's session, so there is no path where one Bot's call reaches another's.
    const botId = botIdOf(request);

    // Refused here rather than deeper down, because the id names a directory and the API server
    // forwards whatever URL segment a caller typed. `reset` deletes that directory as root.
    // `/health` is exempt for the same reason it is exempt from the token: it names no Bot, and an
    // orchestrator's probe must not fail on a header it never meant to send.
    if (!isOpenPath(url.pathname) && !isPlainBotId(botId)) {
      return json({ error: "That is not a usable bot id." }, 400);
    }
    // The admin network policy, pushed by the server on every change; applied without a restart.
    if (url.pathname === "/egress-policy" && request.method === "PUT")
      return handleEgressPolicyRequest(botId, request);
    // 链接预览卡的截图：独立的无头浏览器，不碰任何机器人的会话（preview-shot.ts）。
    if (url.pathname === "/preview-shot" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        url?: unknown;
      } | null;
      if (typeof body?.url !== "string")
        return json({ error: "缺少网址" }, 400);
      try {
        const shot = await previewShot(body.url, {
          sandbox: process.env.COMPUTER_SANDBOX === "on",
        });
        return new Response(Buffer.from(shot), {
          headers: {
            "content-type": "image/jpeg",
            "cache-control": "no-store",
          },
        });
      } catch (error) {
        if (error instanceof PreviewShotBusyError)
          return json({ error: error.message }, 429);
        if (error instanceof PreviewShotRefusedError)
          return json({ error: error.message }, 422);
        return json({ error: "截图失败" }, 502);
      }
    }
    const session = await sessions.for(botId);

    /*
     * The wheel, asked once for everything that acts.
     *
     * Refused here rather than inside each handler because the handler that forgets is the whole
     * defect: the shell shipped without this check and ran commands underneath a person who had taken
     * the browser at a login wall. `actsOnTheComputer` is the list, and a new acting endpoint is
     * refused by being added to it rather than by remembering to repeat this.
     */
    let releaseAction: Release | undefined;
    try {
      if (actsOnTheComputer(url.pathname)) {
        const admitted = session.control.admitBotAction(
          mutatesBrowser(url.pathname),
          url.pathname,
          actionLeaseMs(url.pathname),
        );
        releaseAction = admitted;
        // 调用方断开（服务器那边 45 秒超时放弃、客户端关了）：没人再等这个结果。宽限
        // CALLER_GONE_GRACE_MS 之后它还没结束就按卡死处理（放行租约、丢弃浏览器），不再等满整份租约。
        // 命令（/exec）不缩短：它有自己的超时，服务器也可能故意不等它。
        if (url.pathname !== "/exec" && !url.pathname.startsWith("/files/")) {
          const onGone = () => admitted.shorten(CALLER_GONE_GRACE_MS);
          if (request.signal.aborted) onGone();
          else request.signal.addEventListener("abort", onGone, { once: true });
        }
      }

      if (url.pathname === "/stream") {
        /*
         * The socket carries the Bot in the query because it cannot do it in a header. Every other call here names
         * its Bot in `x-chisabot-bot-id`, but a websocket client sends no custom headers on the upgrade,
         * so the stream, and only the stream, also accepts the Bot as a query parameter. The header
         * still wins where there is one.
         */
        const streamBotId = botIdOf(request, url.searchParams.get("bot"));
        if (!isPlainBotId(streamBotId)) {
          return json({ error: "That is not a usable bot id." }, 400);
        }
        const recordingId = url.searchParams.get("recording")?.trim();
        if (recordingId && !/^[a-f0-9-]{36}$/.test(recordingId))
          return json({ error: "Invalid recording identity." }, 400);
        if (
          server.upgrade(request, {
            data: {
              botId: streamBotId,
              ...(recordingId ? { recordingId } : {}),
            },
          })
        )
          return undefined as unknown as Response;
        return json({ error: "Expected a WebSocket upgrade." }, 400);
      }

      /*
       * `/live` stays absent. A page served by this process can only be opened by putting the secret in
       * a URL, where it lands in history and logs. The React app is the guarded way to watch a Bot.
       */

      // Who has the wheel. Polled by the surface alongside the screen, so the person sees the Bot ask
      // for help without having to reload anything.
      if (url.pathname === "/control" && request.method === "GET") {
        return json({
          ...session.control.get(
            url.searchParams.get("requestId") ?? undefined,
          ),
          // CB-103：右栏 / 大屏是否正在直播，网关据此回 state=live。
          live: session.viewer.casting(),
        });
      }

      // The Bot asking for help. It does not take control: it says it is stuck and why, and a person
      // decides. A Bot that could hand itself to a human could also hand a human a page they never
      // asked to see.
      if (url.pathname === "/control/request" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          reason?: unknown;
          toolCallId?: unknown;
          source?: unknown;
        } | null;
        if (
          body?.toolCallId !== undefined &&
          typeof body.toolCallId !== "string"
        )
          return json({ error: "toolCallId must be a string." }, 400);
        if (body?.source !== undefined && !isHandoffSource(body.source))
          return json({ error: "source is invalid." }, 400);
        const state = session.control.requestHelp(
          body?.reason,
          body?.toolCallId,
          body?.source,
        );
        await session.control.flush();
        return json(state);
      }

      // The Bot asking for one value it must not be told. It has already focused the field.
      if (url.pathname === "/control/secret" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          label?: unknown;
          ref?: unknown;
          snapshotId?: unknown;
        } | null;
        try {
          return json(session.control.requestSecret(body ?? {}));
        } catch (error) {
          if (error instanceof ControlRequestError) {
            return json({ error: error.message }, 400);
          }
          throw error;
        }
      }

      /**
       * A person supplying that value.
       *
       * Scoped by the pending request rather than by a control handover: it is usable only while the Bot
       * has actually asked for a secret, and the request is cleared the moment it is answered, so this
       * cannot be used as a general back door to type into the page.
       *
       * The value is typed and forgotten. Not stored on `control`, not returned in the response, not
       * logged. The response says how many characters arrived, which is enough for the surface to
       * confirm something was sent and useless to anybody reading it later.
       *
       * It types and does not submit. Committing a form is a separate action through the gateway and
       * audit trail; secret entry only places the value in the named field.
       */
      if (url.pathname === "/human/secret" && request.method === "POST") {
        const pending = session.control.pendingSecret();
        if (!pending) {
          return json({ error: NO_SECRET_PENDING }, 409);
        }
        const body = (await request.json().catch(() => null)) as {
          text?: unknown;
        } | null;
        if (typeof body?.text !== "string" || !body.text) {
          return json({ error: "A value is required." }, 400);
        }
        try {
          const target = await currentPage(botId);
          // Focus the field the Bot named, and let this throw if it cannot be found. A secret must not
          // be reported as delivered unless a field receives it.
          //
          // No generation check here: a Bot may take another snapshot after asking for a secret, while
          // the ref remains protected by Playwright's `aria-ref` rules.
          //
          // `aria-ref` resolves a ref only against the most recent snapshot, only while the element is
          // still connected, and mints a
          // new ref when an element's role or accessible name changes, so a recycled node cannot
          // inherit an old one. If the ref resolves, it is the field the Bot meant. If it does not,
          // nothing is typed, which is the outcome the generation check existed to guarantee.
          const field = locateRef(session, target, pending.ref, undefined);
          await field.click({ timeout: ACTION_TIMEOUT_MS });
          await field.fill(body.text, { timeout: ACTION_TIMEOUT_MS });
          // Marked so the snapshot, screenshots and the live screen never show it back.
          await field
            .evaluate(markElementSecret, SECRET_ATTRIBUTE)
            .catch(() => undefined);
          const characters = body.text.length;
          // Cleared only after it actually landed, so a failure leaves the request open and the person
          // can try again rather than being told to start over.
          session.control.secretSupplied();
          session.control.noteHumanActivity();
          return json({ supplied: true, characters, url: target.url() });
        } catch (error) {
          if (error instanceof StaleSnapshotError) {
            return json({ error: error.message, stale: true }, 409);
          }
          // The field is gone, which is unretryable, so the request is closed rather than left open.
          // Keeping it open is right for a mistyped value and wrong here: the person would retype their
          // password into the same dead ref for ever. Clearing it also unblocks the Bot, which can see
          // on its next turn that nothing is pending and ask again against a fresh snapshot.
          session.control.secretSupplied();
          return json(
            {
              error: describe(
                error,
                "That value could not be entered: the field is no longer on the page. Ask the assistant to request it again.",
              ),
            },
            502,
          );
        }
      }

      /**
       * A person's login, from the private sign-in form, typed by this process.
       *
       * On the acting list, so it is refused while a person holds the wheel. The body is read once,
       * handed to `fillSignIn`, and dropped: not logged, not stored, not returned. The answer says
       * whether a form was submitted and whether a password field is still showing, and every error
       * in it is `fillSignIn`'s own sentence rather than a browser's.
       */
      if (url.pathname === "/sign-in/fill" && request.method === "POST") {
        const input = parseSignInFill(await request.json().catch(() => null));
        if (typeof input === "string") return json({ error: input }, 400);
        const target = await currentPage(botId);
        const result = await fillSignIn(target, input);
        // The page moved on, so every ref handed out before it is retired, as after a navigation.
        if (result.submitted) session.snapshotId += 1;
        return json(result);
      }

      if (
        ["/control/take", "/control/release", "/control/cancel"].includes(
          url.pathname,
        ) &&
        request.method === "POST"
      ) {
        const body = (await request.json().catch(() => null)) as {
          requestId?: unknown;
        } | null;
        if (typeof body?.requestId !== "string" || !body.requestId.trim())
          return json({ error: "A requestId is required." }, 400);
        if (url.pathname === "/control/take")
          return json(await session.control.take(body.requestId));
        if (url.pathname === "/control/cancel") {
          const state = session.control.cancel(body.requestId);
          await session.control.flush();
          return json(state);
        }
        const state = session.control.release(body.requestId);
        await session.control.flush();
        return json(state);
      }

      // A person's input, by pixel. The Bot addresses elements by reference because it reads a list; a
      // person addresses them by pointing, because they are looking at a picture. Different problem,
      // different endpoint, and only usable while they hold the wheel.
      if (HUMAN_INPUT.has(url.pathname) && request.method === "POST") {
        if (!session.control.humanMayDrive()) {
          return json({ error: TAKE_CONTROL_FIRST }, 409);
        }
        const body = (await request.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        if (url.pathname === "/human/scroll") {
          const parsed = parseScrollDelta(body?.deltaY);
          if (!parsed.ok) {
            return json({ error: parsed.error }, 400);
          }
        }
        try {
          const target = await currentPage(botId);
          const result = await performHumanInput(
            target,
            url.pathname,
            body ?? {},
          );
          session.control.noteHumanActivity();
          return json(result);
        } catch (error) {
          return json({ error: describe(error, "That did not work.") }, 502);
        }
      }

      /**
       * Which run of this Bot's browser the caller is looking at.
       *
       * The server orders snapshots on `(run, generation)`, and the generation alone cannot carry it:
       * this process mints one at zero for every session that is new, so a restart, a redeploy, an
       * eviction from the idle sweep and a reset all produce a page at generation one that looks older
       * than the page the server still has. Ordering on the run as well is what lets the fresh one land
       * and the dead one stop resolving.
       *
       * A read, and deliberately not on the acting list: a person holding the wheel must not turn every
       * ref the server holds into an unanswerable question.
       *
       * Its own endpoint rather than a field on `/computers`, because that one reads the profile
       * directory and this is asked on the path of every governed action.
       */
      if (url.pathname === "/run" && request.method === "GET") {
        return json({ run: session.run });
      }

      /**
       * The computers this process holds. The shape is a list because the admin surface is a
       * list, and because a Bot that has a profile has a computer whether or not a browser is running
       * for it this second.
       */
      if (url.pathname === "/computers" && request.method === "GET") {
        return json({ computers: profiles.summary(await profiles.known()) });
      }

      /**
       * Stop the browser, keep what it knows.
       *
       * Closed gracefully so Chromium flushes its profile, and deliberately
       * not restarted here: the next request starts it again, which is the same path as a first ever
       * start, so there is no second way for a browser to come into existence.
       */
      if (url.pathname === "/computers/stop" && request.method === "POST") {
        const wasRunning = await profiles.stop(botId);
        session.control.interrupt(
          "The computer stopped; the previous task was interrupted.",
        );
        await session.control.flush();
        return json({ stopped: true, wasRunning });
      }

      /**
       * Forget everything and start over.
       *
       * Signs the computer out of everything by deleting the profile. Irreversible, which is why it is
       * its own endpoint rather than a flag on the one above: a person clicking "stop" must not be able
       * to discard a login by mistyping a parameter.
       */
      if (url.pathname === "/computers/reset" && request.method === "POST") {
        await profiles.reset(botId);
        session.control.interrupt(
          "The computer was reset; the previous task was interrupted.",
        );
        await session.control.flush();
        /*
         * And a new run, because the browser this session described is gone.
         *
         * Nothing else here says so. The entry stays in the map and the generation counter carries on,
         * so a snapshot that was in flight when the wipe landed arrives at the server carrying the same
         * run and the same generation as the fresh browser's would: the server deletes its row on
         * reset, the late save inserts the wiped page straight back, and every ref on it goes on
         * resolving. A new run is what makes those two distinguishable at the far end.
         */
        await sessions.renewRun(botId);
        // ?forget=1：机器人已经删除（或这份浏览器配置没有主人了）。连接管记录一起删，进程里也不留它的会话，
        // 这样「云端浏览器」列表里它就消失了（列表来自磁盘上的配置目录，见 profiles.known）。
        if (url.searchParams.get("forget") === "1") {
          await sessions.flush(botId);
          sessions.forget(botId);
          await forgetControlState(
            process.env.PROFILES_DIR?.trim() || "/profiles",
            botId,
          ).catch(() => undefined);
          return json({ reset: true, forgotten: true, botId });
        }
        await session.control.flush();
        return json({ reset: true, botId });
      }

      /* ---------- 标签页（DESIGN.md §95） ---------- */

      // 读：标签列表。不拉起浏览器（没在运行就列出上次保存的）。
      if (url.pathname === "/tabs" && request.method === "GET") {
        try {
          return json(await profiles.tabs(botId));
        } catch (error) {
          return tabFailure(error);
        }
      }

      // 机器人开 / 切 / 关标签。在 ACTING_PATHS 上：人接管时被上面的 admitBotAction 拒绝。
      if (
        ["/tabs/new", "/tabs/activate", "/tabs/close"].includes(url.pathname) &&
        request.method === "POST"
      ) {
        const body = (await request.json().catch(() => null)) as {
          id?: unknown;
        } | null;
        try {
          if (url.pathname === "/tabs/new") await profiles.openTab(botId);
          else if (typeof body?.id !== "string" || !body.id.trim())
            return json({ error: "要说明是哪个标签页（id）。" }, 400);
          else if (url.pathname === "/tabs/activate")
            await profiles.activateTab(botId, body.id);
          else await profiles.closeTab(botId, body.id);
          // 旧快照里的元素编号属于原来那页。
          await currentPage(botId);
          kick(botId);
          return json(await profiles.tabs(botId));
        } catch (error) {
          return tabFailure(error);
        }
      }

      // 人自己的标签操作：只有接管时可以。
      if (url.pathname === "/human/tab" && request.method === "POST") {
        if (!session.control.humanMayDrive())
          return json({ error: TAKE_CONTROL_FIRST }, 409);
        const body = (await request.json().catch(() => null)) as {
          action?: unknown;
          id?: unknown;
        } | null;
        try {
          if (body?.action === "new") await profiles.openTab(botId);
          else if (typeof body?.id !== "string" || !body.id.trim())
            return json({ error: "要说明是哪个标签页（id）。" }, 400);
          else if (body.action === "activate")
            await profiles.activateTab(botId, body.id);
          else if (body.action === "close")
            await profiles.closeTab(botId, body.id);
          else
            return json(
              { error: "标签页操作只能是 new / activate / close。" },
              400,
            );
          await currentPage(botId);
          kick(botId);
          session.control.noteHumanActivity();
          return json(await profiles.tabs(botId));
        } catch (error) {
          return tabFailure(error);
        }
      }

      // 服务器推来这个机器人主人的收藏夹：起始页上的常用网站跟着变。
      if (url.pathname === "/start-links" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          links?: unknown;
        } | null;
        if (!Array.isArray(body?.links))
          return json({ error: "links 要是数组。" }, 400);
        const links: StartLink[] = body.links
          .filter(
            (link): link is { title: unknown; url: string } =>
              !!link &&
              typeof link === "object" &&
              typeof (link as { url?: unknown }).url === "string" &&
              /^https?:\/\//i.test((link as { url: string }).url) &&
              (link as { url: string }).url.length <= 2048,
          )
          .slice(0, 12)
          .map((link) => ({
            url: link.url,
            title:
              typeof link.title === "string" ? link.title.slice(0, 60) : "",
          }));
        const before = JSON.stringify(linksFor(botId));
        startLinks.set(botId, links);
        if (JSON.stringify(links) !== before && profiles.isLive(botId)) {
          const pages = await profiles.pagesOf(botId);
          await Promise.all(pages.map((page) => redrawStartPage(page, links)));
        }
        return json({ ok: true, count: links.length });
      }

      if (url.pathname === "/navigate" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          url?: unknown;
          toolCallId?: unknown;
        } | null;
        const parsed = parseNavigateUrl(body?.url);
        if (!parsed.ok) {
          return json({ error: parsed.error }, 400);
        }

        const startedAt = Date.now();
        try {
          const target = await currentPage(botId, "navigate");
          // 打开网址不依赖旧快照里的元素编号，整页会被替换，所以不要求先拍快照（只要求人没有在操作）。
          // 以前这里传 true：浏览器重启/部署后 BOT 的第一次打开网页必定失败（"Take a fresh browser
          // snapshot after handback"），用户看到的就是计算机一直停在起始页。
          session.control.assertBotMayAct(false);
          const downloadCursor = profiles.downloadCursor(botId);
          let response: Awaited<ReturnType<typeof navigateWebPage>> | null =
            null;
          let triggeredDownloadOnly = false;
          try {
            response = await whileNavigating(target, () =>
              navigateWebPage(
                target,
                parsed.url,
                RUNTIME.backend,
                NAVIGATION_TIMEOUT_MS,
              ),
            );
          } catch (navError) {
            const navMessage =
              navError instanceof Error ? navError.message : String(navError);
            if (!/Download is starting/i.test(navMessage)) {
              throw navError;
            }
            triggeredDownloadOnly = true;
          }
          const downloads = await profiles.waitForDownloads(
            botId,
            downloadCursor,
            DOWNLOAD_SETTLE_WAIT_MS,
            request.signal,
          );
          if (triggeredDownloadOnly) {
            if (downloads.length === 0) {
              throw new Error("Download is starting");
            }
            return json({
              url: target.url(),
              title: await target.title().catch(() => ""),
              text: "",
              truncated: false,
              elapsedMs: Date.now() - startedAt,
              downloads,
            });
          }
          // A new document wipes every stamp, so every ref handed out before now is meaningless.
          // Bumping the generation makes an action carrying one fail with "take a new snapshot" rather
          // than fall through to a selector that matches nothing and read as a missing element.
          session.snapshotId += 1;
          const inspected = await inspectPage(target, session.control, {
            textLimit: TEXT_EXTRACT_LIMIT,
            cfMitigated: response
              ? await response.headerValue("cf-mitigated")
              : undefined,
            toolCallId:
              typeof body?.toolCallId === "string"
                ? body.toolCallId
                : undefined,
          });
          const riskControl = profiles.recentRisk(botId);
          return json({
            url: inspected.url,
            title: inspected.title,
            text: inspected.text,
            truncated: inspected.truncated,
            elapsedMs: Date.now() - startedAt,
            ...(inspected.siteBlock ? { siteBlock: inspected.siteBlock } : {}),
            ...(riskControl ? { riskControl } : {}),
            ...(downloads.length > 0 ? { downloads } : {}),
            challenge: inspected.challenge,
          });
        } catch (error) {
          if (
            error instanceof ControlError ||
            error instanceof SnapshotRequiredError
          )
            throw error;
          // The page is the Bot's working surface, so a failed navigation is reported rather than
          // thrown: the transcript needs to say what happened, and the browser stays usable.
          return json(
            {
              error:
                error instanceof Error ? error.message : "Navigation failed.",
            },
            502,
          );
        }
      }

      if (url.pathname === "/screenshot" && request.method === "GET") {
        /*
         * Capture gate (0.1.41 / DOG-05 root): LiveScreen screencast and HTTP page.screenshot share
         * CDP. Fighting produces timeouts → opaque 502 → gateway 503 while the live panel still
         * looks fine. Refuse with captureBusy when casting; serialise concurrent HTTP shots.
         */
        let releaseCapture: (() => void) | undefined;
        try {
          releaseCapture = session.capture.enter(session.viewer.casting());
          const target = await currentPage(botId);
          // 空白页先画上起始页，截图才不是一张纯白图。
          await ensureStartPage(target, linksFor(botId));
          const buffer = await captureMaskedScreenshot(target, () =>
            session.viewer.casting(),
          );
          const size = target.viewportSize() ?? { width: 1280, height: 800 };
          return json({
            base64: buffer.toString("base64"),
            width: size.width,
            height: size.height,
            capturedAt: new Date().toISOString(),
            // Which page this is a picture of. A browser that has not been sent anywhere sits on
            // `about:blank`, and a screenshot of that is a valid, entirely white PNG, indistinguishable
            // from a real page to anything looking only at the bytes. The transcript needs to tell
            // those apart to avoid presenting a blank browser as though it were a loaded page.
            url: target.url(),
            // about:blank 上画的是本地起始页，而不是真的一片白。网页端据此直接显示画面。
            startPage: target.url() === "about:blank",
          });
        } catch (error) {
          if (error instanceof CaptureBusyError) {
            /*
             * CB-103：用户接管时右栏在直播，卡片截图让路是预期内的，不是故障。标上 userControl /
             * reason=user_control，网关据此回 409（不是 503），网页端也就不当服务器错误。
             */
            const userControl = session.control.get().holder === "human";
            return json(
              {
                error: error.message,
                captureBusy: true,
                liveCast: error.liveCast,
                ...(userControl
                  ? { userControl: true, reason: "user_control" }
                  : {}),
              },
              // 503 is the busy code the web UI already maps to「电脑正忙…」(DOG-05).
              503,
            );
          }
          const detail =
            error instanceof Error ? error.message : "Screenshot failed.";
          // Page busy drawing → 422 (same as acting path §101.12), not "computer down" 502.
          if (/Timeout \d+\s*ms exceeded|timed out/i.test(detail)) {
            return json(
              {
                error:
                  "The page did not respond in time (it may still be loading or busy drawing).",
                pageTimeout: true,
              },
              422,
            );
          }
          return json({ error: detail }, 502);
        } finally {
          releaseCapture?.();
        }
      }

      // The Bot's files. Confined to the workspace by workspace.ts. Nothing here decides whether a Bot
      // MAY touch a path: the gateway in front of this process does that.
      if (url.pathname === "/files/download" && request.method === "GET") {
        try {
          const file = await workspace.download(
            url.searchParams.get("path") ?? "",
          );
          return new Response(file.body, {
            headers: downloadHeaders(file.name, file.bytes),
          });
        } catch (error) {
          return json(
            { error: describe(error, "The file could not be downloaded.") },
            fileStatus(error),
          );
        }
      }

      if (url.pathname === "/files/read" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          path?: unknown;
        } | null;
        try {
          return json(await workspace.read(String(body?.path ?? "")));
        } catch (error) {
          return json(
            { error: describe(error, "The file could not be read.") },
            fileStatus(error),
          );
        }
      }

      if (url.pathname === "/files/list" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          path?: unknown;
        } | null;
        try {
          return json(
            await workspace.list(
              typeof body?.path === "string" ? body.path : undefined,
            ),
          );
        } catch (error) {
          return json(
            { error: describe(error, "The folder could not be listed.") },
            fileStatus(error),
          );
        }
      }

      /*
       * A command on this computer.
       *
       * Nothing here decides whether it may run: the gateway already asked the deployment's policy and
       * wrote the audit row before this was called. Refusing again here would be a second, quieter
       * policy nobody configured.
       */
      if (url.pathname === "/exec" && request.method === "POST") {
        if (!RUNTIME.allowExec)
          return json(
            {
              error:
                "Shell execution is disabled for local Chrome. Use the approved host-access tools to run commands on this computer.",
            },
            403,
          );
        const body = (await request.json().catch(() => null)) as {
          command?: unknown;
          timeoutMs?: unknown;
          botId?: unknown;
        } | null;
        if (typeof body?.command !== "string" || !body.command.trim()) {
          return json({ error: "A command is required." }, 400);
        }
        const timeout = parseExecTimeout(body.timeoutMs);
        if (!timeout.ok) {
          return json({ error: timeout.error }, 400);
        }
        // The Bot the command runs for, so its traffic carries that Bot's proxy key. The server names
        // it in the body and in its x-chisabot-bot-id header on every call; the header is the fallback
        // for a server that only sends that. Never DEFAULT_BOT_ID: a command nobody named goes out
        // anonymously (egress.ts `anonymousPolicies`) rather than as some Bot.
        const botId =
          typeof body.botId === "string" && body.botId.trim()
            ? body.botId.trim()
            : url.searchParams.get("botId")?.trim() ||
              request.headers.get("x-chisabot-bot-id")?.trim() ||
              undefined;
        try {
          return json(
            await shell.run({
              command: body.command,
              ...(timeout.timeoutMs !== undefined
                ? { timeoutMs: timeout.timeoutMs }
                : {}),
              ...(botId !== undefined ? { botId } : {}),
              signal: request.signal,
            }),
          );
        } catch (error) {
          return json(
            { error: describe(error, "The command could not be run.") },
            500,
          );
        }
      }

      // 字节写入（聊天上传 / 生成的图片，DESIGN.md §56）：JSON { path, base64 }。
      if (url.pathname === "/files/write-bytes" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          path?: unknown;
          base64?: unknown;
        } | null;
        if (typeof body?.base64 !== "string") {
          return json({ error: "The bytes to write are required." }, 400);
        }
        try {
          return json(
            await workspace.writeBytes(
              String(body?.path ?? ""),
              Buffer.from(body.base64, "base64"),
            ),
          );
        } catch (error) {
          return json(
            { error: describe(error, "The file could not be written.") },
            fileStatus(error),
          );
        }
      }

      if (url.pathname === "/files/write" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          path?: unknown;
          contents?: unknown;
          append?: unknown;
        } | null;
        if (typeof body?.contents !== "string") {
          return json({ error: "The contents to write are required." }, 400);
        }
        try {
          return json(
            await workspace.write(String(body?.path ?? ""), body.contents, {
              append: body.append === true,
            }),
          );
        } catch (error) {
          return json(
            { error: describe(error, "The file could not be written.") },
            fileStatus(error),
          );
        }
      }

      // The current page as text, without navigating anywhere.
      //
      // Reading must be available after actions too. Returning page text only from `/navigate` would be enough if
      // opening a page were the only way to change what is on screen. It is not: the Bot presses
      // "Submit order", the page becomes a confirmation, and it has no way to find out what the
      // confirmation said. "I clicked the button" is not an answer to what happened.
      if (url.pathname === "/read" && request.method === "GET") {
        try {
          const target = await currentPage(botId);
          const inspected = await inspectPage(target, session.control, {
            textLimit: TEXT_EXTRACT_LIMIT,
          });
          const riskControl = profiles.recentRisk(botId);
          return json({
            url: inspected.url,
            title: inspected.title,
            text: inspected.text,
            truncated: inspected.truncated,
            ...(inspected.siteBlock ? { siteBlock: inspected.siteBlock } : {}),
            ...(riskControl ? { riskControl } : {}),
            challenge: inspected.challenge,
          });
        } catch (error) {
          return json(
            { error: describe(error, "Reading the page failed.") },
            502,
          );
        }
      }

      // The list of things on the page a Bot can act on. POST rather than GET because it mutates the
      // page, stamping every element it describes, and a GET that changes the document is a lie that
      // caches and prefetchers eventually punish.
      if (url.pathname === "/snapshot" && request.method === "POST") {
        try {
          const target = await currentPage(botId);
          const snapshot = await snapshotPage(session, target);
          return json({
            ...snapshot,
            challenge: await detectChallenge(target, session.control),
          });
        } catch (error) {
          return json({ error: describe(error, "Snapshot failed.") }, 502);
        }
      }

      if (ACTIONS.has(url.pathname) && request.method === "POST") {
        const body = (await request
          .json()
          .catch(() => null)) as ActionBody | null;
        if (!body) {
          return json({ error: "An action needs a JSON body." }, 400);
        }
        if (url.pathname === "/scroll") {
          const parsed = parseScrollDelta(body.deltaY);
          if (!parsed.ok) {
            return json({ error: parsed.error }, 400);
          }
        }

        const startedAt = Date.now();
        try {
          const target = await currentPage(botId);
          session.control.assertBotMayAct(true);
          const detail = await performAction(
            session,
            target,
            url.pathname,
            body,
            // The caller going away is the stop signal: the surface aborts its request, the server
            // aborts the one it made to this computer, and Bun aborts this one in turn.
            request.signal,
            () => profiles.recentRisk(botId),
            {
              cursor: () => profiles.downloadCursor(botId),
              collect: (sinceCursor, waitMs, abortSignal) =>
                profiles.waitForDownloads(botId, sinceCursor, waitMs, abortSignal),
            },
            {
              checkChallenge:
                url.pathname === "/click" || url.pathname === "/type",
              toolCallId:
                typeof body.toolCallId === "string"
                  ? body.toolCallId
                  : undefined,
            },
          );
          return json({
            ...detail,
            elapsedMs: Date.now() - startedAt,
          });
        } catch (error) {
          /*
           * Stopped, not failed. The signal is checked rather than the error text: Playwright words an
           * abort differently per call, and the caller's own request going away is the fact that
           * matters either way.
           *
           * Logged because the response is not observed after the caller aborts. The log distinguishes
           * "stopped in time" from "ran to completion after cancellation".
           */
          if (
            error instanceof ControlError ||
            error instanceof SnapshotRequiredError
          )
            throw error;
          if (request.signal.aborted) {
            console.info(
              JSON.stringify({
                type: "action-stopped",
                action: url.pathname,
                ref: typeof body.ref === "string" ? body.ref : undefined,
                elapsedMs: Date.now() - startedAt,
              }),
            );
            // 499, the convention for a client that closed the request: this is not the computer
            // failing, and a 502 here would be counted as one.
            return json({ error: "Stopped.", stopped: true }, 499);
          }
          // A stale ref is the caller's mistake and is fixable by taking a new snapshot, so it is a 409
          // rather than a 502: the computer is fine and retrying the same call unchanged will not help.
          if (error instanceof StaleSnapshotError) {
            return json({ error: error.message, stale: true }, 409);
          }
          // 下拉框里没有这个选项：换个写法就能成，是 400 而不是「电脑坏了」的 502（§100）。
          if (error instanceof SelectOptionError) {
            return json({ error: error.message }, 400);
          }
          return json({ error: describe(error, "The action failed.") }, 502);
        }
      }

      return json({ error: "Not found." }, 404);
    } catch (error) {
      if (error instanceof ControlError) {
        const state = session.control.get();
        return json(
          {
            error: error.message,
            humanHasControl: true,
            requestId: state.request?.id,
            handoff: state.request,
          },
          409,
        );
      }
      if (error instanceof SnapshotRequiredError)
        return json(
          { error: error.message, stale: true, snapshotRequired: true },
          409,
        );
      if (error instanceof ControlRequestError)
        return json(
          { error: error.message, controlRequestError: true },
          error.status,
        );
      throw error;
    } finally {
      releaseAction?.();
    }
  },
});

type ActionBody = {
  ref?: unknown;
  snapshotId?: unknown;
  text?: unknown;
  key?: unknown;
  deltaY?: unknown;
  submit?: unknown;
  toolCallId?: unknown;
};

const ACTIONS = new Set(["/click", "/type", "/key", "/scroll"]);

const HUMAN_INPUT = new Set([
  "/human/click",
  "/human/type",
  "/human/key",
  "/human/scroll",
]);

/**
 * Carry out one thing a person did with their mouse or keyboard.
 *
 * Coordinates are viewport pixels, which the surface works out from the screenshot it is displaying:
 * it knows the image's natural size and the size it drew it at, so it can scale a click back. Doing
 * that conversion in the browser rather than here keeps this endpoint bound to page coordinates
 * rather than window coordinates.
 *
 * Nothing a person types here reaches the model. It goes from their keyboard to this browser and
 * stops. That is what makes a password or a one-time code safe to enter during a takeover: not a
 * filter that strips it out afterwards, but a path the model is not on. The same reason the value is
 * never returned and never logged below.
 */
async function performHumanInput(
  target: Page,
  action: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const at = (): { x: number; y: number } => {
    const x = typeof body.x === "number" ? body.x : Number.NaN;
    const y = typeof body.y === "number" ? body.y : Number.NaN;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("A click needs an x and a y inside the page.");
    }
    // Clamped rather than rejected. A click a pixel outside the viewport is a rounding artefact of
    // scaling the screenshot, not a mistake worth refusing.
    return {
      x: Math.min(Math.max(x, 0), VIEWPORT.width - 1),
      y: Math.min(Math.max(y, 0), VIEWPORT.height - 1),
    };
  };

  if (action === "/human/click") {
    const { x, y } = at();
    await target.mouse.click(x, y);
    return { action: "human_click", url: target.url() };
  }

  if (action === "/human/type") {
    if (typeof body.text !== "string") {
      throw new Error("Typing needs text.");
    }
    // `insertText` rather than per-key typing: a person pasting a one-time code should not have it
    // arrive one character at a time into a field that reformats as you go.
    await target.keyboard.insertText(body.text);
    // Length only, never the value. See the note above about the model not being on this path.
    return {
      action: "human_type",
      characters: body.text.length,
      url: target.url(),
    };
  }

  if (action === "/human/key") {
    if (typeof body.key !== "string" || !body.key) {
      throw new Error("A key press needs a key name.");
    }
    await target.keyboard.press(body.key);
    return { action: "human_key", key: body.key, url: target.url() };
  }

  const parsed = parseScrollDelta(body.deltaY);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const deltaY = parsed.deltaY ?? 400;
  await target.mouse.wheel(0, deltaY);
  return { action: "human_scroll", deltaY, url: target.url() };
}

const ACTION_PROBE_TIMEOUT_MS = 150;

type ActionProbe = {
  url: string;
  title: string;
  notices: string[];
  challengeSignal?: PostActionProbeChallengeSignal;
  ok: boolean;
};

async function probeActionSignals(
  target: Page,
  includeChallenge = false,
): Promise<ActionProbe> {
  const url = target.url();
  const snapshot = await within(
    target.evaluate(collectActionProbeSnapshot, {
      selector: LIMIT_NOTICE_SELECTOR,
      maxLength: LIMIT_NOTICE_MAX_LENGTH,
      includeChallenge,
    }),
    ACTION_PROBE_TIMEOUT_MS,
    null,
  ).catch(() => null);
  if (!snapshot) {
    return { url, title: "", notices: [], ok: false };
  }
  return {
    url,
    title: snapshot.title,
    notices: snapshot.notices,
    ...(snapshot.challengeSignal
      ? { challengeSignal: snapshot.challengeSignal }
      : {}),
    ok: true,
  };
}

/**
 * Carry out one action on the page.
 *
 * Every action that addresses an element goes through {@link locateRef}, so the staleness check
 * cannot be forgotten at a call site. `/key` and `/scroll` may omit a ref and act on the page itself,
 * which is how a Bot presses Enter to submit or scrolls to bring more of a long form into view.
 *
 * Stop has to reach the browser. `signal` is the caller's request going away, the person pressed
 * Stop, and the abort travels from the surface, through the server, to here. Without passing it on,
 * pressing Stop ended the run in the transcript while the click it was meant to prevent carried on
 * landing on a live page. Stop must reach the browser before a high-impact click lands.
 */
type ActionDownloadTracker = {
  cursor: () => number;
  collect: (
    sinceCursor: number,
    waitMs: number,
    signal?: AbortSignal,
  ) => Promise<BrowserDownload[]>;
};

async function performAction(
  session: BotSession,
  target: Page,
  action: string,
  body: ActionBody,
  signal?: AbortSignal,
  getRiskControl?: () => { url: string; reason: string } | undefined,
  downloadTracker?: ActionDownloadTracker,
  options?: { checkChallenge?: boolean; toolCallId?: string },
): Promise<Record<string, unknown>> {
  const actionStartedAt = Date.now();
  const downloadCursor = downloadTracker?.cursor() ?? 0;
  const before = await probeActionSignals(target, false);
  const result = await executeAction(session, target, action, body, signal);
  const after = await probeActionSignals(
    target,
    options?.checkChallenge === true,
  );
  const urlChanged = after.url !== before.url;
  const titleChanged =
    before.ok && after.ok ? after.title !== before.title : false;
  const limitReached =
    before.ok && after.ok
      ? diffNewLimitNotice(before.notices, after.notices)
      : undefined;
  let challenge: ReturnType<typeof handoffChallenge>;
  if (options?.checkChallenge && after.ok && after.challengeSignal) {
    try {
      challenge = handoffChallenge(session.control, after.challengeSignal, {
        toolCallId: options.toolCallId,
      });
    } catch {
      challenge = undefined;
    }
  }
  const riskControl = getRiskControl?.();
  const remainingBudgetMs = Math.max(
    0,
    ACTION_TIMEOUT_MS - (Date.now() - actionStartedAt),
  );
  const downloads = downloadTracker
    ? await downloadTracker.collect(
        downloadCursor,
        Math.min(DOWNLOAD_SETTLE_WAIT_MS, remainingBudgetMs),
        signal,
      )
    : [];
  return {
    ...result,
    urlChanged,
    titleChanged,
    ...(limitReached ? { limitReached } : {}),
    ...(riskControl ? { riskControl } : {}),
    ...(downloads.length > 0 ? { downloads } : {}),
    ...(challenge ? { challenge } : {}),
  };
}

async function executeAction(
  session: BotSession,
  target: Page,
  action: string,
  body: ActionBody,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  // Passed to every Playwright call below. It does not disable the timeout, which still applies.
  const acting = { timeout: ACTION_TIMEOUT_MS, ...(signal ? { signal } : {}) };
  const expected =
    typeof body.snapshotId === "number" ? body.snapshotId : undefined;
  const ref = typeof body.ref === "string" && body.ref ? body.ref : undefined;

  if (action === "/click") {
    if (!ref) throw new Error("A click needs the ref of an element to click.");
    // 原生下拉框（§100）：点开会弹出页面外的系统列表，之后填写 / 按键都会卡到超时。
    // 点下拉框本身只聚焦并列出选项；点其中一项就直接选中它。
    const { locator: element, native } = await resolveRefWithNativeKind(
      session,
      target,
      ref,
      expected,
    );
    if (native === "select") {
      const listed = await focusNativeSelect(element, ACTION_TIMEOUT_MS);
      return {
        action: "click",
        ref,
        nativeSelect: true,
        ...listed,
        hint: NATIVE_SELECT_HINT,
        url: target.url(),
      };
    }
    if (native === "option") {
      const chosen = await chooseClickedOption(element, acting);
      return { action: "select", ref, selected: chosen, url: target.url() };
    }
    await element.click(acting);
    return { action: "click", ref, url: target.url() };
  }

  if (action === "/type") {
    if (!ref) throw new Error("Typing needs the ref of a field to type into.");
    if (typeof body.text !== "string") {
      throw new Error("Typing needs the text to enter.");
    }
    // 原生下拉框（§100）：「填写」= 选中文字或值对应的那一项。select 不是输入框，`fill` 会一直等到超时。
    const { locator: field, native } = await resolveRefWithNativeKind(
      session,
      target,
      ref,
      expected,
    );
    if (native === "select") {
      const chosen = await chooseNativeOption(field, body.text, acting);
      return {
        action: "select",
        ref,
        selected: { label: chosen.label, value: chosen.value },
        url: target.url(),
      };
    }
    // `fill` rather than keystrokes for inputs and text areas: it clears the field first, which is
    // what "put this value in this box" means. Typing into a field a previous attempt half-filled
    // otherwise appends, and the form ends up with "AlicAlice" in it. Rich-text boxes are typed key
    // by key (see typing.ts) and every path is read back and verified before success is reported.
    const typed = await typeIntoField(target, field, body.text, acting);
    if (body.submit === true) {
      await field.press("Enter", acting);
    } else if (body.text.length > 0) {
      // JS 日期选择器（如 Bootstrap Datepicker）在 fill 后内部状态未同步且弹窗挡住下方控件，失焦时会把值清空。
      await field
        .evaluate(
          (el: Element, value: string) => {
            if (
              !(
                el instanceof HTMLInputElement ||
                el instanceof HTMLTextAreaElement
              )
            )
              return;
            const jq = (
              window as unknown as {
                jQuery?: (node: Element) => {
                  datepicker?: (cmd: string, arg?: string) => unknown;
                };
              }
            ).jQuery;
            const dp = jq ? jq(el) : undefined;
            if (dp && typeof dp.datepicker === "function") {
              try {
                dp.datepicker("update", value);
                dp.datepicker("hide");
              } catch { /* ignore: datepicker widget may be detached */ }
            }
            if (el.value !== value) {
              el.value = value;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            }
            el.addEventListener(
              "blur",
              () => {
                if (el.value === "") {
                  el.value = value;
                  el.dispatchEvent(new Event("input", { bubbles: true }));
                  el.dispatchEvent(new Event("change", { bubbles: true }));
                }
              },
              { once: true },
            );
          },
          body.text,
          { timeout: ACTION_TIMEOUT_MS },
        )
        .catch(() => undefined);
    }
    // The text itself is deliberately NOT returned. It is echoed nowhere: this response is read by
    // the model and logged by the server, and a value typed into a form is exactly where a password
    // or a card number lives. The caller already knows what it sent.
    return {
      action: "type",
      ref,
      characters: typed.characters,
      verified: true,
      submitted: body.submit === true,
      url: target.url(),
    };
  }

  if (action === "/key") {
    if (typeof body.key !== "string" || !body.key) {
      throw new Error("A key press needs a key name, such as Enter or Tab.");
    }
    if (ref) {
      // 原生下拉框上按键：弹出的系统列表会让按键卡到超时（用户截图里的第二轮）。先收起列表，
      // 结果里提醒机器人用 computer_type 选（§100）。
      const { locator: element, native } = await resolveRefWithNativeKind(
        session,
        target,
        ref,
        expected,
      );
      if (native === "select") {
        await element
          .evaluate((el) => (el as HTMLElement).blur(), undefined, {
            timeout: ACTION_TIMEOUT_MS,
          })
          .catch(() => undefined);
        await element
          .focus({ timeout: ACTION_TIMEOUT_MS })
          .catch(() => undefined);
        // Enter / 空格 / F4 / Alt+↓ 会再弹出系统列表，不按；方向键、字母照常（收起状态下直接换选中项）。
        if (
          !/^(Enter|NumpadEnter|Space| |F4|Alt\+ArrowDown|Alt\+ArrowUp)$/i.test(
            body.key,
          )
        )
          await target.keyboard.press(body.key);
        const listed = await focusNativeSelect(
          element,
          ACTION_TIMEOUT_MS,
        ).catch(() => null);
        return {
          action: "key",
          key: body.key,
          ref,
          nativeSelect: true,
          ...(listed?.selected ? { selected: listed.selected } : {}),
          hint: NATIVE_SELECT_HINT,
          url: target.url(),
        };
      }
      await element.press(body.key, acting);
    } else {
      await target.keyboard.press(body.key);
    }
    return { action: "key", key: body.key, ref, url: target.url() };
  }

  // Scroll. A plain wheel event on the page, which is what moves a long form, rather than scrolling a
  // specific element into view: the Bot asked to see further down, not to hunt for one control.
  const parsed = parseScrollDelta(body.deltaY);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const deltaY = parsed.deltaY ?? 600;
  await target.mouse.wheel(0, deltaY);
  return { action: "scroll", deltaY, url: target.url() };
}

function describe(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * Which status a file failure deserves.
 *
 * A path outside the workspace is the caller asking for something it may never have, so 403: retrying
 * it unchanged will never work, and it is not a fault. A missing download is 404, an oversized
 * download is 413, and an ordinary bad file request is 400, because a different request could
 * succeed. Collapsing these into 500 would tell the caller the computer is broken and invite a retry
 * of the same request.
 */
function fileStatus(error: unknown): 400 | 403 | 404 | 413 | 500 {
  if (error instanceof WorkspacePathError) return 403;
  if (error instanceof WorkspaceFileTooLargeError) return 413;
  if (error instanceof WorkspaceFileNotFoundError) return 404;
  if (error instanceof WorkspaceFileError) return 400;
  return 500;
}

console.info(`agent-computer listening on http://127.0.0.1:${PORT}`);

/**
 * Hand the profile back before dying.
 *
 * `docker stop` and a Kubernetes eviction both send SIGTERM and then wait, so this is the window in
 * which Chromium can flush its profile to the volume. This is the graceful-shutdown path for normal
 * container restarts.
 *
 * `stop_grace_period` in docker-compose.yml is what gives this time to run.
 */
let shuttingDown = false;

async function shutDown(reason: string, exitCode: number): Promise<void> {
  if (shuttingDown) return;
  // Set before the first await: a display exiting while Chromium flushes is part of this shutdown,
  // not a second failure racing it.
  shuttingDown = true;
  console.info(`${reason}: closing the browser so its profile is flushed`);
  await profiles.closeAll();
  await sessions.flushAll();
  await VIRTUAL_DISPLAY?.stop();
  process.exit(exitCode);
}

if (VIRTUAL_DISPLAY) {
  void VIRTUAL_DISPLAY.terminated.then(({ code, expected }) => {
    if (expected || shuttingDown) return;
    console.error(
      JSON.stringify({
        type: "computer-virtual-display-exited",
        exitCode: code,
      }),
    );
    // A headed Chromium cannot recover without its display. Let the container restart policy build
    // the pair together again instead of advertising a healthy service whose next browser fails.
    void shutDown("virtual display exited", 1);
  });
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void shutDown(signal, 0);
  });
}

/*
 * 未捕获异常与未处理拒绝的最后一道记录：容器编排（s6 / restart policy）负责把这个进程拉回来，
 * 所以这里唯一的职责是让死因进日志——且进日志前必须脱敏。Playwright/CDP 的错误文本常引用
 * 上游 URL（带签名 query、userinfo）与请求头，原样写出就是把会话凭据存进容器日志。
 * 不 swallow：uncaughtException 之后进程状态不可信，记录即退出，由重启策略重建干净进程；
 * unhandledRejection 只记录——它多半来自一条已经输掉的竞速（半死浏览器的 teardown），
 * 进程本身仍然完好，杀掉它反而把其他 Bot 的浏览器一起拖下水。
 */
process.on("uncaughtException", (error: unknown) => {
  console.error(
    JSON.stringify({
      type: "computer-fatal",
      kind: "uncaughtException",
      error: redactDiagnosticText(
        error instanceof Error ? (error.stack ?? error.message) : error,
      ),
    }),
  );
  process.exit(1);
});
process.on("unhandledRejection", (error: unknown) => {
  console.error(
    JSON.stringify({
      type: "computer-unhandled-rejection",
      error: redactDiagnosticText(
        error instanceof Error ? (error.stack ?? error.message) : error,
      ),
    }),
  );
});

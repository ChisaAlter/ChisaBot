import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Spec } from "@json-render/react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  detectSettledImageElement,
  imagePartialFailedMessage,
  imageUnavailableMessage,
} from "@/components/rich-previews/image-state";
import { Lightbox } from "@/components/rich-previews/lightbox";
import {
  forgetRememberedPreviews,
  PREVIEW_PENDING_POLL_MAX,
  previewClient,
} from "@/components/rich-previews/link-preview-query";
import {
  ImagePile,
  MessageRichPreviews,
} from "@/components/rich-previews/rich-previews";
import { useImageLoadState } from "@/hooks";
import { ToolRendererProvider, useRenderToolCall } from "@/lib/chat/renderers";
import {
  ChatFileTools,
  FileToolCard,
  ImageToolCard,
} from "@/lib/conversations/chat-file-tools";
import { JsonRenderSurface } from "@/lib/conversations/json-render-surface";
import {
  ToolTurnEndedContext,
  unfinishedToolText,
} from "@/lib/conversations/tool-renderers";
import { inspectRenderUiSpec } from "../../shared/json-render/catalog";
import { settleReactWork } from "./settle-react-work";

/**
 * CB-158（DESIGN.md §161）：聊天与生成式界面图片占位与退化统一状态机回归测试。
 * 覆盖：
 * 1) detectSettledImageElement（缓存命中 / lazy 未拉取与 happy-dom / 已结算预失败）与统一文案；
 * 2) useImageLoadState 换 src 重置与挂载前预失败竞态；
 * 3) 外链 Markdown 图片解析中骨架、失败/非 direct 退化卡（绝不自动直连第三方、永不静默消失）；
 * 4) ImagePile 全失败文件名保留与多图部分失败提示；
 * 5) json-render RenderImage 加载骨架、失败退化且禁止打开空灯箱（有 href 保留原页外链）；
 * 6) ImageToolCard / FileToolCard 在 ToolTurnEndedContext=true 时收敛为静态终态与 UNFINISHED 字典补全；
 * 7) Lightbox 加载中温和提示与失败退化。
 */

let realFetch: typeof fetch;
let fetchImpl: (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  realFetch = globalThis.fetch;
  fetchImpl = async () => new Response(null, { status: 404 });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetchImpl(input, init)) as typeof fetch;
});

afterEach(() => {
  cleanup();
  previewClient.clear();
  forgetRememberedPreviews();
  window.sessionStorage.clear();
  fetchImpl = async () => new Response(null, { status: 404 });
});

afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = realFetch;
  await GlobalRegistrator.unregister();
});

describe("detectSettledImageElement 与统一失败文案", () => {
  test("complete && naturalWidth > 0 判 loaded；未拉取或 happy-dom 默认保持 loading；有资源条目且 naturalWidth === 0 判 failed", () => {
    expect(detectSettledImageElement(null)).toBe("loading");
    expect(
      detectSettledImageElement({
        complete: false,
        naturalWidth: 0,
        naturalHeight: 0,
        currentSrc: "http://localhost/a.png",
      }),
    ).toBe("loading");
    expect(
      detectSettledImageElement({
        complete: true,
        naturalWidth: 800,
        naturalHeight: 600,
        currentSrc: "http://localhost/a.png",
      }),
    ).toBe("loaded");
    // loading="lazy" 未入视口或 happy-dom 默认：complete=true, naturalWidth=0，但无资源条目 → 保持 loading
    expect(
      detectSettledImageElement(
        {
          complete: true,
          naturalWidth: 0,
          naturalHeight: 0,
          currentSrc: "http://localhost/lazy.png",
        },
        false,
      ),
    ).toBe("loading");
    // 真浏览器已发请求且失败：存在资源结算条目 → 判 failed
    expect(
      detectSettledImageElement(
        {
          complete: true,
          naturalWidth: 0,
          naturalHeight: 0,
          currentSrc: "http://localhost/broken.png",
        },
        true,
      ),
    ).toBe("failed");
    // 无 currentSrc 时不误判 failed
    expect(
      detectSettledImageElement(
        {
          complete: true,
          naturalWidth: 0,
          naturalHeight: 0,
          currentSrc: "",
        },
        true,
      ),
    ).toBe("loading");
  });

  test("imageUnavailableMessage 与 imagePartialFailedMessage 保留文件名并处理无名退化", () => {
    expect(imageUnavailableMessage(["gone.png"], 1)).toBe(
      "看不到「gone.png」了。",
    );
    expect(imageUnavailableMessage([undefined], 1)).toBe("看不到这张附件了。");
    expect(imageUnavailableMessage([undefined], 1, "此附件不可用。")).toBe(
      "此附件不可用。",
    );
    expect(imageUnavailableMessage(["a.png", "b.png"], 2)).toBe(
      "看不到「a.png」「b.png」了。",
    );
    expect(imageUnavailableMessage(["a.png", "b.png", "c.png"], 3)).toBe(
      "看不到「a.png」「b.png」等 3 张图片了。",
    );
    expect(imageUnavailableMessage([undefined, undefined], 2)).toBe(
      "看不到这 2 张图片了。",
    );
    expect(imagePartialFailedMessage(["c.png"], 1)).toEqual({
      text: "另有 1 张图片无法加载（c.png）",
      title: "c.png",
    });
    expect(imagePartialFailedMessage(["b.png", "c.png"], 2)).toEqual({
      text: "另有 2 张图片无法加载",
      title: "b.png、c.png",
    });
  });
});

describe("useImageLoadState 状态重置与预失败竞态", () => {
  function ProbeImage({
    src,
    onLoaded,
    onFailed,
  }: {
    src: string | null;
    onLoaded?: () => void;
    onFailed?: () => void;
  }) {
    const { state, imgRef, onLoad, onError } = useImageLoadState(src, {
      onLoaded,
      onFailed,
    });
    return (
      <div data-load-state={state} data-testid="probe-wrap">
        {src ? (
          <img
            alt="probe"
            onError={onError}
            onLoad={onLoad}
            ref={imgRef}
            src={src}
          />
        ) : null}
      </div>
    );
  }

  test("换 src 时自动重置为 loading，不继承旧 URL 的 loaded 或 failed 态", () => {
    const view = render(<ProbeImage src="/api/chat-files/img-1.png" />);
    const wrap = view.getByTestId("probe-wrap");
    expect(wrap.getAttribute("data-load-state")).toBe("loading");

    fireEvent.load(view.getByRole("img"));
    expect(wrap.getAttribute("data-load-state")).toBe("loaded");

    view.rerender(<ProbeImage src="/api/chat-files/img-2.png" />);
    expect(wrap.getAttribute("data-load-state")).toBe("loading");

    fireEvent.error(view.getByRole("img"));
    expect(wrap.getAttribute("data-load-state")).toBe("failed");

    view.rerender(<ProbeImage src="/api/chat-files/img-3.png" />);
    expect(wrap.getAttribute("data-load-state")).toBe("loading");
  });

  test("挂载前预失败竞态（有已结算资源条目 + complete + naturalWidth === 0）自动切为 failed", () => {
    const targetUrl = "http://localhost/api/chat-files/pre-failed.png";
    const origGetEntries = performance.getEntriesByName;
    performance.getEntriesByName = ((name: string) =>
      name === targetUrl
        ? ([{ name }] as unknown as PerformanceEntryList)
        : []) as typeof performance.getEntriesByName;
    let failedCalls = 0;
    try {
      const view = render(
        <ProbeImage
          onFailed={() => {
            failedCalls += 1;
          }}
          src="/api/chat-files/pre-failed.png"
        />,
      );
      expect(
        view.getByTestId("probe-wrap").getAttribute("data-load-state"),
      ).toBe("failed");
      expect(failedCalls).toBe(1);
    } finally {
      performance.getEntriesByName = origGetEntries;
    }
  });
});

describe("外链 Markdown 图片解析态与失败退化", () => {
  test("解析 pending 时显示 .rp-image-resolving 骨架（不直连第三方），完成后就地换为本站转存图", async () => {
    let release!: (res: Response) => void;
    fetchImpl = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });

    const view = render(
      <MessageRichPreviews text="![落日海面](https://cdn.example.com/sunset.jpg)" />,
    );

    const skeleton = view.getByTestId("rp-external-image-resolving");
    expect(skeleton.classList.contains("rp-image-resolving")).toBe(true);
    expect(skeleton.getAttribute("data-surface")).toBe("inset");
    expect(skeleton.getAttribute("aria-busy")).toBe("true");
    expect(skeleton.style.width).toBe("240px");
    // 绝不渲染指向第三方域名的 <img>
    expect(view.container.querySelector("img")).toBeNull();

    release(
      new Response(
        JSON.stringify({
          preview: {
            url: "https://cdn.example.com/sunset.jpg",
            finalUrl: "https://cdn.example.com/sunset.jpg",
            title: "sunset.jpg",
            siteName: "Example",
            domain: "cdn.example.com",
            description: "",
            image: "/api/link-preview/image/cached-sunset",
            imageKind: "direct",
            imagePending: false,
            imageWidth: 800,
            imageHeight: 600,
            favicon: null,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await waitFor(() => {
      const img = view.container.querySelector("img");
      expect(img?.getAttribute("src")).toBe(
        "/api/link-preview/image/cached-sunset",
      );
    });
    expect(view.queryByTestId("rp-external-image-resolving")).toBeNull();
  });

  test("外链图转存失败或返回非 direct 图片时渲染可见 .rp-image-fallback 退化卡与原页链接而非静默消失", async () => {
    fetchImpl = async (input) => {
      const raw = String(input);
      if (raw.includes("non-direct")) {
        return new Response(
          JSON.stringify({
            preview: {
              url: "https://blog.example.com/non-direct",
              finalUrl: "https://blog.example.com/non-direct",
              title: "某篇博客",
              siteName: "Blog",
              domain: "blog.example.com",
              description: "",
              image: "/api/link-preview/image/og-1",
              imageKind: "og",
              imagePending: false,
              favicon: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 502 });
    };

    const view = render(
      <MessageRichPreviews
        text={
          "![架构图](https://img.example.com/broken.png)\n![](https://blog.example.com/non-direct)"
        }
      />,
    );

    const cards = await view.findAllByTestId("rp-external-image-failed");
    expect(cards).toHaveLength(2);
    expect(view.container.querySelector("img")).toBeNull();

    expect(cards[0]?.getAttribute("role")).toBe("note");
    expect(cards[0]?.getAttribute("data-surface")).toBe("inset");
    expect(cards[0]?.textContent).toContain("架构图");
    expect(cards[0]?.textContent).toContain("图片无法加载");
    expect(cards[0]?.querySelector("a")?.getAttribute("href")).toBe(
      "https://img.example.com/broken.png",
    );

    // 无 alt 时回落到域名
    expect(cards[1]?.textContent).toContain("blog.example.com");
    expect(cards[1]?.querySelector("a")?.getAttribute("href")).toBe(
      "https://blog.example.com/non-direct",
    );
  });

  test("外链图 imagePending 未达轮询上限时保持骨架，达到 PREVIEW_PENDING_POLL_MAX 后收敛为 .rp-image-fallback", async () => {
    const url = "https://slow.example.com/forever-pending.png";
    const pendingPreview = {
      url,
      finalUrl: url,
      title: "",
      siteName: "Slow",
      domain: "slow.example.com",
      description: "",
      image: null,
      imageKind: "none" as const,
      imagePending: true,
      favicon: null,
    };

    // 第 1 次（< PREVIEW_PENDING_POLL_MAX）：必须继续显示骨架，绝不提前误判失败
    const baseTime = Date.now();
    previewClient.setQueryData(["link-preview", url], pendingPreview, {
      updatedAt: baseTime,
    });
    const view = render(<MessageRichPreviews text={`![超时外链图](${url})`} />);
    expect(view.getByTestId("rp-external-image-resolving")).toBeTruthy();
    expect(view.queryByTestId("rp-external-image-failed")).toBeNull();

    // 继续推进到 PREVIEW_PENDING_POLL_MAX 次仍返回同结构 imagePending: true → 必须触发重渲染并收敛为退化卡
    for (let i = 1; i < PREVIEW_PENDING_POLL_MAX; i += 1) {
      previewClient.setQueryData(["link-preview", url], pendingPreview, {
        updatedAt: baseTime + i * 2500,
      });
    }

    const fallback = await view.findByTestId("rp-external-image-failed");
    expect(view.queryByTestId("rp-external-image-resolving")).toBeNull();
    expect(fallback.getAttribute("role")).toBe("note");
    expect(fallback.textContent).toContain("超时外链图");
    expect(fallback.textContent).toContain("图片无法加载");
    expect(fallback.querySelector("a")?.getAttribute("href")).toBe(url);
  });

  test("外链图转存成功且无 title 时保留 Markdown alt 作为名称，后续 404 退化卡仍能说出名称", async () => {
    const url = "https://cdn.example.com/raw-photo.png";
    previewClient.setQueryData(["link-preview", url], {
      url,
      finalUrl: url,
      title: "",
      siteName: "CDN",
      domain: "cdn.example.com",
      description: "",
      image: "/api/link-preview/image/raw-404",
      imageKind: "direct" as const,
      imagePending: false,
      favicon: null,
    });

    const view = render(
      <MessageRichPreviews text={`![产品原型草图](${url})`} />,
    );
    const img = view.container.querySelector("img") as HTMLImageElement;
    expect(img).not.toBeNull();
    fireEvent.error(img);

    const card = view.getByTestId("image-pile-failed");
    expect(card.textContent).toContain("看不到「产品原型草图」了。");
  });
});

describe("ImagePile 全失败与多图部分失败", () => {
  test("多图部分失败保留剩余牌组并显示 .rp-images-partial-note", () => {
    const view = render(
      <ImagePile
        images={[
          { src: "/api/chat-files/p1", name: "a.png", alt: "图A" },
          { src: "/api/chat-files/p2", name: "b.png", alt: "图B" },
          { src: "/api/chat-files/p3", name: "c.png", alt: "图C" },
        ]}
      />,
    );

    const imgs = [...view.container.querySelectorAll("img")];
    expect(imgs).toHaveLength(3);
    fireEvent.error(imgs[2] as HTMLImageElement);

    expect(view.container.querySelectorAll(".rp-pile-card")).toHaveLength(2);
    const partial = view.getByTestId("image-pile-partial-failed");
    expect(partial.getAttribute("role")).toBe("note");
    expect(partial.textContent).toContain("另有 1 张图片无法加载（c.png）");
  });

  test("多图全失败显示保留文件名的 .rp-image-fallback 退化卡", () => {
    const view = render(
      <ImagePile
        images={[
          { src: "/api/chat-files/all1", name: "alpha.png" },
          { src: "/api/chat-files/all2", name: "beta.png" },
          { src: "/api/chat-files/all3", name: "gamma.png" },
        ]}
      />,
    );

    let guard = 0;
    while (guard < 5) {
      const nextImg = view.container.querySelector("img");
      if (!nextImg) break;
      fireEvent.error(nextImg);
      guard += 1;
    }
    const card = view.getByTestId("image-pile-failed");
    expect(card.getAttribute("role")).toBe("note");
    expect(card.getAttribute("data-surface")).toBe("inset");
    expect(card.textContent).toContain(
      "看不到「alpha.png」「beta.png」等 3 张图片了。",
    );
  });
});

describe("json-render RenderImage 加载骨架与失败退化", () => {
  function buildImageSpec(props: Record<string, unknown>): Spec {
    const verdict = inspectRenderUiSpec(
      JSON.stringify({
        root: "card",
        elements: {
          card: {
            type: "Card",
            props: { title: "图片卡片" },
            children: ["img1"],
          },
          img1: {
            type: "Image",
            props,
            children: [],
          },
        },
      }),
    );
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) throw new Error("invalid spec");
    return verdict.spec as Spec;
  }

  test("onError 后移除 <img> 与 zoom 按钮、显示 .jr-image-fallback、禁止打开 Lightbox", () => {
    const spec = buildImageSpec({
      src: "/api/chat-files/render-broken.png",
      alt: "月度趋势图",
      aspect: "16:9",
    });
    const view = render(<JsonRenderSurface spec={spec} streaming={false} />);

    const frame = view.container.querySelector(".jr-image-frame");
    expect(frame?.getAttribute("data-load-state")).toBe("loading");
    expect(frame?.getAttribute("data-surface")).toBe("inset");

    const img = view.container.querySelector("img") as HTMLImageElement;
    fireEvent.error(img);

    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("button.cursor-zoom-in")).toBeNull();
    expect(view.queryByRole("dialog")).toBeNull();

    const fallback = view.getByTestId("jr-image-fallback");
    expect(fallback.getAttribute("role")).toBe("note");
    expect(fallback.getAttribute("data-surface")).toBe("inset");
    expect(fallback.textContent).toContain("无法加载图片：月度趋势图");
  });

  test("带 href 的 RenderImage 在 onError 后仍保留外链入口", () => {
    const spec = buildImageSpec({
      src: "/api/chat-files/render-link-broken.png",
      alt: "官网封面",
      href: "https://example.com/page",
    });
    const view = render(<JsonRenderSurface spec={spec} streaming={false} />);
    fireEvent.error(view.container.querySelector("img") as HTMLImageElement);

    const fallback = view.getByTestId("jr-image-fallback");
    const link = fallback.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/page");
    expect(link?.getAttribute("target")).toBe("_blank");
  });
});

describe("ImageToolCard / FileToolCard 中断终态收敛与 UNFINISHED 字典", () => {
  test("UNFINISHED 字典覆盖 image_generate_multi 与 video_generate", () => {
    expect(unfinishedToolText("image_generate")).toBe("画图没有完成");
    expect(unfinishedToolText("image_edit")).toBe("改图没有完成");
    expect(unfinishedToolText("image_generate_multi")).toBe("画图没有完成");
    expect(unfinishedToolText("video_generate")).toBe("生成视频没有完成");
  });

  test("ImageToolCard 在 ToolTurnEndedContext=true 且无结果时不渲染动画占位，收敛为静态终态", () => {
    const live = render(
      <ToolTurnEndedContext.Provider value={false}>
        <ImageToolCard aspect="1 / 1" editing={false} running />
      </ToolTurnEndedContext.Provider>,
    );
    expect(
      live.getByTestId("image-tool-pending").getAttribute("aria-busy"),
    ).toBe("true");
    expect(live.queryByTestId("image-tool-interrupted")).toBeNull();
    live.unmount();

    const endedGen = render(
      <ToolTurnEndedContext.Provider value={true}>
        <ImageToolCard aspect="1 / 1" editing={false} running />
      </ToolTurnEndedContext.Provider>,
    );
    expect(endedGen.queryByTestId("image-tool-pending")).toBeNull();
    const noteGen = endedGen.getByTestId("image-tool-interrupted");
    expect(noteGen.getAttribute("role")).toBe("note");
    expect(noteGen.getAttribute("data-surface")).toBe("inset");
    expect(noteGen.textContent).toContain("画图没有完成");
    endedGen.unmount();

    const endedEdit = render(
      <ToolTurnEndedContext.Provider value={true}>
        <ImageToolCard aspect="4 / 3" editing running />
      </ToolTurnEndedContext.Provider>,
    );
    expect(endedEdit.queryByTestId("image-tool-pending")).toBeNull();
    expect(
      endedEdit.getByTestId("image-tool-interrupted").textContent,
    ).toContain("改图没有完成");
  });

  test("通过 ChatFileTools 渲染 image_generate_multi 与 video_generate 在回合结束无结果时收敛为静态终态", () => {
    function ToolPreview({
      toolName,
      args,
      turnEnded,
    }: {
      toolName: string;
      args: string;
      turnEnded: boolean;
    }) {
      const renderToolCall = useRenderToolCall();
      return (
        <ToolTurnEndedContext.Provider value={turnEnded}>
          {renderToolCall({
            toolCall: {
              id: `tc-${toolName}`,
              type: "function",
              function: { name: toolName, arguments: args },
            },
          })}
        </ToolTurnEndedContext.Provider>
      );
    }

    const multi = render(
      <ToolRendererProvider>
        <ChatFileTools />
        <ToolPreview
          args={JSON.stringify({ prompt: "两只猫" })}
          toolName="image_generate_multi"
          turnEnded
        />
      </ToolRendererProvider>,
    );
    expect(multi.queryByTestId("image-tool-pending")).toBeNull();
    expect(multi.getByTestId("image-tool-interrupted").textContent).toContain(
      "画图没有完成",
    );
    multi.unmount();

    const video = render(
      <ToolRendererProvider>
        <ChatFileTools />
        <ToolPreview
          args={JSON.stringify({ action: "submit", prompt: "海浪" })}
          toolName="video_generate"
          turnEnded
        />
      </ToolRendererProvider>,
    );
    expect(video.queryByTestId("file-tool-pending")).toBeNull();
    expect(video.getByTestId("file-tool-interrupted").textContent).toContain(
      "生成视频没有完成",
    );
    video.unmount();

    const directFile = render(
      <ToolTurnEndedContext.Provider value={true}>
        <FileToolCard
          interruptedLabel="分享文件没有完成"
          name="report.pdf"
          running
        />
      </ToolTurnEndedContext.Provider>,
    );
    expect(directFile.queryByTestId("file-tool-pending")).toBeNull();
    expect(
      directFile.getByTestId("file-tool-interrupted").textContent,
    ).toContain("分享文件没有完成");
  });
});

describe("Lightbox 加载中提示与失败退化", () => {
  test("大图加载中显温和指示、onLoad 后消失、onError 后切 role=note 退化句", () => {
    const view = render(
      <Lightbox
        images={[{ src: "/api/chat-files/big.png", name: "big.png" }]}
        onClose={() => {}}
        startIndex={0}
      />,
    );
    expect(view.getByTestId("rp-lightbox-loading")).toBeTruthy();
    const img = document.querySelector(
      "img.rp-lightbox-img",
    ) as HTMLImageElement;
    fireEvent.load(img);
    expect(view.queryByTestId("rp-lightbox-loading")).toBeNull();

    fireEvent.error(img);
    const failed = view.getByTestId("rp-lightbox-failed");
    expect(failed.getAttribute("role")).toBe("note");
    expect(failed.textContent).toContain("看不到「big.png」了。");
  });

  test("styles.css 中 .rp-lightbox-stage[data-dragging] 位于 [data-load-state=loaded] 之后且 loaded 态不覆盖 transition", () => {
    const css = readFileSync(
      path.join(import.meta.dir, "../src/styles.css"),
      "utf8",
    );
    const loadedMatch = css.match(
      /\.rp-lightbox-stage\[data-load-state="loaded"\]\s+\.rp-lightbox-img\s*\{([^}]*)\}/,
    );
    const draggingMatch = css.match(
      /\.rp-lightbox-stage\[data-dragging\]\s+\.rp-lightbox-img\s*\{([^}]*)\}/,
    );
    expect(loadedMatch).toBeTruthy();
    expect(draggingMatch).toBeTruthy();
    expect(loadedMatch?.[1]).not.toMatch(/transition\s*:/);
    expect(draggingMatch?.[1]).toMatch(/transition\s*:\s*none/);
    expect(draggingMatch?.index ?? -1).toBeGreaterThan(
      loadedMatch?.index ?? Number.POSITIVE_INFINITY,
    );
  });
});

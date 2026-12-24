import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { previewClient } from "@/components/rich-previews/link-preview-query";
import { MessageRichPreviews } from "@/components/rich-previews/rich-previews";

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  previewClient.clear();
  globalThis.fetch = originalFetch;
});

function previewResponse(url: string, image: string | null) {
  return Response.json({
    preview: {
      url,
      finalUrl: url,
      title: "favicon.ico",
      siteName: "",
      domain: "www.google.com",
      description: "",
      image,
      imageKind: image ? "direct" : "none",
      imagePending: false,
      favicon: null,
    },
  });
}

describe("Markdown image cards", () => {
  test("renders a same-origin absolute image directly without link-preview", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;

    const view = render(
      <MessageRichPreviews
        align="start"
        streaming={false}
        text={"![same](http://localhost/favicon-32.png)"}
      />,
    );

    await waitFor(() => {
      expect(
        view.container.querySelector(
          'img[src="http://localhost/favicon-32.png"]',
        ),
      ).not.toBeNull();
    });
    expect(calls).toEqual([]);
    expect(view.queryByTestId("rp-external-image-failed")).toBeNull();
  });

  test("renders a same-origin relative image directly without link-preview", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;

    const view = render(
      <MessageRichPreviews
        align="start"
        streaming={false}
        text={"![same](/favicon-32.png)"}
      />,
    );

    await waitFor(() => {
      expect(
        view.container.querySelector('img[src="/favicon-32.png"]'),
      ).not.toBeNull();
    });
    expect(calls).toEqual([]);
  });

  test("routes a remote image through link-preview and never loads it directly", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/link-preview")) {
        return previewResponse(
          "https://www.google.com/favicon.ico",
          "/api/link-preview/asset/abc123",
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const view = render(
      <MessageRichPreviews
        align="start"
        streaming={false}
        text={"![remote](https://www.google.com/favicon.ico)"}
      />,
    );

    await waitFor(() => {
      expect(
        view.container.querySelector(
          'img[src="/api/link-preview/asset/abc123"]',
        ),
      ).not.toBeNull();
    });
    expect(
      calls.some((url) =>
        url.startsWith(
          "/api/link-preview?url=https%3A%2F%2Fwww.google.com%2Ffavicon.ico",
        ),
      ),
    ).toBe(true);
    expect(
      view.container.querySelector('img[src*="google.com"]'),
    ).toBeNull();
  });

  test("renders a same-origin absolute image directly alongside a remote proxied image", async () => {
    const originalHref = window.location.href;
    const happyDom = (
      window as { happyDOM?: { setURL?: (url: string) => void } }
    ).happyDOM;
    happyDom?.setURL?.("https://ayase.cn:8443/");
    try {
      const calls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/api/link-preview")) {
          return previewResponse(
            "https://www.google.com/favicon.ico",
            "/api/link-preview/asset/abc123",
          );
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const view = render(
        <MessageRichPreviews
          align="start"
          streaming={false}
          text={
            "![remote](https://www.google.com/favicon.ico)\n\n![same](https://ayase.cn:8443/favicon-32.png)"
          }
        />,
      );

      await waitFor(() => {
        expect(
          view.container.querySelector(
            'img[src="https://ayase.cn:8443/favicon-32.png"]',
          ),
        ).not.toBeNull();
        expect(
          view.container.querySelector(
            'img[src="/api/link-preview/asset/abc123"]',
          ),
        ).not.toBeNull();
      });
      expect(
        calls.some((url) => url.includes(encodeURIComponent("ayase.cn"))),
      ).toBe(false);
      expect(view.queryByTestId("rp-external-image-failed")).toBeNull();
    } finally {
      happyDom?.setURL?.(originalHref);
    }
  });

  test("shows the fallback card when a remote image preview fails", async () => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 422 })) as unknown as typeof fetch;

    const view = render(
      <MessageRichPreviews
        align="start"
        streaming={false}
        text={"![remote](https://www.google.com/favicon.ico)"}
      />,
    );

    await waitFor(() => {
      expect(view.getByTestId("rp-external-image-failed")).not.toBeNull();
    });
    expect(
      view.container.querySelector('img[src*="google.com"]'),
    ).toBeNull();
  });
});

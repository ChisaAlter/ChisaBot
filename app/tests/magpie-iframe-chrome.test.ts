import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { useExternalConnection } from "@/hooks";
import {
  bindEmbeddedIframeLogoutHider,
  hideLogoutControlsInDocument,
} from "@/routes/_authed/admin/magpie/iframe-chrome";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

function createSameOriginIframe() {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const iframeDoc = document.implementation.createHTMLDocument("magpie");
  Object.defineProperty(iframe, "contentDocument", {
    configurable: true,
    value: iframeDoc,
  });
  return { iframe, iframeDoc };
}

describe("hideLogoutControlsInDocument", () => {
  test("隐藏嵌入页内部的中英文退出登录按钮与链接并保持幂等，保留正常操作", () => {
    document.body.innerHTML = `
      <header>
        <button id="save-btn" type="button">保存配置</button>
        <button id="zh-logout" type="button">退出登录</button>
        <button id="aria-logout" aria-label="Sign out" type="button">×</button>
        <a id="href-logout" href="/auth/logout">账户</a>
        <a id="docs-link" href="/models">模型列表</a>
      </header>
    `;

    expect(hideLogoutControlsInDocument(document)).toBe(3);
    expect(hideLogoutControlsInDocument(document)).toBe(0);

    const zhLogout = document.getElementById("zh-logout");
    const ariaLogout = document.getElementById("aria-logout");
    const hrefLogout = document.getElementById("href-logout");
    const saveBtn = document.getElementById("save-btn");
    const docsLink = document.getElementById("docs-link");

    expect(zhLogout?.style.display).toBe("none");
    expect(zhLogout?.getAttribute("aria-hidden")).toBe("true");
    expect(ariaLogout?.style.display).toBe("none");
    expect(hrefLogout?.style.display).toBe("none");
    expect(saveBtn?.style.display).toBe("");
    expect(docsLink?.style.display).toBe("");
  });

  test("bindEmbeddedIframeLogoutHider 自动隐藏动态改写的退出按钮，卸载后停止拦截", async () => {
    const { iframe, iframeDoc } = createSameOriginIframe();
    iframeDoc.body.innerHTML = `
      <nav>
        <button id="dynamic-btn" type="button">账户设置</button>
        <a id="dynamic-link" href="/settings">个人中心</a>
        <span id="dynamic-label-btn" role="button" aria-label="更多操作">···</span>
        <button id="trim-btn" type="button"><span id="trim-prefix">设置：</span>退出登录</button>
      </nav>
    `;

    function Harness() {
      useExternalConnection(true, () => bindEmbeddedIframeLogoutHider(iframe));
      return null;
    }

    const view = render(createElement(Harness));
    const dynamicBtn = iframeDoc.getElementById("dynamic-btn");
    const dynamicLink = iframeDoc.getElementById("dynamic-link");
    const dynamicLabelBtn = iframeDoc.getElementById("dynamic-label-btn");
    const trimBtn = iframeDoc.getElementById("trim-btn");
    const trimPrefix = iframeDoc.getElementById("trim-prefix");
    if (
      !dynamicBtn ||
      !dynamicLink ||
      !dynamicLabelBtn ||
      !trimBtn ||
      !trimPrefix
    ) {
      throw new Error("missing iframe elements");
    }

    expect(dynamicBtn.style.display).toBe("");
    dynamicLink.setAttribute("href", "/logout");
    dynamicLabelBtn.setAttribute("aria-label", "Log out");
    if (dynamicBtn.firstChild) {
      dynamicBtn.firstChild.nodeValue = "退出登录";
    }
    trimPrefix.remove();

    await waitFor(() => {
      expect(dynamicLink.style.display).toBe("none");
      expect(dynamicLabelBtn.style.display).toBe("none");
      expect(dynamicBtn.style.display).toBe("none");
      expect(trimBtn.style.display).toBe("none");
    });

    view.unmount();
    const afterUnmountBtn = iframeDoc.createElement("button");
    afterUnmountBtn.textContent = "退出登录";
    iframeDoc.body.appendChild(afterUnmountBtn);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(afterUnmountBtn.style.display).toBe("");
  });
});

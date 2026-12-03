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
import {
  hideLogoutControlsInDocument,
  useHideEmbeddedIframeLogout,
} from "@/hooks";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost/" }));
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

describe("hideLogoutControlsInDocument", () => {
  test("隐藏嵌入页内部的中英文退出登录按钮与链接，保留正常管理操作按钮", () => {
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
    // 幂等重复执行不会重复计数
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

  test("useHideEmbeddedIframeLogout 监听现有节点的 href / aria-label / 文本动态变更并仅清理对应控件", async () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const iframeDoc = document.implementation.createHTMLDocument("magpie");
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      value: iframeDoc,
    });

    iframeDoc.body.innerHTML = `
      <div id="unrelated-direct">临时提示</div>
      <nav>
        <button id="dynamic-btn" type="button">账户设置</button>
        <a id="dynamic-link" href="/settings">个人中心</a>
        <span id="dynamic-label-btn" role="button" aria-label="更多操作">···</span>
        <button id="trim-btn" type="button"><span id="trim-prefix">设置：</span>退出登录</button>
      </nav>
    `;

    function Harness({ active }: { active: boolean }) {
      useHideEmbeddedIframeLogout(iframe, active);
      return null;
    }

    let bodyQueryCount = 0;
    let docQueryCount = 0;
    const origBodyQueryAll = iframeDoc.body.querySelectorAll.bind(iframeDoc.body);
    const origDocQueryAll = iframeDoc.querySelectorAll.bind(iframeDoc);
    iframeDoc.body.querySelectorAll = ((selectors: string) => {
      bodyQueryCount += 1;
      return origBodyQueryAll(selectors);
    }) as typeof iframeDoc.body.querySelectorAll;
    iframeDoc.querySelectorAll = ((selectors: string) => {
      docQueryCount += 1;
      return origDocQueryAll(selectors);
    }) as typeof iframeDoc.querySelectorAll;

    const view = render(createElement(Harness, { active: true }));
    try {
      const dynamicBtn = iframeDoc.getElementById("dynamic-btn");
      const dynamicLink = iframeDoc.getElementById("dynamic-link");
      const dynamicLabelBtn = iframeDoc.getElementById("dynamic-label-btn");
      const trimBtn = iframeDoc.getElementById("trim-btn");
      const trimPrefix = iframeDoc.getElementById("trim-prefix");
      const unrelatedDirect = iframeDoc.getElementById("unrelated-direct");
      expect(dynamicBtn?.style.display).toBe("");

      // 删除 body 直接子节点：绝不触发 body 或 document 范围 querySelectorAll（锁住全页扫描红线）
      bodyQueryCount = 0;
      docQueryCount = 0;
      unrelatedDirect?.remove();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(bodyQueryCount).toBe(0);
      expect(docQueryCount).toBe(0);

      // 动态改 href 与 aria-label 与文本，以及移除前缀节点暴露退出文案，同样不触发 body/document 扫描
      if (
        !dynamicBtn ||
        !dynamicLink ||
        !dynamicLabelBtn ||
        !trimBtn ||
        !trimPrefix
      ) {
        throw new Error("missing iframe elements");
      }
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
      expect(bodyQueryCount).toBe(0);
      expect(docQueryCount).toBe(0);
    } finally {
      iframeDoc.body.querySelectorAll = origBodyQueryAll;
      iframeDoc.querySelectorAll = origDocQueryAll;
      // 卸载后不再抛出或残留修改
      view.unmount();
    }
  });
});

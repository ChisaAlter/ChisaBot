import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement as h } from "react";
import { ClientError } from "../src/lib/client";
import { formatUserError, presentUserError } from "../src/lib/user-error";

type ToastModule = typeof import("../src/components/ui/toast");
type AsyncActionModule = typeof import("../src/components/ui/async-action");

let toastMod: ToastModule;
let asyncActionMod: AsyncActionModule;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  [toastMod, asyncActionMod] = await Promise.all([
    import("../src/components/ui/toast"),
    import("../src/components/ui/async-action"),
  ]);
}, 20_000);

afterEach(() => {
  toastMod?.resetToastsForTest();
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("presentUserError", () => {
  test("maps HTTP 401, 403, 404, 429, and 5xx ClientError to plain summaries with technical detail", () => {
    const err401 = presentUserError(
      new ClientError("Unauthorized: token expired", 401, {
        code: "AUTH_EXPIRED",
      }),
    );
    expect(err401.summary).toBe("登录状态已失效，请重新登录后再试。");
    expect(err401.status).toBe(401);
    expect(err401.code).toBe("AUTH_EXPIRED");
    expect(err401.detail).toContain("HTTP 401");
    expect(err401.detail).toContain("AUTH_EXPIRED");

    const err403 = presentUserError(
      new ClientError("Forbidden: missing scope admin:write", 403, {
        code: "FORBIDDEN",
      }),
    );
    expect(err403.summary).toBe("当前账号没有执行此操作的权限。");
    expect(err403.detail).toContain("HTTP 403");

    const err404 = presentUserError(
      new ClientError("Route /api/foo not found", 404),
    );
    expect(err404.summary).toBe("请求的内容不存在或已被移除。");
    expect(err404.detail).toContain("HTTP 404");

    const err404Skew = presentUserError(
      new ClientError(
        "当前服务端版本（v0.1.1）低于桌面端（v0.1.2），请在「设置 → 版本与更新」升级服务端。",
        404,
      ),
    );
    expect(err404Skew.summary).toContain("当前服务端版本");

    const err429 = presentUserError(
      new ClientError("Too Many Requests", 429, { code: "RATE_LIMITED" }),
    );
    expect(err429.summary).toBe("操作过于频繁，请稍后再试。");
    expect(err429.detail).toContain("HTTP 429");

    const err500 = presentUserError(
      new ClientError(
        'PostgresError: relation "agent_core" does not exist\n    at query (/app/server/db.ts:12:4)',
        500,
        { code: "INTERNAL_ERROR" },
      ),
    );
    expect(err500.summary).toBe("服务暂时不可用，请稍后重试。");
    expect(err500.summary).not.toContain("PostgresError");
    expect(err500.detail).toContain("HTTP 500");
    expect(err500.detail).toContain("PostgresError");

    const err503 = presentUserError(new ClientError("Service Unavailable", 503));
    expect(err503.summary).toBe("服务暂时不可用，请稍后重试。");
    expect(err503.detail).toContain("HTTP 503");
  });

  test("maps timeout and network errors to plain summaries", () => {
    const abortErr = new Error("The operation was aborted.");
    abortErr.name = "AbortError";
    const presentedAbort = presentUserError(abortErr);
    expect(presentedAbort.summary).toBe("请求超时，请检查网络后重试。");
    expect(presentedAbort.detail).toContain("aborted");

    const timeoutErr = new Error("connect ETIMEDOUT 10.0.0.1:443");
    const presentedTimeout = presentUserError(timeoutErr);
    expect(presentedTimeout.summary).toBe("请求超时，请检查网络后重试。");
    expect(presentedTimeout.detail).toContain("ETIMEDOUT");

    const fetchErr = new TypeError("Failed to fetch");
    const presentedNetwork = presentUserError(fetchErr);
    expect(presentedNetwork.summary).toBe("无法连接到服务，请检查网络后重试。");
    expect(presentedNetwork.detail).toContain("Failed to fetch");
  });

  test("preserves actionable Chinese 4xx validation messages while stripping prefixes, codes, and stacks", () => {
    const clean = presentUserError(
      new ClientError("邮箱地址格式不正确，请重新输入。", 400),
    );
    expect(clean.summary).toBe("邮箱地址格式不正确，请重新输入。");
    expect(clean.detail).toBe("[HTTP 400]");

    const decorated = presentUserError(
      new ClientError(
        "HTTP 422: 密码长度至少为 8 位 (INVALID_PASSWORD)\n    at validate (/app/server/auth.ts:88:9)",
        422,
        { code: "INVALID_PASSWORD" },
      ),
    );
    expect(decorated.summary).toBe("密码长度至少为 8 位");
    expect(decorated.detail).toContain("INVALID_PASSWORD");
    expect(decorated.detail).toContain("at validate");
  });

  test("sanitizes raw technical errors and unknown values using fallback", () => {
    const tech = presentUserError(
      new Error("ECONNREFUSED 127.0.0.1:5432"),
      { fallback: "暂时无法读取连接状态，请稍后重试。" },
    );
    expect(tech.summary).toBe("无法连接到服务，请检查网络后重试。");
    expect(tech.detail).toContain("ECONNREFUSED");

    const internal = presentUserError(
      new Error("COMPOSIO_API_KEY is not configured"),
      { fallback: "账号连接服务暂未就绪，请稍后重试。" },
    );
    expect(internal.summary).toBe("账号连接服务暂未就绪，请稍后重试。");
    expect(internal.summary).not.toContain("COMPOSIO_API_KEY");
    expect(internal.detail).toContain("COMPOSIO_API_KEY");

    const unknownNull = presentUserError(null);
    expect(unknownNull.summary).toBe("操作未能完成，请稍后重试。");
    expect(unknownNull.detail).toBeUndefined();

    const unknownObj = presentUserError(
      { unexpected: true },
      { fallback: "保存失败，请稍后重试。" },
    );
    expect(unknownObj.summary).toBe("保存失败，请稍后重试。");
    expect(unknownObj.detail).toContain("unexpected");

    expect(formatUserError(undefined, "自定义兜底")).toBe("自定义兜底");
  });
});

describe("toast.fromError & useAsyncAction error sanitization", () => {
  test("toast.fromError displays sanitized summary and supports retry action", () => {
    let retried = false;
    const { getByRole, queryByText } = render(h(toastMod.Toaster));

    act(() => {
      toastMod.toast.fromError(
        new ClientError("Internal Server Error: stack trace at server.ts:99", 500),
        {
          fallback: "暂时无法生成今日晨报，请稍后重试。",
          action: {
            label: "重试",
            onClick: () => {
              retried = true;
            },
          },
        },
      );
    });

    const alert = getByRole("alert");
    expect(alert.textContent).toContain("服务暂时不可用，请稍后重试。");
    expect(alert.textContent).not.toContain("stack trace");
    expect(queryByText("重试")).not.toBeNull();

    fireEvent.click(queryByText("重试") as HTMLElement);
    expect(retried).toBe(true);
  });

  test("useAsyncAction sanitizes default errors and legacy errorToast callbacks", async () => {
    function Harness() {
      const defaultAction = asyncActionMod.useAsyncAction(async () => {
        throw new ClientError("SQLITE_BUSY: database is locked", 500);
      });
      const legacyCallbackAction = asyncActionMod.useAsyncAction(
        async () => {
          throw new Error("TypeError: Cannot read properties of undefined");
        },
        { errorToast: (err) => err.message },
      );
      return h(
        "div",
        null,
        h(toastMod.Toaster),
        h(
          "button",
          {
            "data-testid": "run-default",
            onClick: () => void defaultAction.run(),
            type: "button",
          },
          "default",
        ),
        h(
          "button",
          {
            "data-testid": "run-legacy",
            onClick: () => void legacyCallbackAction.run(),
            type: "button",
          },
          "legacy",
        ),
      );
    }

    const { getByTestId, getAllByRole } = render(h(Harness));
    await act(async () => {
      fireEvent.click(getByTestId("run-default"));
      await Promise.resolve();
    });

    const alertsAfterDefault = getAllByRole("alert");
    expect(alertsAfterDefault[0]?.textContent).toContain(
      "操作失败：服务暂时不可用，请稍后重试。",
    );
    expect(alertsAfterDefault[0]?.textContent).not.toContain("SQLITE_BUSY");

    await act(async () => {
      fireEvent.click(getByTestId("run-legacy"));
      await Promise.resolve();
    });

    const alertsAfterLegacy = getAllByRole("alert");
    const lastAlert = alertsAfterLegacy[alertsAfterLegacy.length - 1];
    expect(lastAlert?.textContent).toContain("操作未能完成，请稍后重试。");
    expect(lastAlert?.textContent).not.toContain("TypeError");
  });
});

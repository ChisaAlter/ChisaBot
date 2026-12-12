import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { botAvatarsQueryOptions } from "@/lib/agents/avatars";

type BotAvatarModule = typeof import("@/components/agents/bot-avatar");

let botAvatarMod: BotAvatarModule;
let registeredHere = false;
const activeClients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(botAvatarsQueryOptions().queryKey, {});
  activeClients.push(client);
  return client;
}

function renderWithQuery(ui: ReactNode) {
  const client = createClient();
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  botAvatarMod = await import("@/components/agents/bot-avatar");
}, 20_000);

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) {
    client.clear();
  }
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("BotAvatar accessibility", () => {
  test("exposes labeled outer role=img and hides inner boring-avatars SVG", () => {
    const { BotAvatar } = botAvatarMod;
    const { container } = renderWithQuery(
      <BotAvatar agentId="bot-default" name="助手" size={40} />,
    );

    const outer = container.querySelector<HTMLElement>(
      '[data-avatar="pattern"]',
    );
    expect(outer).not.toBeNull();
    expect(outer?.getAttribute("role")).toBe("img");
    expect(outer?.getAttribute("aria-label")).toBe("助手");
    expect(outer?.getAttribute("aria-hidden")).toBeNull();

    const innerSvg = outer?.querySelector("svg");
    expect(innerSvg).not.toBeNull();
    expect(innerSvg?.getAttribute("aria-hidden")).toBe("true");
    expect(innerSvg?.getAttribute("role")).toBe("presentation");
  });

  test("hides both outer span and inner boring-avatars SVG when decorative", () => {
    const { BotAvatar } = botAvatarMod;
    const { container } = renderWithQuery(
      <BotAvatar agentId="bot-decorative" decorative name="助手" size={32} />,
    );

    const outer = container.querySelector<HTMLElement>(
      '[data-avatar="pattern"]',
    );
    expect(outer).not.toBeNull();
    expect(outer?.getAttribute("aria-hidden")).toBe("true");
    expect(outer?.getAttribute("role")).toBeNull();
    expect(outer?.getAttribute("aria-label")).toBeNull();

    const innerSvg = outer?.querySelector("svg");
    expect(innerSvg).not.toBeNull();
    expect(innerSvg?.getAttribute("aria-hidden")).toBe("true");
    expect(innerSvg?.getAttribute("role")).toBe("presentation");
  });

  test("omits outer role=img when label is empty or whitespace-only", () => {
    const { BotAvatar } = botAvatarMod;
    const { container, rerender } = renderWithQuery(
      <BotAvatar agentId="bot-unnamed" seed="bot-unnamed" size={32} />,
    );

    const checkUnlabeled = () => {
      const outer = container.querySelector<HTMLElement>(
        '[data-avatar="pattern"]',
      );
      expect(outer).not.toBeNull();
      expect(outer?.getAttribute("role")).toBeNull();
      expect(outer?.getAttribute("aria-label")).toBeNull();

      const innerSvg = outer?.querySelector("svg");
      expect(innerSvg).not.toBeNull();
      expect(innerSvg?.getAttribute("aria-hidden")).toBe("true");
      expect(innerSvg?.getAttribute("role")).toBe("presentation");
    };

    checkUnlabeled();

    const client = createClient();
    rerender(
      <QueryClientProvider client={client}>
        <BotAvatar agentId="bot-unnamed" name="   " size={32} />
      </QueryClientProvider>,
    );
    checkUnlabeled();
  });
});

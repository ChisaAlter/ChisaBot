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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { bookmarksQueryOptions } from "@/lib/browser-bookmarks";

let Dialog: typeof import("@/components/ui/dialog").Dialog;
let DialogContent: typeof import("@/components/ui/dialog").DialogContent;
let Sheet: typeof import("@/components/ui/sheet").Sheet;
let SheetContent: typeof import("@/components/ui/sheet").SheetContent;
let DropdownMenu: typeof import("@/components/ui/dropdown-menu").DropdownMenu;
let DropdownMenuContent: typeof import("@/components/ui/dropdown-menu").DropdownMenuContent;
let DropdownMenuItem: typeof import("@/components/ui/dropdown-menu").DropdownMenuItem;
let Tooltip: typeof import("@/components/ui/tooltip").Tooltip;
let TooltipContent: typeof import("@/components/ui/tooltip").TooltipContent;
let TooltipProvider: typeof import("@/components/ui/tooltip").TooltipProvider;
let TooltipTrigger: typeof import("@/components/ui/tooltip").TooltipTrigger;
let BookmarksBar: typeof import("@/components/computer/bookmarks-bar").BookmarksBar;
let registeredHere = false;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  ({ Dialog, DialogContent } = await import("@/components/ui/dialog"));
  ({ Sheet, SheetContent } = await import("@/components/ui/sheet"));
  ({ DropdownMenu, DropdownMenuContent, DropdownMenuItem } = await import(
    "@/components/ui/dropdown-menu"
  ));
  ({ Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import(
    "@/components/ui/tooltip"
  ));
  ({ BookmarksBar } = await import("@/components/computer/bookmarks-bar"));
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("canonical z-index token bindings on shared UI primitives", () => {
  test("Dialog renders overlay and content with z-modal and no raw z-50", async () => {
    render(
      <Dialog open>
        <DialogContent>
          <span>Modal body</span>
        </DialogContent>
      </Dialog>,
    );

    await waitFor(() => {
      const overlay = document.querySelector('[data-slot="dialog-overlay"]');
      const content = document.querySelector('[data-slot="dialog-content"]');
      expect(overlay).not.toBeNull();
      expect(content).not.toBeNull();
      expect(overlay?.className).toContain("z-modal");
      expect(content?.className).toContain("z-modal");
      expect(overlay?.className).not.toContain("z-50");
      expect(content?.className).not.toContain("z-50");
    });
  });

  test("Sheet renders overlay and content with z-sheet and no raw z-50", async () => {
    render(
      <Sheet open>
        <SheetContent>
          <span>Sheet body</span>
        </SheetContent>
      </Sheet>,
    );

    await waitFor(() => {
      const overlay = document.querySelector('[data-slot="sheet-overlay"]');
      const content = document.querySelector('[data-slot="sheet-content"]');
      expect(overlay).not.toBeNull();
      expect(content).not.toBeNull();
      expect(overlay?.className).toContain("z-sheet");
      expect(content?.className).toContain("z-sheet");
      expect(overlay?.className).not.toContain("z-50");
      expect(content?.className).not.toContain("z-50");
    });
  });

  test("DropdownMenu and Tooltip render portaled overlays with z-popover and z-tooltip", async () => {
    render(
      <TooltipProvider>
        <DropdownMenu open>
          <DropdownMenuContent>
            <DropdownMenuItem>Action</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tooltip open>
          <TooltipTrigger render={<button type="button">Hover me</button>} />
          <TooltipContent>Tip copy</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    await waitFor(() => {
      const menu = document.querySelector(
        '[data-slot="dropdown-menu-content"]',
      );
      const tip = document.querySelector('[data-slot="tooltip-content"]');
      expect(menu).not.toBeNull();
      expect(tip).not.toBeNull();
      expect(menu?.className).toContain("z-popover");
      expect(menu?.parentElement?.className).toContain("z-popover");
      expect(menu?.className).not.toContain("z-50");
      expect(tip?.className).toContain("z-tooltip");
      expect(tip?.parentElement?.className).toContain("z-tooltip");
      expect(tip?.className).not.toContain("z-50");
    });
  });
});

describe("BookmarksBar portaled menus above takeover modal", () => {
  test("right-clicking a bookmark chip portals context menu outside .bm-bar with z-popover", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(bookmarksQueryOptions().queryKey, [
      { id: "bm-1", title: "GitHub", url: "https://github.com", position: 0 },
    ]);

    const opened: Array<{ url: string; inNewTab: boolean }> = [];
    const view = render(
      <QueryClientProvider client={queryClient}>
        <div className="computer-takeover z-modal">
          <BookmarksBar
            botId="bot-1"
            driving
            onOpen={(url, inNewTab) => opened.push({ url, inNewTab })}
          />
        </div>
      </QueryClientProvider>,
    );

    const chip = view.getByRole("button", { name: "GitHub" });
    fireEvent.contextMenu(chip);

    await waitFor(() => {
      const menu = document.querySelector('[data-slot="context-menu-content"]');
      expect(menu).not.toBeNull();
      // Portaled outside the takeover modal / .bm-bar so overflow-x: auto never clips it
      const bmBar = view.container.querySelector(".bm-bar");
      expect(bmBar?.contains(menu)).toBe(false);
      expect(menu?.className).toContain("z-popover");
      expect(menu?.parentElement?.className).toContain("z-popover");
    });

    const openItem = document.querySelector(
      '[data-slot="context-menu-item"]',
    ) as HTMLElement | null;
    expect(openItem).not.toBeNull();
    if (openItem) fireEvent.click(openItem);
    expect(opened).toEqual([{ url: "https://github.com", inNewTab: false }]);
  });
});

describe("DetailPanel surface & sheet alignment", () => {
  test("narrow DetailPanel uses .detail-sheet with data-surface=elevated and z-sheet", async () => {
    const { DetailPanel } = await import("@/components/layout/detail-panel");
    render(
      <DetailPanel detail={<div>{"Detail content"}</div>} onClose={() => {}} open title="详情">
        <div>{"Main body"}</div>
      </DetailPanel>,
    );

    await waitFor(() => {
      const sheet = document.querySelector<HTMLElement>(
        '[data-slot="sheet-content"]',
      );
      expect(sheet).not.toBeNull();
      expect(sheet?.className).toContain("detail-sheet");
      expect(sheet?.className).toContain("z-sheet");
      expect(sheet?.dataset.surface).toBe("elevated");
    });
  });
});

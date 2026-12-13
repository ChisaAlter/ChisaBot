import { describe, expect, test } from "bun:test";
import {
  type AXNode,
  cutAtCodeUnits,
  parseAXTreeNodes,
  parseKeyChord,
  StaleSnapshotError,
} from "../src/background/cdp-driver";

describe("StaleSnapshotError", () => {
  test("sets stable name and STALE_SNAPSHOT code", () => {
    const err = new StaleSnapshotError("快照已过期");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("StaleSnapshotError");
    expect(err.code).toBe("STALE_SNAPSHOT");
    expect(err.message).toBe("快照已过期");
  });
});

describe("cutAtCodeUnits", () => {
  test("preserves strings within limit and avoids splitting UTF-16 surrogate pairs", () => {
    expect(cutAtCodeUnits("hello", 10)).toBe("hello");
    expect(cutAtCodeUnits("abcdef", 3)).toBe("abc");
    // "a😀b" has code units: 'a' (0), high surrogate (1), low surrogate (2), 'b' (3)
    const emoji = "a😀b";
    expect(emoji.length).toBe(4);
    expect(cutAtCodeUnits(emoji, 2)).toBe("a");
    expect(cutAtCodeUnits(emoji, 3)).toBe("a😀");
  });
});

describe("parseAXTreeNodes", () => {
  test("normalizes AX roles, checkable defaults, disabled state, and skips ignored/non-DOM nodes", () => {
    const nodes: AXNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["n1", "n2", "n3", "n4", "n5"] },
      {
        nodeId: "n1",
        role: { value: "AXToggleButton" },
        name: { value: "深色模式" },
        backendDOMNodeId: 101,
      },
      {
        nodeId: "n2",
        role: { value: "TextField" },
        name: { value: "邮箱" },
        value: { value: "a@b.com" },
        properties: [{ name: "disabled", value: { value: true } }],
        backendDOMNodeId: 102,
      },
      {
        nodeId: "n3",
        role: { value: "checkbox" },
        name: { value: "记住登录" },
        backendDOMNodeId: 103,
      },
      {
        nodeId: "n4",
        ignored: true,
        role: { value: "button" },
        name: { value: "隐藏按钮" },
        backendDOMNodeId: 104,
      },
      {
        nodeId: "n5",
        role: { value: "button" },
        name: { value: "无 DOM 节点" },
      },
    ];

    const parsed = parseAXTreeNodes(nodes);
    expect(parsed.truncated).toBe(false);
    expect(parsed.elements).toEqual([
      { ref: "e1", role: "button", name: "深色模式" },
      {
        ref: "e2",
        role: "textbox",
        name: "邮箱",
        value: "a@b.com",
        disabled: true,
      },
      { ref: "e3", role: "checkbox", name: "记住登录", checked: false },
    ]);
    expect(parsed.entries.get("e1")?.backendDOMNodeId).toBe(101);
    expect(parsed.entries.get("e2")?.backendDOMNodeId).toBe(102);
  });

  test("caps combobox options at 60 with summary suffix and selects marked option value", () => {
    const optionIds: string[] = [];
    const nodes: AXNode[] = [
      {
        nodeId: "combo",
        role: { value: "PopupButton" },
        name: { value: "国家" },
        backendDOMNodeId: 200,
        childIds: ["popup"],
      },
      {
        nodeId: "popup",
        role: { value: "MenuListPopup" },
        childIds: optionIds,
      },
    ];

    for (let i = 1; i <= 65; i += 1) {
      const id = `opt_${i}`;
      optionIds.push(id);
      nodes.push({
        nodeId: id,
        role: { value: "ListBoxOption" },
        name: { value: `选项 ${i}` },
        properties:
          i === 2 ? [{ name: "selected", value: { value: true } }] : undefined,
        backendDOMNodeId: 300 + i,
      });
    }

    const parsed = parseAXTreeNodes(nodes);
    expect(parsed.elements).toHaveLength(1);
    const combo = parsed.elements[0];
    expect(combo).toBeDefined();
    expect(combo?.role).toBe("combobox");
    expect(combo?.value).toBe("选项 2");
    expect(combo?.options).toHaveLength(61);
    expect(combo?.options?.[0]).toBe("选项 1");
    expect(combo?.options?.[59]).toBe("选项 60");
    expect(combo?.options?.[60]).toBe("……共 65 项");
  });

  test("truncates snapshot at 200 interactive elements", () => {
    const childIds: string[] = [];
    const nodes: AXNode[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds },
    ];
    for (let i = 1; i <= 205; i += 1) {
      const id = `btn_${i}`;
      childIds.push(id);
      nodes.push({
        nodeId: id,
        role: { value: "button" },
        name: { value: `按钮 ${i}` },
        backendDOMNodeId: 1000 + i,
      });
    }

    const parsed = parseAXTreeNodes(nodes);
    expect(parsed.truncated).toBe(true);
    expect(parsed.elements).toHaveLength(200);
    expect(parsed.entries.size).toBe(200);
  });
});

describe("parseKeyChord", () => {
  test("parses modifier bitmasks and named/letter/digit keys", () => {
    // Alt=1, Control=2, Meta=4, Shift=8
    expect(parseKeyChord("Control+Shift+A")).toEqual({
      def: {
        key: "A",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        text: undefined,
      },
      modifiers: 10,
    });

    expect(parseKeyChord("Cmd+Alt+Enter")).toEqual({
      def: {
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        text: "\r",
      },
      modifiers: 5,
    });

    expect(parseKeyChord("Shift+5")).toEqual({
      def: {
        key: "5",
        code: "Digit5",
        windowsVirtualKeyCode: 53,
        text: "5",
      },
      modifiers: 8,
    });

    expect(parseKeyChord("Esc")).toEqual({
      def: {
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      },
      modifiers: 0,
    });
  });
});

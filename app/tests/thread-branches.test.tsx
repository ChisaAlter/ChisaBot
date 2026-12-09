import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { Message } from "@ag-ui/core";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement as h } from "react";
import {
  type MessageBranchInfo,
  readMessageBranch,
  sameMessageBranch,
  withMessageBranch,
  withoutMessageBranch,
} from "../../shared/message-branch";

let registeredHere = false;

beforeAll(() => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  if (!registeredHere) return;
  await act(async () => {});
  await GlobalRegistrator.unregister();
  registeredHere = false;
});

describe("shared/message-branch & client branch projection", () => {
  test("withMessageBranch / readMessageBranch / sameMessageBranch preserve immutability", () => {
    const base = { id: "m1", role: "assistant", content: "hi" };
    const info: MessageBranchInfo = {
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["m0", "m1"],
      parentMessageId: "u1",
    };
    const stamped = withMessageBranch(base, info);
    expect(readMessageBranch(stamped)).toEqual(info);
    // Writing identical branch metadata returns the exact same reference.
    expect(withMessageBranch(stamped, info)).toBe(stamped);
    expect(sameMessageBranch(readMessageBranch(stamped), info)).toBe(true);
    expect(
      sameMessageBranch(info, {
        ...info,
        branchIndex: 0,
      }),
    ).toBe(false);
  });

  test("toVisibleChatItems propagates branch metadata onto user, assistant, and multi-step tool turns", async () => {
    const { toVisibleChatItems } = await import(
      "../src/components/channels/chat-messages"
    );
    const assistantBranch: MessageBranchInfo = {
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["a1_v1", "a1_tool"],
      parentMessageId: "u1",
    };
    const userBranch: MessageBranchInfo = {
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["u2_v1", "u2_v2"],
      parentMessageId: "a1_final",
    };
    const messages: Message[] = [
      { id: "u1", role: "user", content: "第一问" } as Message,
      withMessageBranch(
        {
          id: "a1_tool",
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tc1",
              type: "function",
              function: { name: "search", arguments: "{}" },
            },
          ],
        } as Message,
        assistantBranch,
      ),
      {
        id: "t1",
        role: "tool",
        toolCallId: "tc1",
        content: "ok",
      } as Message,
      {
        id: "a1_final",
        role: "assistant",
        content: "最终回答",
      } as Message,
      withMessageBranch(
        { id: "u2_v2", role: "user", content: "修改后的追问" } as Message,
        userBranch,
      ),
    ];

    const items = toVisibleChatItems(messages);
    const a1Final = items.find(
      (item) => item.kind === "text" && item.id === "a1_final",
    );
    const u2v2 = items.find(
      (item) => item.kind === "text" && item.id === "u2_v2",
    );
    expect(a1Final?.kind === "text" ? a1Final.branch : undefined).toEqual(
      assistantBranch,
    );
    expect(u2v2?.kind === "text" ? u2v2.branch : undefined).toEqual(userBranch);
  });

  test("messagesStructurallyEqual and mergeSnapshot track branch metadata updates", async () => {
    const { mergeSnapshot, messagesStructurallyEqual } = await import(
      "../src/lib/conversations/use-conversation-sync"
    );
    const local = [{ id: "u1", role: "user", content: "hi" }];
    const branch: MessageBranchInfo = {
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["u0", "u1"],
      parentMessageId: null,
    };
    const snapshot = [withMessageBranch({ ...local[0] }, branch)];

    expect(messagesStructurallyEqual(local, snapshot)).toBe(false);
    const merged = mergeSnapshot(local, snapshot, false);
    expect(readMessageBranch(merged[0])).toEqual(branch);
    expect(messagesStructurallyEqual(merged, snapshot)).toBe(true);
  });
});

describe("BranchSwitcher, RegenerateAction & MessageEditor UI", () => {
  test("BranchSwitcher renders < 2 / 2 >, disables next at boundary, and invokes selectBranch on prev click", async () => {
    const { BranchSwitcher } = await import(
      "../src/components/chat/message-actions"
    );
    const { MessageActionsContext } = await import(
      "../src/lib/conversations/regenerate"
    );

    const selected: string[] = [];
    const actions = {
      canAct: true,
      regenerate: async () => {},
      edit: async () => {},
      selectBranch: async (id: string) => {
        selected.push(id);
      },
    };
    const branch: MessageBranchInfo = {
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["a1_v1", "a1_v2"],
      parentMessageId: "u1",
    };

    const view = render(
      h(
        MessageActionsContext.Provider,
        { value: actions },
        h(BranchSwitcher, { branch }),
      ),
    );

    expect(view.getByTestId("msg-branch-counter").textContent).toBe("2 / 2");
    const prevBtn = view.getByTestId("msg-branch-prev") as HTMLButtonElement;
    const nextBtn = view.getByTestId("msg-branch-next") as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(true);

    fireEvent.click(prevBtn);
    await waitFor(() => {
      expect(selected).toEqual(["a1_v1"]);
    });
  });

  test("BranchSwitcher renders nothing when branchCount <= 1", async () => {
    const { BranchSwitcher } = await import(
      "../src/components/chat/message-actions"
    );
    const { MessageActionsContext } = await import(
      "../src/lib/conversations/regenerate"
    );
    const actions = {
      canAct: true,
      regenerate: async () => {},
      edit: async () => {},
      selectBranch: async () => {},
    };
    const view = render(
      h(
        MessageActionsContext.Provider,
        { value: actions },
        h(BranchSwitcher, {
          branch: {
            branchIndex: 0,
            branchCount: 1,
            siblingIds: ["a1"],
            parentMessageId: "u1",
          },
        }),
      ),
    );
    expect(view.queryByTestId("msg-branch-switcher")).toBeNull();
  });

  test("RegenerateAction forwards messageId to actions.regenerate", async () => {
    const { RegenerateAction } = await import(
      "../src/components/chat/message-actions"
    );
    const { MessageActionsContext } = await import(
      "../src/lib/conversations/regenerate"
    );
    const regenerated: (string | undefined)[] = [];
    const actions = {
      canAct: true,
      regenerate: async (messageId?: string) => {
        regenerated.push(messageId);
      },
      edit: async () => {},
    };
    const view = render(
      <MessageActionsContext.Provider value={actions}>
        <RegenerateAction messageId="earlier-assistant-msg" />
      </MessageActionsContext.Provider>,
    );
    fireEvent.click(view.getByTestId("msg-regenerate"));
    await waitFor(() => {
      expect(regenerated).toEqual(["earlier-assistant-msg"]);
    });
  });

  test("MessageEditor informs user that sending creates a new branch and preserves prior turns", async () => {
    const { MessageEditor } = await import(
      "../src/components/chat/message-actions"
    );
    const { MessageActionsContext } = await import(
      "../src/lib/conversations/regenerate"
    );
    const actions = {
      canAct: true,
      regenerate: async () => {},
      edit: async () => {},
    };
    const view = render(
      h(
        MessageActionsContext.Provider,
        { value: actions },
        h(MessageEditor, {
          initial: "原始提问",
          messageId: "u2",
          onClose: () => {},
        }),
      ),
    );
    expect(view.container.textContent).toContain("创建新分支");
    expect(view.container.textContent).toContain("保留");
  });

  test("mergeStoredMessages immediately syncs and clears metadata.branch on existing streamed messages", async () => {
    const { mergeStoredMessages } = await import(
      "../src/components/channels/channel-chat"
    );
    const localU1 = { id: "u1", role: "user", content: "提问" } as Message;
    const localA2 = { id: "a2", role: "assistant", content: "新回答" } as Message;
    const branchMeta: MessageBranchInfo = {
      branchIndex: 1,
      branchCount: 2,
      siblingIds: ["a1", "a2"],
      parentMessageId: "u1",
    };
    const storedA2 = withMessageBranch(localA2, branchMeta);

    const synced = mergeStoredMessages([localU1, localA2], [localU1, storedA2]);
    expect(synced).not.toEqual([localU1, localA2]);
    expect(readMessageBranch(synced[1])).toEqual(branchMeta);

    // Calling again with identical branch metadata keeps original reference
    const noop = mergeStoredMessages(synced, [localU1, storedA2]);
    expect(noop).toBe(synced);

    // Clearing branch metadata when sibling was withdrawn removes stale switcher
    const cleared = mergeStoredMessages(synced, [
      localU1,
      withoutMessageBranch(storedA2),
    ]);
    expect(readMessageBranch(cleared[1])).toBeUndefined();
  });
});

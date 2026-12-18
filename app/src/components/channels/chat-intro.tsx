import { dispatchComposerPrefill } from "@/lib/chat/quote-event";
import type { StarterPrompt } from "../../../../shared/starter-templates";

export function resolveIntroPrompts(starterPrompts?: readonly StarterPrompt[]) {
  return (starterPrompts ?? [])
    .filter((item) => item.text.trim().length > 0)
    .slice(0, 4)
    .map((item) => ({
      tag: item.tag?.trim() || item.text.trim(),
      text: item.text.trim(),
    }));
}

export function ChatStarters({
  agent,
  disabled,
}: {
  agent: { starterPrompts?: readonly StarterPrompt[] };
  disabled: boolean;
}) {
  const prompts = resolveIntroPrompts(agent.starterPrompts);
  if (!prompts.length) return null;
  return (
    <div className="chat-intro-tries">
      {prompts.map(({ tag, text }) => (
        <button
          className="chat-intro-try"
          disabled={disabled}
          key={`${tag}:${text}`}
          onClick={() => dispatchComposerPrefill(text)}
          title={text}
          type="button"
        >
          {tag}
        </button>
      ))}
    </div>
  );
}

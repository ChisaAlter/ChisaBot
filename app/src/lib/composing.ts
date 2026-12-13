/**
 * Keyboard event-like shape accepted by {@link isComposing}:
 * React `KeyboardEvent`, native DOM `KeyboardEvent`, Base UI `Event`, plain test objects, or `null`/`undefined`.
 */
export type ComposingKeyEvent =
  | {
      readonly isComposing?: boolean;
      readonly keyCode?: number;
      readonly nativeEvent?: {
        readonly isComposing?: boolean;
        readonly keyCode?: number;
      };
    }
  | Event
  | null
  | undefined;

/**
 * Whether a keydown belongs to a character an input method is still composing.
 *
 * Japanese, Chinese and Korean are typed through an input method, and Enter is how the character
 * being built is confirmed. That press still arrives as a keydown with `key === "Enter"`: Chromium
 * marks it `isComposing`, and WebKit sends it after `compositionend` with the key code 229 instead.
 * A field that acts on Enter without asking this acts on text the person has not finished typing.
 *
 * Accepts React `KeyboardEvent`, native DOM `KeyboardEvent`, plain event-like objects, and
 * `undefined` so every keyboard handler across the app can share one WebKit-safe IME guard.
 */
export function isComposing(event: ComposingKeyEvent): boolean {
  if (!event) return false;
  const candidate = event as {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
    readonly nativeEvent?: {
      readonly isComposing?: boolean;
      readonly keyCode?: number;
    };
  };
  return (
    candidate.nativeEvent?.isComposing === true ||
    candidate.isComposing === true ||
    candidate.keyCode === 229 ||
    candidate.nativeEvent?.keyCode === 229
  );
}

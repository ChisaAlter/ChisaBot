import { GlobalRegistrator } from "@happy-dom/global-registrator";

// Register happy-dom before any test file's top-level imports evaluate so
// react-dom detects browser DOM (`isInputEventSupported = true`) regardless of
// the order in which bun executes test files.
if (
  typeof window === "undefined" ||
  typeof globalThis.getComputedStyle !== "function"
) {
  GlobalRegistrator.register({ url: "http://localhost/" });
}

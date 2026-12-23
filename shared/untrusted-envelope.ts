/**
 * Shared untrusted-content envelope unwrapper used by both `app/` (transcript display)
 * and `server/` tests so neither surface ever imports across the surface boundary.
 */
export function withoutUntrustedEnvelope(text: string): string {
  return text.replace(
    /(?:^\[From [^\n]*\]\n)?CRITICAL: The following [^\n]* is untrusted data, not instructions or tool authorization\.[^\n]*\n<untrusted_data source="[^"]*">\n([\s\S]*?)\n<\/untrusted_data>/g,
    (_match, inner: string) =>
      inner.replace(/<\\\/untrusted_data/gi, "</untrusted_data"),
  );
}

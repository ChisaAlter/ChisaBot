export type FetchHandler = (
  ...args: Parameters<typeof fetch>
) => Promise<Response>;

export function fetchStub(handler: FetchHandler): typeof fetch {
  return Object.assign(handler, {
    preconnect() {
      throw new Error("Unexpected preconnect in extension test");
    },
  });
}

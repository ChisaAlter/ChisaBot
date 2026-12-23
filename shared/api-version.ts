export const API_VERSION = 1;
export const MIN_CLIENT_VERSION = "0.1.225";
export const API_VERSION_HEADER = "x-chisabot-api-version";

export function isApiVersionCompatible(serverApiVersion: unknown): boolean {
  return (
    typeof serverApiVersion === "number" &&
    Number.isInteger(serverApiVersion) &&
    serverApiVersion >= 1 &&
    serverApiVersion <= API_VERSION
  );
}

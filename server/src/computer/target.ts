/**
 * What a Bot's browser is allowed to navigate to.
 *
 * A computer-use browser is an SSRF engine pointed at your own network unless something stops it.
 * The Bot runs inside the deployment, so `http://localhost:5432`, the cloud metadata endpoint at
 * 169.254.169.254, and every RFC1918 address are all reachable from it and none of them are reachable
 * from the person's laptop. A model that has been talked into "check what is on 10.0.0.5" would
 * otherwise do exactly that and screenshot the result back into the transcript.
 *
 * This is an allow-list of schemes plus a deny-list of destinations, applied before the request is
 * made rather than after. It is deliberately dumb: no DNS resolution, no redirect following, no
 * cleverness that could disagree with what the browser eventually does. The gateway sits in front
 * of every action, which is where policy per Bot belongs; this is the floor that holds even without it.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { embeddedIpv4, isBlockedAddress } from "../../../shared/net/ssrf";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Addresses no deployment may ever open, including one that opted into private hosts.
 *
 * Reading instance metadata is how a container's cloud credentials leave it, and there is no
 * development task that needs it, so it is not covered by the private-host escape hatch.
 */
const NEVER_ALLOWED_HOSTNAMES = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  // The same endpoint over IPv6. A container with an IPv6 stack reaches its credentials here and
  // nowhere in the quad-form list above says so.
  "fd00:ec2::254",
  /*
   * The ECS and Fargate task-role endpoint. Not the instance metadata address above, and on Fargate
   * it is the only one there is: a task's IAM credentials are served from it, which is exactly what
   * this list exists to keep a Bot away from, including deployments using Fargate.
   */
  "169.254.170.2",
  // Alibaba Cloud's equivalent, which also sits outside the usual link-local handling because
  // 100.64.0.0/10 is carrier-grade NAT rather than private space.
  "100.100.100.200",
]);

/**
 * Is this the address of a cloud metadata service?
 *
 * Exported because the same question is asked outside browsing: an MCP server address an
 * administrator types is refused on the same grounds, and the answer has to come from one list.
 * Two copies drift, and the copy that misses an alias is the one that lets a credential endpoint
 * through.
 *
 * Canonicalises first, so the trailing-dot and IPv6 spellings are seen through here as well.
 */
export function isNeverAllowedHostname(hostname: string): boolean {
  return NEVER_ALLOWED_HOSTNAMES.has(canonicalHostname(hostname.toLowerCase()));
}

/**
 * Any name under `.localhost`.
 *
 * RFC 6761 reserves the whole `.localhost` zone for loopback, and Chromium resolves `app.localhost`
 * to 127.0.0.1 without asking DNS, so `http://admin.localhost:5432` reaches the same service as
 * `http://localhost:5432`. The exact-name list above only holds the bare `localhost`.
 */
function isLocalhostName(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

export type TargetVerdict =
  | { allowed: true; url: string }
  | { allowed: false; reason: string };

/**
 * The hostname reduced to the one form the lists below are written in.
 *
 * A URL can carry the same destination several ways and the browser resolves all of them:
 * `metadata.google.internal.` with the root dot, and any of the IPv6 spellings that carry an IPv4
 * address in their last 32 bits. Matching the string a caller happened to type means a deny list with
 * a door in it, so every form is reduced here before anything is compared.
 *
 * `new URL()` has already done the parts of this that are its business: it lower-cases the host,
 * compresses IPv6, and turns `127.1` into `127.0.0.1`. What it does not do is unwrap an embedded IPv4
 * or drop the root dot, because both are legal and it is not the one deciding anything.
 */
function canonicalHostname(hostname: string): string {
  // The root dot. `example.com.` and `example.com` are the same name to DNS and to Chromium.
  const name = hostname.replace(/\.+$/, "");

  if (!name.startsWith("[") || !name.endsWith("]")) return name;
  const inner = name.slice(1, -1);
  return embeddedIpv4(inner) ?? inner;
}

/**
 * Decide whether an address a supervisor handed back may be called at all.
 *
 * Deliberately not {@link checkNavigationTarget}. That one judges where a Bot may browse, and its
 * private-host rule is exactly wrong here: our own supervisor answers with `http://127.0.0.1:<port>`
 * for a container on this machine, so applying it would refuse the normal case.
 *
 * What survives is what holds however the address was produced. The scheme must be one we speak, and
 * the cloud metadata addresses are refused whatever anything says, because that is how a container's
 * credentials leave it and no supervisor has a reason to name one.
 *
 * This matters because the address stops being ours. With a hosted provider (A10) it arrives from a
 * third party's API and goes straight into `fetch` carrying this deployment's computer token, so it
 * is worth one check that it is an address rather than a surprise.
 */
export function checkComputerAddress(raw: string): TargetVerdict {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {
      allowed: false,
      reason: `The computer's address is not a URL: ${raw}`,
    };
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return {
      allowed: false,
      reason: `A computer must be reached over http or https, not ${url.protocol.replace(":", "")}.`,
    };
  }

  // Canonicalised for the same reason navigation is: the address reaches a fetch either way, so the
  // spellings that gate has to see through are the spellings this one has to see through.
  if (isNeverAllowedHostname(url.hostname)) {
    return {
      allowed: false,
      reason:
        "That address holds this deployment's own cloud credentials, so it is never called as a computer.",
    };
  }

  return { allowed: true, url: url.toString() };
}

/**
 * Decide whether a Bot may navigate here.
 *
 * Returns a reason rather than throwing, because the caller renders it to a person: "that address is
 * inside the deployment" is actionable, and a stack trace is not.
 */
export function checkNavigationTarget(
  raw: string,
  options: { allowPrivateHosts?: boolean } = {},
): TargetVerdict {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { allowed: false, reason: "That is not a web address." };
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return {
      allowed: false,
      reason: `Only web addresses are allowed, and that one is ${url.protocol.replace(":", "")}.`,
    };
  }

  const hostname = canonicalHostname(url.hostname.toLowerCase());

  // Checked before the opt-in, so no configuration can reach it.
  if (isNeverAllowedHostname(hostname)) {
    return {
      allowed: false,
      reason:
        "That address holds this deployment's own cloud credentials, so the assistant is never allowed to open it.",
    };
  }

  // A local deployment legitimately browses its own services. It is opt-in, never the default, so a
  // production deployment cannot reach its own network by forgetting to set something.
  if (options.allowPrivateHosts) {
    return { allowed: true, url: url.toString() };
  }

  // Literal IPs use the same list as resolved addresses, so the two paths cannot drift.
  if (
    isLocalhostName(hostname) ||
    (isIP(hostname) !== 0 && isBlockedAddress(hostname))
  ) {
    return {
      allowed: false,
      reason:
        "That address is inside this deployment's own network, so the assistant is not allowed to open it.",
    };
  }

  return { allowed: true, url: url.toString() };
}

/**
 * Where a host name's addresses come from when deciding whether a navigation may be opened.
 *
 * Injectable so a test can say "this name resolves to 127.0.0.1" without touching DNS, and so a
 * deployment that already has a resolver can hand it in.
 */
export type NavigationResolver = (hostname: string) => Promise<readonly string[]>;

const defaultNavigationResolver: NavigationResolver = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
};

/**
 * The navigation check with DNS in front of it.
 *
 * `checkNavigationTarget` only reads the literal host, so `http://files.example.com` passes and then
 * DNS answers 127.0.0.1 or 10.0.0.5 — the same SSRF the literal list exists to stop, reached one
 * step later. This resolves the name and refuses when any answer is an address the literal check
 * would have refused (loopback, private ranges, link-local and cloud metadata, via `ssrf.ts`), so a
 * name that points at the deployment's own network cannot be opened.
 *
 * A name that does not resolve stays allowed here: the browser will fail its own lookup and say so,
 * which is the honest answer, and there is no address to judge. Every resolved address is checked
 * (not just the first) because a name may resolve to several and the browser may pick any of them.
 */
export async function checkNavigationTargetResolved(
  raw: string,
  options: {
    allowPrivateHosts?: boolean;
    resolve?: NavigationResolver;
  } = {},
): Promise<TargetVerdict> {
  const verdict = checkNavigationTarget(raw, options);
  if (!verdict.allowed || options.allowPrivateHosts) return verdict;

  let hostname: string;
  try {
    hostname = canonicalHostname(new URL(verdict.url).hostname.toLowerCase());
  } catch {
    return verdict;
  }
  if (isIP(hostname) !== 0) return verdict;

  const resolve = options.resolve ?? defaultNavigationResolver;
  let addresses: readonly string[];
  try {
    addresses = await resolve(hostname);
  } catch {
    return verdict;
  }
  const refused = addresses.find(
    (address) => isNeverAllowedHostname(address) || isBlockedAddress(address),
  );
  if (refused !== undefined) {
    return {
      allowed: false,
      reason:
        "That address is inside this deployment's own network, so the assistant is not allowed to open it.",
    };
  }
  return verdict;
}

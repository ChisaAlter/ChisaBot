import { type BrokerApp, BrokerRefusalError, type FieldScheme } from "./broker";
import { type ComposioResult, vendorSentence } from "./composio";

export type VendorTool = {
  slug: string;
  description?: unknown;
  inputParameters?: unknown;
  tags?: string[];
  version?: unknown;
  toolkit?: { slug: string };
};

export type VendorToolRow = {
  slug?: unknown;
  description?: unknown;
  input_parameters?: unknown;
  tags?: string[];
  version?: unknown;
};

export type VendorToolkit = {
  slug?: unknown;
  name?: unknown;
  meta?: unknown;
  no_auth?: unknown;
  auth_schemes?: unknown;
  composio_managed_auth_schemes?: unknown;
};

export type VendorToolkitDetail = {
  auth_config_details?: unknown;
};

export type VendorAuthConfig = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
};

export type VendorAccountStatus =
  | "INITIALIZING"
  | "INITIATED"
  | "ACTIVE"
  | "FAILED"
  | "EXPIRED"
  | "INACTIVE"
  | "REVOKED";

export type CheckedAuthConfig = {
  id: string;
  name: string;
  status: unknown;
};

export type Listing = {
  noun: string;
  consequence: string;
};

export type VendorCall = {
  outcome: string;
  app: string | null;
};

/**
 * Structural projection of `@composio/core` + its raw `getClient()` surface.
 * Uses raw `client.tools.list` / `client.toolkits.list` (for cursor pagination)
 * and raw `delete` / `connectedAccounts.create` (for `revoke_on_delete` and field-based connections).
 */
export type ComposioVendor = {
  tools: {
    list(query: {
      toolkit_slug: string;
      limit: number;
      toolkit_versions: "latest";
      cursor?: string;
    }): Promise<{
      items?: unknown;
      next_cursor?: unknown;
    } | null>;
    getRawComposioToolBySlug(
      slug: string,
      options?: { version?: string },
    ): Promise<VendorTool>;
    execute(
      slug: string,
      body: {
        arguments: Record<string, unknown>;
        userId: string;
        version: string;
        connectedAccountId?: string;
      },
    ): Promise<ComposioResult>;
  };
  toolkits: {
    list(query: { limit: number; sort_by: "usage"; cursor?: string }): Promise<{
      items?: unknown;
      next_cursor?: unknown;
    } | null>;
    retrieve(slug: string): Promise<VendorToolkitDetail>;
  };
  authConfigs: {
    list(query: {
      toolkit: string;
      limit: number;
      showDisabled: true;
      cursor?: string;
    }): Promise<{
      items: VendorAuthConfig[];
      nextCursor?: unknown;
    }>;
    create(
      toolkit: string,
      options:
        | { type: "use_composio_managed_auth"; name: string }
        | {
            type: "use_custom_auth";
            authScheme: FieldScheme | "DCR_OAUTH";
            name: string;
            credentials: Record<string, never>;
          },
    ): Promise<{ id?: unknown } | null>;
    delete(id: string, params: { revoke_on_delete: true }): Promise<unknown>;
  };
  connectedAccounts: {
    list(query: {
      userIds: string[];
      toolkitSlugs: string[];
      statuses: VendorAccountStatus[];
      accountType: "ALL";
      authConfigIds?: string[];
      limit: number;
      cursor?: string;
    }): Promise<{
      items: { id?: unknown }[];
      nextCursor?: unknown;
    }>;
    link(
      userId: string,
      authConfigId: string,
      options: { callbackUrl: string },
    ): Promise<{ redirectUrl?: unknown }>;
    create(body: {
      auth_config: { id: string };
      connection: { user_id: string; state: unknown };
    }): Promise<{ id?: unknown; status?: unknown }>;
    delete(
      id: string,
      params: { revoke_on_delete: true },
    ): Promise<{ success?: unknown } | null | undefined>;
  };
};

export const VENDOR_SHAPE_REMEDY =
  "That is a change in what Composio answers rather than a setting an operator can correct, so upgrading this deployment's @composio/core is what fixes it.";

export const PAGE_CEILING = 200;

export const FIELD_SCHEME_ORDER: Record<FieldScheme, number> = {
  API_KEY: 0,
  BEARER_TOKEN: 1,
  BASIC: 2,
  BASIC_WITH_JWT: 3,
};

export const REDIRECTING_SCHEMES = ["OAUTH2", "OAUTH1"];
export const NO_AUTH_SCHEME = "NO_AUTH";
export const CONFIG_SUFFIX = "(ChisaBot)";
export const STATUSES_NAMED = 5;

export const CONNECTED: VendorAccountStatus[] = ["ACTIVE"];
export const REVOCABLE: VendorAccountStatus[] = [
  "INITIALIZING",
  "INITIATED",
  "ACTIVE",
  "FAILED",
  "EXPIRED",
  "INACTIVE",
];

export const DIRECTORY_TTL_MS = 10 * 60 * 1000;

const VENDOR_ENUM_NAME = /^[A-Za-z0-9_]{1,40}$/;

/** Describes the shape of an unexpected wire value without ever quoting user/vendor content. */
export function sent(value: unknown): string {
  if (value === undefined) return "nothing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "string") {
    if (value === "") return "an empty string";
    return value.trim() === "" ? "a string of blank space" : "a string";
  }
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}

export function named(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  return VENDOR_ENUM_NAME.test(text) ? `"${text}"` : sent(value);
}

export function textOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : text;
}

export function statusOf(config: CheckedAuthConfig): string | null {
  return textOf(config.status);
}

export function madeHere(config: CheckedAuthConfig): boolean {
  return config.name.trimEnd().endsWith(CONFIG_SUFFIX);
}

export function labelsOf(value: unknown, where: string): string[] {
  const listed = value ?? [];
  if (!Array.isArray(listed)) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(value)} where ${where} belong. This deployment reads that list to decide which flow the app gets, and an app that publishes no scheme at all is ordinary and shows as one nothing here can connect — so a list that is not a list would show as that same app, missing from the picker for a reason nobody could act on. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  return listed.map((entry: unknown, index: number) => {
    const scheme = textOf(entry);
    if (scheme === null) {
      throw new BrokerRefusalError(
        `Composio sent ${sent(entry)} where scheme ${index + 1} of ${where} belongs, and a scheme is the word this deployment matches against the flows it knows how to run. Leaving out the ones that are not words makes a shorter list, which reads exactly like a shorter list the app published. ${VENDOR_SHAPE_REMEDY}`,
      );
    }
    return scheme;
  });
}

export function unreadableForm(
  was: unknown,
  where: string,
): BrokerRefusalError {
  return new BrokerRefusalError(
    `Composio sent ${sent(was)} where ${where} belongs, and this deployment reads that answer to draw the boxes a person types their credential into. An app that asks for nothing and an answer this deployment cannot read would be the same empty form, and submitting an empty form makes a connection carrying no credential at all that Composio accepts and the first tool call discovers — so no form was drawn. ${VENDOR_SHAPE_REMEDY}`,
  );
}

/** Follows Composio cursors until exhausted, short-circuiting if `enough(rows)` is met; refuses loops/ceilings. */
export async function everyRowOf<Row>(
  listing: Listing,
  page: (
    cursor: string | undefined,
  ) => Promise<{ items: Row[]; nextCursor?: unknown }>,
  enough: (rows: Row[]) => boolean = () => false,
): Promise<Row[]> {
  const rows: Row[] = [];
  const followed = new Set<string>();
  let cursor: string | undefined;

  for (;;) {
    const answered = await page(cursor);
    rows.push(...answered.items);
    if (enough(rows)) return rows;

    const next = answered.nextCursor;
    if (next === undefined || next === null) return rows;

    const follow = textOf(next);
    if (follow === null) {
      if (typeof next === "string") return rows;
      throw new BrokerRefusalError(
        `Composio sent ${sent(next)} where the cursor to the next page of ${listing.noun} belongs, so ${listing.consequence}: there are more of them than arrived and no cursor this deployment can ask for the rest with. ${VENDOR_SHAPE_REMEDY}`,
      );
    }

    if (followed.has(follow)) {
      throw new BrokerRefusalError(
        `Composio answered the same page of ${listing.noun} twice, so ${listing.consequence}: following its cursor did not advance, so the rest of them cannot be reached. ${VENDOR_SHAPE_REMEDY}`,
      );
    }
    followed.add(follow);

    if (followed.size >= PAGE_CEILING) {
      throw new BrokerRefusalError(
        `Composio has answered ${PAGE_CEILING} pages of ${listing.noun}, ${rows.length} rows in all, and is still offering another, so ${listing.consequence}: this deployment stops there rather than read on, because what is left cannot be told from a listing that never ends. ${VENDOR_SHAPE_REMEDY}`,
      );
    }
    cursor = follow;
  }
}

/** Validates a raw `@composio/client` page envelope before handing it to `everyRowOf`. */
export async function pageOf<Row>(
  listing: Listing,
  ask: () => Promise<{ items?: unknown; next_cursor?: unknown } | null>,
): Promise<{ items: Row[]; nextCursor?: unknown }> {
  const answered = await ask();
  if (
    answered === null ||
    typeof answered !== "object" ||
    Array.isArray(answered)
  ) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(answered)} where a page of ${listing.noun} belongs, so ${listing.consequence}: what came back is not a listing at all. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  if (!Array.isArray(answered.items)) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(answered.items)} where the rows of ${listing.noun} belong, so ${listing.consequence}: what came back is not a listing at all. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  return { items: answered.items as Row[], nextCursor: answered.next_cursor };
}

function conditionOf(error: unknown): string | null {
  return textOf((error as { name?: unknown } | null | undefined)?.name);
}

/** Translates known SDK error conditions into actionable refusals when the vendor gave no sentence. */
export function vendorRefusal(
  error: unknown,
  call: VendorCall,
): BrokerRefusalError | null {
  if (vendorSentence(error) !== null) return null;

  const app = call.app ?? "the app";
  const outcome = call.outcome;
  const refusal = (message: string): BrokerRefusalError =>
    new BrokerRefusalError(message, { cause: error });

  switch (conditionOf(error)) {
    case "ComposioMultipleConnectedAccountsError":
      return refusal(
        `Composio answered that this person already holds a connected account for ${app}, so ${outcome}. That is a settled state at Composio rather than a moment that passes — asking again meets the same answer — and what clears it is disconnecting the account they already hold, on this deployment's Connected accounts page, before another is attached.`,
      );
    case "ComposioAclOnlyForSharedError":
      return refusal(
        `Composio refused account-sharing rules on an account that is not a shared one, so ${outcome}. This deployment attaches every account to one person and asks for no sharing, so the rules are on the authorization config rather than on anything sent from here: an operator changing how ${app} is shared in Composio's own dashboard is what clears it.`,
      );
    case "ComposioFailedToCreateConnectedAccountLink":
      return refusal(
        `Composio would not mint a connect link for ${app} and said nothing about why, so ${outcome}. Nobody was sent to a consent screen and no consent was spent. This deployment's key and its authorization config for the app were both read through successfully moments earlier, so neither of those is what to check; Composio's status page is.`,
      );
    case "ValidationError":
      return refusal(
        `This deployment's @composio/core refused the request or Composio's answer against its own schema, so ${outcome} — either before Composio was asked or after it had replied. Nothing an operator can set corrects that and the key is not what to check: upgrading this deployment's @composio/core is what fixes it.`,
      );
    case "ComposioRequestCancelledError":
      return refusal(
        `The request was cancelled before Composio answered, so ${outcome} as far as this deployment can tell — and how far it had got when the cancellation landed is exactly what it cannot tell. Nothing is wrong at Composio and nothing needs setting here; asking for it again is what settles which of the two it was.`,
      );
    case "ComposioConnectedAccountNotFoundError":
      return refusal(
        `Composio holds no connected account for this person and ${app}, so ${outcome}. A grant withdrawn at the provider and an account removed in Composio's own dashboard both read exactly like this, and a retry reaches neither: connecting ${app} again on this deployment's Connected accounts page is what restores it.`,
      );
    case "ComposioToolNotFoundError":
      return refusal(
        `Composio would not hand that action over at the version this deployment recorded for it, so ${outcome}. This deployment's @composio/core reports an action Composio has withdrawn and a request for one that failed — a timeout, a dropped connection, a 500, a refused key — under one condition and says nothing that tells the two apart, so neither can this deployment. Refreshing ${app}'s tools on its Plugins page records what Composio publishes now, which settles it where the action is gone; where every action of every app is failing the same way, it is the request rather than the action, and Composio's status page is where that shows.`,
      );
    case "ComposioToolVersionRequiredError":
      return refusal(
        `Composio refuses a call whose toolkit version is "latest", and that is the version travelling with this one, so ${outcome}. A dated version is recorded when an app's actions are listed, so refreshing ${app}'s tools on its Plugins page replaces "latest" with a version Composio will accept.`,
      );
    case "TypeError": {
      const about = call.app === null ? "" : ` for ${call.app}`;
      return refusal(
        `Composio's answer${about} was a shape this deployment's @composio/core could not read, so ${outcome}. The failure was raised inside the vendor's own package as it read the reply, so the request went out and Composio answered it: neither the key nor anything on this deployment's pages is what to check. ${VENDOR_SHAPE_REMEDY}`,
      );
    }
    default:
      return null;
  }
}

export async function askVendor<T>(
  call: VendorCall,
  ask: () => Promise<T>,
): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    const refusal = vendorRefusal(error, call);
    if (refusal !== null) throw refusal;
    throw error;
  }
}

export function everyRefusal(refused: unknown[]): unknown {
  if (refused.length === 1) return refused[0];
  return new AggregateError(
    refused,
    `Composio refused ${refused.length} of the requests this call made.`,
  );
}

export async function askForEach<T>(
  items: T[],
  ask: (item: T) => Promise<unknown>,
): Promise<unknown[]> {
  const refused: unknown[] = [];
  for (const item of items) {
    try {
      await ask(item);
    } catch (error) {
      refused.push(error);
    }
  }
  return refused;
}

/** Deep-copies mutable `categories` and `connection` fields so callers cannot mutate the directory cache. */
export function copyOf(apps: Promise<BrokerApp[]>): Promise<BrokerApp[]> {
  return apps.then((held) =>
    held.map((app) => ({
      ...app,
      categories: [...app.categories],
      connection: { ...app.connection },
    })),
  );
}

/** Builds the refusal error when none of our auth configs for `toolkit` is ENABLED. */
export function noEnabledConfigError(input: {
  toolkit: string;
  ours: CheckedAuthConfig[];
  unreadable: BrokerRefusalError[];
  lead: string;
  unsettledTail: string;
  attachCause: boolean;
}): BrokerRefusalError {
  const { toolkit, ours, unreadable, lead, unsettledTail, attachCause } = input;
  const unsettled = ours.filter((held) => statusOf(held) !== "DISABLED");
  const left: string[] = [];
  const disabled = ours.length - unsettled.length;

  if (disabled > 0) {
    left.push(
      `Composio calls ${disabled} of this deployment's ${ours.length} authorization configs for ${toolkit} disabled, and an administrator can enable it in Composio's dashboard, or remove the app on its Plugins page and add it again.`,
    );
  }
  if (unsettled.length > 0) {
    const words = [...new Set(unsettled.map((held) => named(held.status)))];
    const shown = words.slice(0, STATUSES_NAMED);
    const unnamed = words.length - shown.length;
    const said =
      unnamed > 0
        ? `${shown.join(", ")} and ${unnamed} other word${unnamed === 1 ? "" : "s"}`
        : shown.join(", ");
    left.push(
      `Composio describes ${unsettled.length} of this deployment's ${ours.length} authorization configs for ${toolkit} as ${said}, which ${words.length === 1 ? "is" : "are"} neither ENABLED nor DISABLED, so ${unsettledTail} ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  if (unreadable.length > 0) {
    left.push(
      `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read, so whether one of THOSE is a config of this deployment's that Composio calls enabled is outside what either reading settles: reading those rows in Composio's own dashboard is what says whether there is one here to connect against at all. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  return new BrokerRefusalError(
    `${lead} ${left.join(" ")}`,
    attachCause && unreadable.length > 0
      ? { cause: everyRefusal(unreadable) }
      : undefined,
  );
}

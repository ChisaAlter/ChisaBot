import { cutAtCodeUnits } from "../channels/text";
import { brokerSentence, flagOf } from "./broker";
import { type ListedTool, MAX_RESULT_CHARS, type McpCallResult } from "./mcp";

/**
 * Composio transport module: reaches brokered apps as the session actor (never from tool `args`).
 * The concrete SDK adapter is injected at startup via `useComposioClient`.
 */

/** Reserved arg key carrying the recorded action version; stripped before reaching Composio. */
export const VERSION_ARG = "__version";

/** Maximum page size supported by Composio's REST list endpoints. */
export const LISTING_LIMIT = 1000;

export type ComposioAction = {
  slug: string;
  description?: string;
  inputParameters?: Record<string, unknown>;
  tags?: string[];
  version?: string;
};

export type ComposioResult = {
  data: Record<string, unknown>;
  error: string | null;
  successful: boolean;
  logId?: string;
  sessionInfo?: unknown;
};

export type ComposioActions = {
  listActions(
    toolkit: string,
    page: { limit: number },
  ): Promise<ComposioAction[]>;
  execute(
    call: {
      toolkit: string;
      slug: string;
      userId: string;
      version: string;
      connectedAccountId?: string;
    },
    args: Record<string, unknown>,
  ): Promise<ComposioResult>;
};

let installed: ComposioActions | null = null;

export function useComposioClient(client: ComposioActions | null): void {
  installed = client;
}

/** Listing action schemas requires no per-person credential (uses deployment Composio key). */
export const listNeedsCredential = false;

const TOOLKIT_SLUG = /^[A-Za-z0-9_-]+$/;

/** Extracts a single valid Composio toolkit slug from `composio://<slug>`, or null. */
export function toolkitOf(url: string): string | null {
  const prefix = "composio://";
  if (!url.startsWith(prefix)) return null;
  const slug = url.slice(prefix.length).trim().replace(/\/+$/, "");
  return TOOLKIT_SLUG.test(slug) ? slug : null;
}

/** Classifies effect from Composio tags. Destructive wins over read-only; unlabelled defaults to write. */
export function effectOf(tags: readonly string[] | undefined): {
  effect: "read" | "write";
  destructive: boolean;
} {
  const labels = new Set((tags ?? []).map((label) => label.trim()));
  if (labels.has("destructiveHint"))
    return { effect: "write", destructive: true };
  if (labels.has("readOnlyHint")) return { effect: "read", destructive: false };
  return { effect: "write", destructive: false };
}

function schemaNode(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const SCHEMA_DEPTH = 64;
type FileVerdict = boolean | string;

/**
 * Checks whether a JSON Schema declares `file_uploadable` anywhere in its applicators/defs.
 * Returns a reason string when unreadable or nested past `SCHEMA_DEPTH` (fail closed).
 */
function stagesAFile(schema: unknown, depth = 0): FileVerdict {
  if (depth > SCHEMA_DEPTH)
    return `nests more than ${SCHEMA_DEPTH} objects deep`;
  const node = schemaNode(schema);
  if (!node) return false;

  const flagged = flagOf(node.file_uploadable, false);
  if (flagged === null)
    return "publishes a file_uploadable in it that is not a flag";
  if (flagged) return true;

  for (const key of [
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
    "dependencies",
  ]) {
    const children = schemaNode(node[key]);
    if (!children) continue;
    for (const child of Object.values(children)) {
      const answer = stagesAFile(child, depth + 1);
      if (answer !== false) return answer;
    }
  }

  for (const key of [
    "anyOf",
    "oneOf",
    "allOf",
    "items",
    "prefixItems",
    "contains",
    "additionalProperties",
    "unevaluatedItems",
    "unevaluatedProperties",
    "propertyNames",
    "not",
    "if",
    "then",
    "else",
  ]) {
    const branch = node[key];
    for (const child of Array.isArray(branch) ? branch : [branch]) {
      const answer = stagesAFile(child, depth + 1);
      if (answer !== false) return answer;
    }
  }

  return false;
}

/**
 * Checks whether calling an action with `{}` could fail validation (fails closed on `$ref`, `not`,
 * non-object schemas, depth overflow, or any `required` inside composition/conditional keywords).
 */
export function asksForArguments(schema: unknown, depth = 0): boolean {
  if (depth > SCHEMA_DEPTH) return true;
  if (schema === undefined || schema === null) return false;
  const node = schemaNode(schema);
  if (!node) return true;

  if (node.$ref !== undefined || node.not !== undefined) return true;

  const required = node.required;
  if (required !== undefined) {
    if (!Array.isArray(required)) return true;
    if (required.length > 0) return true;
  }

  for (const key of ["allOf", "anyOf", "oneOf", "if", "then", "else"]) {
    const branch = node[key];
    if (branch === undefined) continue;
    for (const child of Array.isArray(branch) ? branch : [branch]) {
      if (asksForArguments(child, depth + 1)) return true;
    }
  }

  return false;
}

export async function listTools(connection: {
  url: string;
}): Promise<ListedTool[]> {
  const toolkit = toolkitOf(connection.url);
  if (!toolkit) {
    throw new Error(
      `${connection.url} does not name a Composio app, so nothing was asked what it offers. A row reached through this transport is one whose provenance says composio, and its url has to be composio:// followed by an app slug; correct the url on the Plugins page.`,
    );
  }
  if (!installed) {
    throw new Error(
      `Composio is not configured for this deployment, so nothing could be asked what ${toolkit} offers. That is the expected answer until COMPOSIO_API_KEY is configured, and the actions already recorded for this app are kept rather than cleared.`,
    );
  }

  let actions: ComposioAction[];
  try {
    actions = await installed.listActions(toolkit, { limit: LISTING_LIMIT });
  } catch (error) {
    throw new Error(listingSentence(toolkit, error), { cause: error });
  }

  if (
    !Array.isArray(actions) ||
    actions.some((action) => schemaNode(action) === null)
  ) {
    throw new Error(
      `Composio did not answer with an action list for ${toolkit}: what came back was not a list of actions at all. Nothing was refreshed and the actions already recorded for this app are kept.`,
    );
  }

  // Drop file-staging actions first so unoffered actions cannot fail field validation below.
  const read = actions.map((action, position) => ({
    action,
    named:
      typeof action.slug === "string" && action.slug.trim() !== ""
        ? action.slug.trim()
        : `action ${position + 1} of the listing`,
    verdict: stagesAFile(action.inputParameters),
  }));

  const unreadableSchema = read.find((row) => typeof row.verdict === "string");
  if (unreadableSchema) {
    throw new Error(
      `Composio's action list for ${toolkit} carries an input schema for ${unreadableSchema.named} that this deployment could not read to the bottom: it ${unreadableSchema.verdict}. Whether an action stages a file is what decides whether this deployment can offer it at all — one that does is dropped, because a model can only invent the staging key it asks for — so a schema that settles neither is not one to publish an action from. Nothing was refreshed and the actions already recorded for this app are kept rather than replaced by a listing whose schemas could not be read.`,
    );
  }

  const offered = read
    .filter((row) => row.verdict !== true)
    .map((row) => row.action);

  if (
    offered.some(
      (action) => typeof action.slug !== "string" || action.slug.trim() === "",
    )
  ) {
    throw new Error(
      `Composio's action list for ${toolkit} contained an action with no slug, which is the name this deployment would have to record it under and send back to call it. Nothing was refreshed and the actions already recorded for this app are kept rather than replaced by a listing this one could not be read from.`,
    );
  }

  const oddTags = offered.find((action) => {
    const tags: unknown = action.tags;
    return (
      tags !== undefined &&
      tags !== null &&
      (!Array.isArray(tags) || tags.some((label) => typeof label !== "string"))
    );
  });
  if (oddTags) {
    throw new Error(
      `Composio's action list for ${toolkit} described ${oddTags.slug.trim()}'s tags as something other than a list of labels, and those labels are the only thing that says whether an action reads or writes and whether it destroys anything. Nothing was refreshed and the actions already recorded for this app are kept rather than replaced by a listing whose effects could not be read.`,
    );
  }

  const oddVersion = offered.find((action) => {
    const version: unknown = action.version;
    return (
      version !== undefined && version !== null && typeof version !== "string"
    );
  });
  if (oddVersion) {
    throw new Error(
      `Composio's action list for ${toolkit} described ${oddVersion.slug.trim()}'s version as something other than a version string, and the version is what this deployment has to send back to call the action at all. Nothing was refreshed and the actions already recorded for this app are kept rather than replaced by a listing whose versions could not be read.`,
    );
  }

  const oddDescription = offered.find((action) => {
    const description: unknown = action.description;
    return (
      description !== undefined &&
      description !== null &&
      typeof description !== "string"
    );
  });
  if (oddDescription) {
    throw new Error(
      `Composio's action list for ${toolkit} described ${oddDescription.slug.trim()}'s description as something other than text, and the description is what a model reads to decide whether to call the action at all. Nothing was refreshed and the actions already recorded for this app are kept rather than replaced by a listing whose descriptions could not be read.`,
    );
  }

  if (actions.length > 0 && offered.length === 0) {
    throw new Error(
      `Every one of the ${actions.length} actions Composio listed for ${toolkit} asks for a file upload, which this deployment cannot stage, so there is none it can offer. Recording that would say the app advertises nothing and delete every action, effect and version already held for it, so nothing was refreshed and those are kept.`,
    );
  }

  return offered.map((action) => {
    const { effect, destructive } = effectOf(action.tags);
    const version = action.version?.trim();
    return {
      name: action.slug.trim(),
      description: action.description ?? "",
      inputSchema: action.inputParameters ?? {},
      effect,
      destructive,
      ...(version ? { version } : {}),
    };
  });
}

export const VENDOR_PLACEHOLDER = /^error executing the tool\b/i;
export const VENDOR_RESPONSE_DUMP = /^\d{3} [[{]/;

function passableSentence(message: unknown): string | null {
  const sentence = typeof message === "string" ? message.trim() : "";
  return sentence === "" ||
    VENDOR_PLACEHOLDER.test(sentence) ||
    VENDOR_RESPONSE_DUMP.test(sentence)
    ? null
    : sentence;
}

/** Extracts Composio's human-readable error sentence from direct APIError or wrapped `cause`. */
export function vendorSentence(error: unknown): string | null {
  const thrown = schemaNode(error);
  for (const carrier of [thrown, schemaNode(thrown?.cause)]) {
    const body = schemaNode(carrier?.error);
    const sentence = passableSentence(schemaNode(body?.error)?.message);
    if (sentence !== null) return sentence;
  }
  return null;
}

function thrownSentence(error: unknown): string | null {
  return passableSentence(error instanceof Error ? error.message : null);
}

export function unexplained(toolName: string): string {
  return `${toolName} failed and Composio did not say why. Check that this app is still connected on its Plugins page, then try again.`;
}

function isSchemaMismatch(error: unknown): boolean {
  const shaped = error as
    | { name?: unknown; issues?: unknown }
    | null
    | undefined;
  const thrown = shaped?.name;
  if (typeof thrown === "string" && thrown.trim() === "ZodError") return true;

  const issues = shaped?.issues;
  return (
    Array.isArray(issues) &&
    issues.length > 0 &&
    issues.every((issue) => {
      const node = schemaNode(issue);
      return typeof node?.code === "string" && Array.isArray(node.path);
    })
  );
}

function listingSentence(toolkit: string, error: unknown): string {
  const authored = brokerSentence(error);
  if (authored !== null) return authored;

  if (isSchemaMismatch(error)) {
    return `Composio's action list for ${toolkit} did not match the shape this deployment's @composio/core accepts, so the list was not refreshed and the tools already held are untouched. That is a vendor change rather than a setting: upgrading the package is the fix.`;
  }
  return (
    vendorSentence(error) ??
    thrownSentence(error) ??
    `Composio did not answer with an action list for ${toolkit}.`
  );
}

function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_RESULT_CHARS) return { text, truncated: false };
  return {
    text: `${cutAtCodeUnits(text, MAX_RESULT_CHARS)}\n\n[truncated]`,
    truncated: true,
  };
}

const failure = (message: string): McpCallResult => ({
  ...cap(message),
  isError: true,
});

const ENVELOPE_FIELDS = ["data", "error", "successful"] as const;

function envelopeGap(answer: unknown): string | null {
  const node = schemaNode(answer);
  if (node === null) return "what came back was not one";

  const absent = ENVELOPE_FIELDS.filter((field) => node[field] === undefined);
  return absent.length === 0
    ? null
    : `what came back carried no ${absent.join(" and no ")}`;
}

const NOTHING = new Set(["", "null", "{}"]);

function resultOf(data: ComposioResult["data"] | undefined): McpCallResult {
  const text: string | undefined = JSON.stringify(data ?? null, null, 2);
  if (text === undefined) {
    throw new Error(
      "its data has no JSON form at all, so there is nothing to show",
    );
  }
  if (NOTHING.has(text)) {
    return {
      text: "The action returned nothing.",
      isError: false,
      truncated: false,
    };
  }
  return { ...cap(text), isError: false };
}

function reportedFailure(
  answer: ComposioResult,
  toolName: string,
): { sentence: string; answered: boolean } | null {
  const reported: unknown = answer.error;
  const outcome: unknown = answer.successful;

  if (reported !== null && typeof reported !== "string") {
    return outcome === false
      ? { sentence: unexplained(toolName), answered: true }
      : {
          sentence: `${toolName} was sent to Composio and Composio answered, but this deployment could not read what it said about the call: the answer's error was neither a sentence nor null, which is all Composio's own schema permits it to be, so nothing here can tell whether the action ran.`,
          answered: false,
        };
  }

  const sentence = reported === null ? "" : reported.trim();
  if (sentence !== "") {
    return {
      sentence: passableSentence(sentence) ?? unexplained(toolName),
      answered: true,
    };
  }

  if (typeof outcome !== "boolean") {
    return {
      sentence: `${toolName} was sent to Composio and Composio answered, but this deployment could not read whether the call worked: the answer's successful was neither true nor false, which is all Composio's own schema permits it to be, so nothing here can tell whether the action ran.`,
      answered: false,
    };
  }

  return outcome === false
    ? { sentence: unexplained(toolName), answered: true }
    : null;
}

export async function callTool(
  connection: { url: string; actorId?: string; accountId?: string | null },
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<McpCallResult> {
  if (signal?.aborted) {
    const err = new Error("The connector call was aborted.");
    err.name = "AbortError";
    throw err;
  }
  return (await askAction(connection, toolName, args)).result;
}

export type ActionAnswer = {
  result: McpCallResult;
  /** True only when Composio ran the action and returned a readable envelope verdict. */
  answered: boolean;
};

export async function askAction(
  connection: { url: string; actorId?: string; accountId?: string | null },
  toolName: string,
  args: Record<string, unknown>,
): Promise<ActionAnswer> {
  const unreached = (message: string): ActionAnswer => ({
    result: failure(message),
    answered: false,
  });

  const userId = connection.actorId?.trim();
  if (!userId) {
    return unreached(
      "This action runs in the account of the person asking, and this run is not attributed to anybody.",
    );
  }

  const toolkit = toolkitOf(connection.url);
  if (!toolkit) {
    return unreached(`${connection.url} does not name a Composio app.`);
  }
  if (!installed) {
    return unreached(
      "Composio is not configured for this deployment, so this action cannot be called.",
    );
  }

  const { [VERSION_ARG]: rawVersion, ...rest } = args;
  const version = typeof rawVersion === "string" ? rawVersion.trim() : "";
  if (!version) {
    return unreached(
      `${toolName} has no recorded version, so it cannot be called: Composio requires a specific one and rejects "latest", so there is nothing to fall back on. Refreshing this app's tools on its Plugins page recovers it only if Composio publishes a version for this action. Where Composio publishes none, no refresh will make it callable.`,
    );
  }

  const pinned = connection.accountId;
  const account =
    typeof pinned === "string" && pinned.trim() !== "" ? pinned.trim() : null;
  if (pinned !== undefined && pinned !== null && account === null) {
    return unreached(
      `This call names one account of this person's for ${toolName} to run in, and what it was handed is not an account id, so nothing was sent. An unpinned call runs in whichever account Composio picks, and a verdict written off that is a verdict about a different account.`,
    );
  }

  let answer: ComposioResult;
  try {
    answer = await installed.execute(
      {
        toolkit,
        slug: toolName,
        userId,
        version,
        ...(account === null ? {} : { connectedAccountId: account }),
      },
      rest,
    );
  } catch (error) {
    const authored = brokerSentence(error);
    if (authored !== null) return unreached(authored);

    if (isSchemaMismatch(error)) {
      return unreached(
        `Composio was asked about ${toolName} and this deployment's @composio/core would not accept what came back: it did not match the shape that package parses with, so nothing here can say whether the action ran. That is a vendor change rather than a setting on this connection — upgrading the package is the fix.`,
      );
    }
    return unreached(
      vendorSentence(error) ?? thrownSentence(error) ?? unexplained(toolName),
    );
  }

  const gap = envelopeGap(answer);
  if (gap !== null) {
    return unreached(
      `${toolName} was sent to Composio and its client resolved, but this deployment could not read what it resolved with: Composio's own schema requires a { data, error, successful } envelope and ${gap}, so nothing here can tell whether the action ran. That is a change in what the vendor or this deployment's @composio/core answers with rather than a setting on this connection — upgrading the package is the fix.`,
    );
  }

  const reported = reportedFailure(answer, toolName);
  if (reported !== null) {
    return { result: failure(reported.sentence), answered: reported.answered };
  }

  try {
    return { result: resultOf(answer.data), answered: true };
  } catch (error) {
    const why =
      passableSentence(
        error instanceof Error ? error.message : String(error),
      ) ?? "the reason it failed with is not one this deployment will pass on";
    return unreached(
      `${toolName} ran and Composio answered, but this deployment could not turn that answer into text: ${why}`,
    );
  }
}

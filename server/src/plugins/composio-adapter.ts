import { Composio } from "@composio/core";
import type { ComposioBroker } from "./broker";
import type { ComposioActions } from "./composio";
import { buildComposioActions } from "./composio-actions";
import { buildComposioBroker, connectionOf } from "./composio-connections";
import type { ComposioVendor } from "./composio-types";

export type { ComposioVendor };
export { connectionOf };

/**
 * Sole importer of `@composio/core` under `server/src`.
 *
 * Security invariants:
 * - Never opens a Composio tool-router session (`composio.create` / `sessions.create`).
 * - Keeps the API key inside the SDK client closure; never logs or exposes it on returned objects.
 * - Uses raw `getClient()` endpoints for cursor pagination (`tools.list`, `toolkits.list`),
 *   `revoke_on_delete: true` deletions, and field-based `connectedAccounts.create`.
 */

export function buildComposioClient(
  vendor: ComposioVendor,
  now: () => number = Date.now,
): {
  actions: ComposioActions;
  broker: ComposioBroker;
} {
  return {
    actions: buildComposioActions(vendor),
    broker: buildComposioBroker(vendor, now),
  };
}

export function createComposioClient(apiKey: string): {
  actions: ComposioActions;
  broker: ComposioBroker;
} {
  // Explicitly disable telemetry (and its SIGINT/SIGTERM hooks) and startup npm version checks.
  const composio = new Composio({
    apiKey,
    allowTracking: false,
    disableVersionCheck: true,
  });
  const client = composio.getClient();

  return buildComposioClient({
    tools: {
      list: (query) => client.tools.list(query),
      getRawComposioToolBySlug: (slug, options) =>
        composio.tools.getRawComposioToolBySlug(slug, options),
      execute: (slug, body) => composio.tools.execute(slug, body),
    },
    toolkits: {
      list: (query) => client.toolkits.list(query),
      retrieve: (slug) => client.toolkits.retrieve(slug),
    },
    authConfigs: {
      list: (query) => composio.authConfigs.list(query),
      create: (toolkit, options) =>
        composio.authConfigs.create(toolkit, options),
      delete: (id, params) => client.authConfigs.delete(id, params),
    },
    connectedAccounts: {
      list: (query) => composio.connectedAccounts.list(query),
      link: (userId, authConfigId, options) =>
        composio.connectedAccounts.link(userId, authConfigId, options),
      create: (body) =>
        client.connectedAccounts.create(
          body as Parameters<typeof client.connectedAccounts.create>[0],
        ),
      delete: (id, params) => client.connectedAccounts.delete(id, params),
    },
  });
}

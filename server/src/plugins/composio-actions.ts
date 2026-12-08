import type {
  ComposioAction,
  ComposioActions,
  ComposioResult,
} from "./composio";
import {
  askVendor,
  type ComposioVendor,
  everyRowOf,
  type Listing,
  pageOf,
  sent,
  textOf,
  VENDOR_SHAPE_REMEDY,
  type VendorToolRow,
} from "./composio-types";

/** Validates a raw wire tool row and maps it to `ComposioAction` without stripping schema keys. */
export function actionOf(
  row: VendorToolRow,
  position: number,
  toolkit: string,
): ComposioAction {
  const at = `row ${position + 1} of Composio's action list for ${toolkit}`;

  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    throw new Error(
      `Composio sent ${sent(row)} where ${at} belongs, and an action is an object carrying the name a call to it uses, so the list was not refreshed and the tools already held are untouched. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const slug = textOf(row.slug);
  if (slug === null) {
    throw new Error(
      `Composio sent ${sent(row.slug)} where the slug of ${at} belongs, and the slug is what calling the action names, so the list was not refreshed and the tools already held are untouched. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const description = row.description ?? undefined;
  if (description !== undefined && typeof description !== "string") {
    throw new Error(
      `Composio sent ${sent(description)} where the description of ${at} belongs, and that value is written into this app's tools and read back as text, so the list was not refreshed and the tools already held are untouched. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const inputParameters = row.input_parameters ?? undefined;
  if (
    inputParameters !== undefined &&
    (typeof inputParameters !== "object" || Array.isArray(inputParameters))
  ) {
    throw new Error(
      `Composio sent ${sent(inputParameters)} where the input schema of ${at} belongs, and this deployment stores that value as the action's schema and shows it to a model as Composio's own. An action offered with a schema that is not one is a call nothing can get right, so the list was not refreshed and the tools already held are untouched. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const version = row.version ?? undefined;
  if (version !== undefined && typeof version !== "string") {
    throw new Error(
      `Composio sent ${sent(version)} where the version of ${at} belongs, and the version is what a later call to this action asks Composio for, so the list was not refreshed and the tools already held are untouched. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  return {
    slug,
    description,
    inputParameters: inputParameters as Record<string, unknown> | undefined,
    tags: row.tags,
    version,
  };
}

/** Builds the `ComposioActions` seam (paginated tool listing + toolkit-verified execution). */
export function buildComposioActions(vendor: ComposioVendor): ComposioActions {
  return {
    async listActions(toolkit, page): Promise<ComposioAction[]> {
      if (!Number.isInteger(page.limit) || page.limit < 1) {
        throw new Error(
          `A page of ${page.limit} rows is not a page Composio can be asked for, so ${toolkit}'s action list was not refreshed and the tools already held are untouched. The page a listing asks for is required on this seam so that no layer supplies one quietly, and a request for no rows is a fault to report rather than one to correct on a caller's behalf.`,
        );
      }

      const listing: Listing = {
        noun: `${toolkit}'s actions`,
        consequence: `${toolkit}'s action list was not refreshed and the tools already held are untouched`,
      };
      const tools = await everyRowOf<VendorToolRow>(listing, (cursor) =>
        pageOf(listing, () =>
          askVendor(
            {
              outcome: `${toolkit}'s action list was not refreshed and the tools already held are untouched`,
              app: toolkit,
            },
            () =>
              vendor.tools.list({
                toolkit_slug: toolkit,
                limit: page.limit,
                toolkit_versions: "latest",
                ...(cursor === undefined ? {} : { cursor }),
              }),
          ),
        ),
      );

      return tools.map((row, position) => actionOf(row, position, toolkit));
    },

    async execute(call, args): Promise<ComposioResult> {
      // Security boundary: resolve the slug first and verify it belongs to `call.toolkit`
      // before execution, because Composio's execute wire endpoint accepts slug alone.
      const resolved = await askVendor(
        {
          outcome: `${call.slug} was not resolved and nothing was run`,
          app: call.toolkit,
        },
        () =>
          vendor.tools.getRawComposioToolBySlug(call.slug, {
            version: call.version,
          }),
      );

      const answeredApp = resolved.toolkit ?? undefined;
      let ran: string | undefined;
      if (answeredApp !== undefined) {
        const answeredSlug = textOf(answeredApp.slug);
        if (answeredSlug === null) {
          throw new Error(
            `Composio sent ${sent(answeredApp.slug)} where the slug of the app ${call.slug} belongs to should be, so nothing was run: a name this deployment cannot read is not one it can compare with ${call.toolkit}. ${VENDOR_SHAPE_REMEDY}`,
          );
        }
        ran = answeredSlug;
      }

      if (ran !== call.toolkit) {
        throw new Error(
          `${call.slug} was not sent to Composio: this connection is for ${call.toolkit}, and Composio resolves that action to ${
            ran ?? "no app at all"
          }. Refreshing this app's tools on its Plugins page recovers it where the action was recorded against a url that has since changed.`,
        );
      }

      return askVendor(
        { outcome: `${call.slug} was not run`, app: call.toolkit },
        () =>
          vendor.tools.execute(call.slug, {
            arguments: args,
            userId: call.userId,
            version: call.version,
            ...(call.connectedAccountId === undefined
              ? {}
              : { connectedAccountId: call.connectedAccountId }),
          }),
      );
    },
  };
}

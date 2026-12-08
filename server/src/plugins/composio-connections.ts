import {
  type AuthConfigOutcome,
  type BrokerApp,
  type BrokerConnection,
  type BrokerField,
  BrokerRefusalError,
  type ComposioBroker,
  flagOf,
  isFieldScheme,
} from "./broker";
import { LISTING_LIMIT, vendorSentence } from "./composio";
import {
  askForEach,
  askVendor,
  type CheckedAuthConfig,
  CONFIG_SUFFIX,
  CONNECTED,
  type ComposioVendor,
  copyOf,
  DIRECTORY_TTL_MS,
  everyRefusal,
  everyRowOf,
  FIELD_SCHEME_ORDER,
  type Listing,
  labelsOf,
  madeHere,
  NO_AUTH_SCHEME,
  noEnabledConfigError,
  pageOf,
  REDIRECTING_SCHEMES,
  REVOCABLE,
  sent,
  statusOf,
  textOf,
  unreadableForm,
  VENDOR_SHAPE_REMEDY,
  type VendorAccountStatus,
  type VendorAuthConfig,
  type VendorToolkit,
} from "./composio-types";

/** Resolves the connection flow for a Composio toolkit row (`no-auth` -> `consent` -> `self-registering` -> `fields` -> `unsupported`). */
export function connectionOf(row: VendorToolkit): BrokerConnection {
  const at = textOf(row.slug) ?? "this app";
  const offered = labelsOf(
    row.auth_schemes,
    `the authentication schemes ${at} offers`,
  );
  const managed = labelsOf(
    row.composio_managed_auth_schemes,
    `the authentication schemes Composio holds ${at}'s own credentials for`,
  );

  const flagged = flagOf(row.no_auth, false);
  if (flagged === null) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(row.no_auth)} where its flag saying whether ${at} needs authenticating at all belongs, and that one field decides the whole of the flow: an app flagged this way is one Composio REFUSES an authorization config for, whatever else it publishes beside the flag. A value this deployment cannot read is not the app's silence on the question, so it is not read as one. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  if (flagged || offered.includes(NO_AUTH_SCHEME)) return { kind: "no-auth" };
  if (managed.some((scheme) => REDIRECTING_SCHEMES.includes(scheme))) {
    return { kind: "consent" };
  }
  if (offered.includes("DCR_OAUTH")) return { kind: "self-registering" };

  const field = offered
    .filter((scheme) => isFieldScheme(scheme))
    .sort(
      (left, right) => FIELD_SCHEME_ORDER[left] - FIELD_SCHEME_ORDER[right],
    )[0];
  if (field) return { kind: "fields", authScheme: field };

  const published = [...new Set([...offered, ...managed])];
  return {
    kind: "unsupported",
    reason: published.length
      ? `${published.join(", ")} needs an OAuth application registered by whoever runs this deployment, and this deployment holds no place to put its own OAuth client for a brokered app.`
      : "Composio published no authentication scheme for this app, so there is no flow this deployment could run, and its own OAuth client is not something this deployment can register.",
  };
}

function appOf(row: VendorToolkit, position: number): BrokerApp {
  const at = `row ${position + 1} of Composio's app catalogue`;

  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(row)} where ${at} belongs, and a catalogue row is an object carrying an app's slug and name. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const slug = textOf(row.slug);
  if (slug === null) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(row.slug)} where the slug of ${at} belongs. The slug is the only name this deployment has for an app — it is what enabling one records and what every later call names — so the directory was not shown, rather than shown with an app nothing could be done with. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const name = textOf(row.name);
  if (name === null) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(row.name)} where the name of ${at} belongs, and ${slug} is a slug rather than a title, so there is nothing to show an administrator choosing between apps. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const rawMeta = row.meta;
  if (
    typeof rawMeta !== "object" ||
    rawMeta === null ||
    Array.isArray(rawMeta)
  ) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(row.meta)} where ${slug}'s description, logo, categories and action count belong. Every one of those is a thing an app is allowed to publish none of, so a row whose metadata is not readable at all would show as a real app that publishes nothing rather than as the answer this deployment could not read. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  const meta = rawMeta as {
    description?: unknown;
    logo?: unknown;
    categories?: unknown;
    tools_count?: unknown;
  };

  const description = meta.description ?? "";
  if (typeof description !== "string") {
    throw new BrokerRefusalError(
      `Composio sent ${sent(meta.description)} where ${slug}'s description belongs. An app that publishes none is ordinary and reads as a gap on the page; an app whose description is not text is an answer this deployment cannot show. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const logo = meta.logo ?? null;
  if (typeof logo !== "string" && logo !== null) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(meta.logo)} where ${slug}'s logo belongs, and this deployment puts that value in an image address. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  const listed = meta.categories ?? [];
  if (!Array.isArray(listed)) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(meta.categories)} where ${slug}'s categories belong, and the catalogue shows an app's categories as the words a person chooses by. An app in no category is ordinary; a list of them that is not a list is an answer this deployment cannot show. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  const categories = listed.map((entry: unknown, index: number) => {
    const catAt = `${slug}'s category ${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new BrokerRefusalError(
        `Composio sent ${sent(entry)} where ${catAt} belongs, and a category is an object carrying the word a person picks an app by. ${VENDOR_SHAPE_REMEDY}`,
      );
    }
    const label = textOf((entry as { name?: unknown }).name);
    if (label === null) {
      throw new BrokerRefusalError(
        `Composio sent ${sent((entry as { name?: unknown }).name)} where the name of ${catAt} belongs. The catalogue shows an app's categories as the words a person chooses by, so a category with no name is a blank one of those. ${VENDOR_SHAPE_REMEDY}`,
      );
    }
    return label;
  });

  const actionCount = meta.tools_count ?? 0;
  if (typeof actionCount !== "number" || !Number.isFinite(actionCount)) {
    throw new BrokerRefusalError(
      `Composio sent ${sent(meta.tools_count)} where ${slug}'s action count belongs. The count is shown BEFORE anybody enables an app, because it is the difference between a small addition and a rewrite of what a model sees, so a figure derived from a value that is not a number is the one number here nobody would think to question. ${VENDOR_SHAPE_REMEDY}`,
    );
  }

  return {
    slug,
    name,
    description,
    logo,
    categories,
    actionCount,
    connection: connectionOf(row),
  };
}

/** Partitions and deduplicates auth configs by id (best readable copy wins in first-sighting slot). */
function readableConfigs(
  rows: VendorAuthConfig[],
  toolkit: string,
): { configs: CheckedAuthConfig[]; unreadable: BrokerRefusalError[] } {
  const settled: (CheckedAuthConfig | BrokerRefusalError)[] = [];
  const slotOf = new Map<string, number>();

  rows.forEach((row, position) => {
    const at = `row ${position + 1} of Composio's authorization configs for ${toolkit}`;

    const id = textOf(row.id);
    if (id === null) {
      settled.push(
        new BrokerRefusalError(
          `Composio sent ${sent(row.id)} where the id of ${at} belongs, and the id is the whole of what a deletion names. Nothing was sent for that row, because a delete without one asks Composio to remove whatever it cares to while this deployment records that the app was withdrawn. ${VENDOR_SHAPE_REMEDY}`,
        ),
      );
      return;
    }

    const slot = slotOf.get(id);
    if (slot !== undefined && !(settled[slot] instanceof BrokerRefusalError)) {
      return;
    }

    const name = textOf(row.name);
    if (name === null) {
      if (slot === undefined) {
        slotOf.set(id, settled.length);
        settled.push(
          new BrokerRefusalError(
            `Composio sent ${sent(row.name)} where the name of ${at} belongs, and the name is the only thing that says whether this deployment made a config or an operator built it by hand in Composio's dashboard. Neither guess is safe: one splits this app's connections across two configs, and the other deletes a config nobody here chose along with every account connected against it. ${VENDOR_SHAPE_REMEDY}`,
          ),
        );
      }
      return;
    }

    const config: CheckedAuthConfig = { id, name, status: row.status };
    if (slot === undefined) {
      slotOf.set(id, settled.length);
      settled.push(config);
      return;
    }
    settled[slot] = config;
  });

  const configs: CheckedAuthConfig[] = [];
  const unreadable: BrokerRefusalError[] = [];
  for (const verdict of settled) {
    if (verdict instanceof BrokerRefusalError) unreadable.push(verdict);
    else configs.push(verdict);
  }
  return { configs, unreadable };
}

function withdrawableAccounts(
  rows: { id?: unknown }[],
  toolkit: string,
): { ids: string[]; nameless: BrokerRefusalError[] } {
  const ids: string[] = [];
  const alreadyNamed = new Set<string>();
  const nameless: BrokerRefusalError[] = [];

  rows.forEach((row, position) => {
    const id = textOf(row.id);
    if (id === null) {
      nameless.push(
        new BrokerRefusalError(
          `Composio sent ${sent(row.id)} where the id of row ${position + 1} of its ${toolkit} accounts for this person belongs, and the id is the whole of what a withdrawal names. Nothing was sent for that account, because a delete without one is a request this deployment cannot describe, after which the audit trail would record that this person's access had ended while their grant stood. ${VENDOR_SHAPE_REMEDY}`,
        ),
      );
      return;
    }
    if (alreadyNamed.has(id)) return;
    alreadyNamed.add(id);
    ids.push(id);
  });

  return { ids, nameless };
}

function withdrawalDeclined(
  answer: unknown,
  toolkit: string,
): BrokerRefusalError | null {
  if (answer === null || answer === undefined) return null;
  if (typeof answer !== "object" || Array.isArray(answer)) {
    return new BrokerRefusalError(
      `Composio sent ${sent(answer)} where its reply to the withdrawal of one of this person's ${toolkit} accounts belongs, so there is no field in it saying whether the account was deleted at all. This deployment cannot tell a withdrawal that happened from one that did not, so the account is reported as still standing rather than counted as ended. ${VENDOR_SHAPE_REMEDY}`,
    );
  }
  const verdict = (answer as { success?: unknown }).success;
  if (verdict === true) return null;
  if (verdict === false) {
    return new BrokerRefusalError(
      `Composio answered the withdrawal of one of this person's ${toolkit} accounts with success: false, so it did not delete the account and started no revocation of the grant behind it. Nothing was asked of the provider for that account, whatever this deployment would otherwise have recorded. Disconnecting again asks Composio for it a second time.`,
    );
  }
  return new BrokerRefusalError(
    `Composio sent ${sent(verdict)} where its verdict on the withdrawal of one of this person's ${toolkit} accounts belongs, and that field is the only thing in the reply that says whether the account was deleted at all. This deployment cannot tell a withdrawal that happened from one that did not, so the account is reported as still standing rather than counted as ended. ${VENDOR_SHAPE_REMEDY}`,
  );
}

/** Builds the `ComposioBroker` seam: directory cache, auth config lifecycle, OAuth links, field connections, and revocations. */
export function buildComposioBroker(
  vendor: ComposioVendor,
  now: () => number = Date.now,
): ComposioBroker {
  const accountsFor = async (
    userId: string,
    toolkit: string,
    statuses: VendorAccountStatus[],
    asked: {
      configs?: string[];
      enough?: (rows: { id?: unknown }[]) => boolean;
    } = {},
  ): Promise<{ id?: unknown }[]> => {
    return await everyRowOf(
      {
        noun: `this person's ${toolkit} accounts`,
        consequence:
          "neither whether they are connected nor what there is to withdraw could be read",
      },
      (cursor) =>
        askVendor(
          {
            outcome: `this person's ${toolkit} accounts were not read`,
            app: toolkit,
          },
          () =>
            vendor.connectedAccounts.list({
              userIds: [userId],
              toolkitSlugs: [toolkit],
              statuses: [...statuses],
              accountType: "ALL",
              ...(asked.configs === undefined
                ? {}
                : { authConfigIds: asked.configs }),
              limit: LISTING_LIMIT,
              ...(cursor === undefined ? {} : { cursor }),
            }),
        ),
      asked.enough,
    );
  };

  const configsFor = async (
    toolkit: string,
  ): Promise<{
    held: CheckedAuthConfig[];
    ours: CheckedAuthConfig[];
    unreadable: BrokerRefusalError[];
  }> => {
    const rows = await everyRowOf(
      {
        noun: `this deployment's authorization configs for ${toolkit}`,
        consequence:
          "whether one exists is not something this deployment can tell",
      },
      (cursor) =>
        askVendor(
          {
            outcome: `this deployment's authorization configs for ${toolkit} were not read`,
            app: toolkit,
          },
          () =>
            vendor.authConfigs.list({
              toolkit,
              limit: LISTING_LIMIT,
              showDisabled: true,
              ...(cursor === undefined ? {} : { cursor }),
            }),
        ),
    );
    const { configs, unreadable } = readableConfigs(rows, toolkit);
    const held = configs.sort((one, other) =>
      one.id < other.id ? -1 : one.id > other.id ? 1 : 0,
    );
    return { held, ours: held.filter(madeHere), unreadable };
  };

  let heldDirectory: { at: number; apps: Promise<BrokerApp[]> } | null = null;

  const fetchDirectory = async (): Promise<BrokerApp[]> => {
    const listing: Listing = {
      noun: "Composio's app catalogue",
      consequence: "the directory was not shown",
    };
    const toolkits = await everyRowOf<VendorToolkit>(listing, (cursor) =>
      pageOf(listing, () =>
        askVendor(
          { outcome: "the app catalogue was not read", app: null },
          () =>
            vendor.toolkits.list({
              limit: LISTING_LIMIT,
              sort_by: "usage",
              ...(cursor === undefined ? {} : { cursor }),
            }),
        ),
      ),
    );
    return toolkits.map(appOf);
  };

  return {
    async listApps(): Promise<BrokerApp[]> {
      const held = heldDirectory;
      if (held && now() - held.at < DIRECTORY_TTL_MS) return copyOf(held.apps);

      const entry = { at: now(), apps: fetchDirectory() };
      heldDirectory = entry;
      entry.apps.catch(() => {
        if (heldDirectory === entry) heldDirectory = null;
      });
      return copyOf(entry.apps);
    },

    async ensureAuthConfig({
      toolkit,
      name,
      connection,
    }): Promise<AuthConfigOutcome> {
      if (connection.kind === "no-auth") return "not-needed";
      if (connection.kind === "unsupported") {
        throw new BrokerRefusalError(
          `${toolkit} was not enabled: ${connection.reason}`,
        );
      }

      const { ours, unreadable } = await configsFor(toolkit);
      if (ours.length > 0) return "standing";

      if (unreadable.length > 0) {
        throw new BrokerRefusalError(
          `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read, so whether one of them is already its own is not something it can tell — and the app was not enabled, rather than a second config being created beside one that may already be there. ${VENDOR_SHAPE_REMEDY}`,
          { cause: everyRefusal(unreadable) },
        );
      }

      const configName = `${name} ${CONFIG_SUFFIX}`;
      const options =
        connection.kind === "consent"
          ? ({ type: "use_composio_managed_auth", name: configName } as const)
          : ({
              type: "use_custom_auth",
              authScheme:
                connection.kind === "self-registering"
                  ? ("DCR_OAUTH" as const)
                  : connection.authScheme,
              name: configName,
              credentials: {},
            } as const);

      const created = await askVendor(
        {
          outcome: `the app is not enabled, and whether an authorization config for ${toolkit} now stands at Composio is not something this deployment can tell`,
          app: toolkit,
        },
        () => vendor.authConfigs.create(toolkit, options),
      );

      if (textOf(created?.id) === null) {
        throw new BrokerRefusalError(
          `Composio answered the creation of an authorization config for ${toolkit} with ${sent(created?.id)} where the new config's id belongs, so this deployment cannot show that the config it just asked for exists and the app is not enabled. The request went out and Composio replied to it, so one may well be standing there: enabling ${toolkit} again finds it rather than making a second, because a config whose name ends with ${CONFIG_SUFFIX} is one this deployment claims. ${VENDOR_SHAPE_REMEDY}`,
        );
      }
      return "created";
    },

    async deleteAuthConfig(toolkit): Promise<void> {
      const { held, ours, unreadable } = await configsFor(toolkit);
      if (ours.length === 0 && held.length > 0) {
        const alsoUnreadable =
          unreadable.length > 0
            ? ` Composio also described ${unreadable.length} more of its ${toolkit} authorization configs with no id or no name, so one of those may be this deployment's own under an answer it could not read: until those are read in Composio's own dashboard too, neither reading settles what is standing and the removal does not go through on the strength of the one above alone.`
            : "";
        throw new BrokerRefusalError(
          `Removing ${toolkit} found none of this deployment's own authorization configs at Composio, and Composio holds ${held.length} for ${toolkit} whose name does not carry ${CONFIG_SUFFIX} — so nothing was deleted and the app has not been withdrawn, rather than a config this deployment cannot show is its own being deleted along with every account connected against it. Nothing here can tell one of ours, renamed in Composio's dashboard, from an operator's own work. If it is this deployment's, the grants made against it are still live, and renaming it to end with ${CONFIG_SUFFIX} lets removing the app again withdraw them. If it is an operator's, only taking it out of that dashboard leaves this app with nothing standing, after which the removal goes through.${alsoUnreadable}`,
          unreadable.length > 0
            ? { cause: everyRefusal(unreadable) }
            : undefined,
        );
      }

      if (ours.length === 0 && unreadable.length > 0) {
        throw new BrokerRefusalError(
          `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read and none of the rest is one it made, so whether any of them is this deployment's own is not something it can tell and nothing was deleted. The app has not been withdrawn, rather than a config this deployment cannot show is its own being deleted along with every account connected against it: reading those rows in Composio's own dashboard is what says whether anything this deployment made is still standing. ${VENDOR_SHAPE_REMEDY}`,
          { cause: everyRefusal(unreadable) },
        );
      }

      const refused = await askForEach(ours, (config) =>
        askVendor(
          {
            outcome: `one of this deployment's authorization configs for ${toolkit} was not removed`,
            app: toolkit,
          },
          () =>
            vendor.authConfigs.delete(config.id, { revoke_on_delete: true }),
        ),
      );
      if (refused.length > 0 || unreadable.length > 0) {
        const removed = ours.length - refused.length;
        const left: string[] = [];
        if (refused.length > 0) {
          left.push("Removing it again asks only for what is left.");
        }
        if (unreadable.length > 0) {
          left.push(
            `Composio described ${unreadable.length} more of its ${toolkit} authorization configs with no id or no name, so nothing here can tell whether one of those is this deployment's own under an answer it could not read: reading them in Composio's own dashboard is what says whether anything this deployment made is still standing.`,
          );
        }
        throw new BrokerRefusalError(
          `Composio removed ${removed} of this deployment's ${ours.length} authorization configs for ${toolkit} and the app has not been fully withdrawn. ${left.join(" ")}`,
          { cause: everyRefusal([...refused, ...unreadable]) },
        );
      }
    },

    async authorize({
      userId,
      toolkit,
      returnUrl,
    }): Promise<{ redirectUrl: string }> {
      const { ours, unreadable } = await configsFor(toolkit);
      if (ours.length === 0) {
        if (unreadable.length > 0) {
          throw new BrokerRefusalError(
            `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read and none of the rest is one it made, so there is nothing it can show is its own to connect an account against and nobody was sent anywhere. ${VENDOR_SHAPE_REMEDY}`,
            { cause: everyRefusal(unreadable) },
          );
        }
        throw new BrokerRefusalError(
          `This deployment has no authorization config at Composio for ${toolkit}, so there is nothing to connect an account against. An administrator removing the app on its Plugins page and adding it again creates one.`,
        );
      }

      const config = ours.find((held) => statusOf(held) === "ENABLED");
      if (!config) {
        throw noEnabledConfigError({
          toolkit,
          ours,
          unreadable,
          lead: `No authorization config this deployment holds at Composio for ${toolkit} could be shown to be enabled, so no link was made: consent spent against a config that turns out to be disabled attaches nothing and cannot be spent again without sending this person round the loop a second time.`,
          unsettledTail:
            "whether a connection begun against one could complete is not something this deployment can tell.",
          attachCause: true,
        });
      }

      const request = await askVendor(
        {
          outcome: `this person's connection to ${toolkit} was not begun`,
          app: toolkit,
        },
        () =>
          vendor.connectedAccounts.link(userId, config.id, {
            callbackUrl: returnUrl,
          }),
      );

      const redirectUrl = request.redirectUrl;
      if (
        redirectUrl !== undefined &&
        redirectUrl !== null &&
        typeof redirectUrl !== "string"
      ) {
        throw new BrokerRefusalError(
          `Composio sent ${sent(redirectUrl)} where the page to send this person to for ${toolkit} belongs, so nobody was sent anywhere. ${VENDOR_SHAPE_REMEDY}`,
        );
      }
      const page = textOf(redirectUrl);
      if (page === null) {
        throw new BrokerRefusalError(
          `Composio began a connection to ${toolkit} but answered with no page to visit, so there is nothing to send this person to. An app that is connected by entering a credential rather than by visiting a page cannot be connected from here.`,
        );
      }
      return { redirectUrl: page };
    },

    async isConnected({ userId, toolkit }): Promise<boolean> {
      return (
        (
          await accountsFor(userId, toolkit, CONNECTED, {
            enough: (rows) => rows.length > 0,
          })
        ).length > 0
      );
    },

    async revoke({ userId, toolkit }): Promise<boolean> {
      const { held, ours, unreadable } = await configsFor(toolkit);
      if (ours.length === 0 && held.length > 0) {
        const alsoUnreadable =
          unreadable.length > 0
            ? ` Composio also described ${unreadable.length} of its ${toolkit} authorization configs in a way this deployment cannot read, so any grant of theirs on one of those is outside the question either reading settles, and renaming the config above is not on its own enough to end everything they hold: reading those rows in Composio's own dashboard is what says whether anything is left.`
            : "";
        throw new BrokerRefusalError(
          `Disconnecting ${toolkit} found none of this deployment's own authorization configs at Composio, and Composio holds ${held.length} for ${toolkit} whose name does not carry ${CONFIG_SUFFIX} — so nothing was withdrawn and this person's access has not ended, rather than their connection being forgotten here while their grant stands. Nothing here can tell one of ours, renamed in Composio's dashboard, from an operator's own work. If it is this deployment's, this person's grants on it are live, and renaming it to end with ${CONFIG_SUFFIX} lets disconnecting again withdraw them. If it is an operator's, this deployment granted nothing through it and only that dashboard can end what it holds.${alsoUnreadable}`,
          unreadable.length > 0
            ? { cause: everyRefusal(unreadable) }
            : undefined,
        );
      }
      if (ours.length === 0 && unreadable.length > 0) {
        throw new BrokerRefusalError(
          `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read and none of the rest is one it made, so whether this person holds a grant on one of this deployment's own could not be told and nothing was withdrawn. Their access has not been shown to end. ${VENDOR_SHAPE_REMEDY}`,
          { cause: everyRefusal(unreadable) },
        );
      }
      if (ours.length === 0) return false;

      const accounts = await accountsFor(userId, toolkit, REVOCABLE, {
        configs: ours.map((config) => config.id),
      });
      const { ids, nameless } = withdrawableAccounts(accounts, toolkit);

      if (ids.length === 0 && nameless.length === 0 && unreadable.length > 0) {
        throw new BrokerRefusalError(
          `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read, and this person holds no account on any of the ones it could read, so nothing was withdrawn and their access has not been shown to end. Whether they hold a grant on one of THOSE is outside what either reading settles and disconnecting again meets the same answer: reading those rows in Composio's own dashboard is what says whether anything is left. ${VENDOR_SHAPE_REMEDY}`,
          { cause: everyRefusal(unreadable) },
        );
      }

      const refused = await askForEach(ids, async (id) => {
        const answer = await askVendor(
          {
            outcome: `one of this person's ${toolkit} accounts was not withdrawn`,
            app: toolkit,
          },
          () => vendor.connectedAccounts.delete(id, { revoke_on_delete: true }),
        );
        const declined = withdrawalDeclined(answer, toolkit);
        if (declined !== null) throw declined;
      });

      if (refused.length > 0 || nameless.length > 0 || unreadable.length > 0) {
        const accountsHeld = ids.length + nameless.length;
        const left: string[] = [];
        if (refused.length > 0) {
          left.push(
            "Disconnecting again asks only for the accounts that are left.",
          );
        }
        if (nameless.length > 0) {
          left.push(
            `Composio described ${nameless.length} of them with no id at all, so this deployment has no way to name those in a withdrawal and disconnecting again meets them unchanged: removing them in Composio's own dashboard is what ends them.`,
          );
        }
        if (unreadable.length > 0) {
          left.push(
            `Composio also described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read, so any grant of theirs on one of those was never in the question and disconnecting again meets the same answer: reading those configs in Composio's own dashboard is what says whether anything is left.`,
          );
        }
        throw new BrokerRefusalError(
          `Composio withdrew ${ids.length - refused.length} of this person's ${accountsHeld} accounts for ${toolkit} and their access to it has not been shown to end. ${left.join(" ")}`,
          { cause: everyRefusal([...refused, ...nameless, ...unreadable]) },
        );
      }

      return ids.length > 0;
    },

    async connectionFields({ toolkit, authScheme }): Promise<BrokerField[]> {
      const detail = await askVendor(
        {
          outcome: `what ${toolkit} asks for could not be read, so there is nothing to show`,
          app: toolkit,
        },
        () => vendor.toolkits.retrieve(toolkit),
      );

      if (
        typeof detail !== "object" ||
        detail === null ||
        Array.isArray(detail)
      ) {
        throw unreadableForm(
          detail,
          `Composio's own description of ${toolkit}`,
        );
      }

      const listed = detail.auth_config_details ?? [];
      if (!Array.isArray(listed)) {
        throw unreadableForm(
          detail.auth_config_details,
          `the connection modes ${toolkit} publishes`,
        );
      }

      const unreadableModes: unknown[] = [];
      let mode: { mode?: unknown; fields?: unknown } | undefined;
      for (const [index, candidate] of listed.entries()) {
        if (candidate === undefined || candidate === null) continue;
        if (typeof candidate !== "object" || Array.isArray(candidate)) {
          unreadableModes.push({ index, candidate });
          continue;
        }
        const entry = candidate as { mode?: unknown; fields?: unknown };
        if (textOf(entry.mode) === null) {
          unreadableModes.push({ index, candidate });
          continue;
        }
        if (textOf(entry.mode) === authScheme) {
          mode = entry;
          break;
        }
      }

      if (mode === undefined && unreadableModes.length > 0) {
        throw unreadableForm(
          unreadableModes[0],
          `${unreadableModes.length} of the ways of connecting ${toolkit}, one of which may be the ${authScheme} one`,
        );
      }
      if (mode === undefined || mode === null) {
        throw new BrokerRefusalError(
          `Composio no longer publishes a ${authScheme} connection for ${toolkit}, and ${toolkit}'s authorization config here was created as ${authScheme}, so there is nothing to ask this person for — and an empty form is a box they cannot fill in and a connection carrying no credential at all. An administrator removing the app on its Plugins page and adding it again is what records the scheme Composio publishes for it now.`,
        );
      }

      const asked = mode.fields ?? {};
      if (typeof asked !== "object" || asked === null || Array.isArray(asked)) {
        throw unreadableForm(
          mode.fields,
          `the fields ${toolkit}'s ${authScheme} connection publishes`,
        );
      }
      const initiation =
        (asked as { connected_account_initiation?: unknown })
          .connected_account_initiation ?? {};
      if (
        typeof initiation !== "object" ||
        initiation === null ||
        Array.isArray(initiation)
      ) {
        throw unreadableForm(
          (asked as { connected_account_initiation?: unknown })
            .connected_account_initiation,
          `what ${toolkit} asks for when a connection to it is made`,
        );
      }

      const published = initiation as {
        required?: unknown;
        optional?: unknown;
      };
      const rowsOf = (value: unknown, which: "required" | "optional") => {
        const asRows = value ?? [];
        if (!Array.isArray(asRows)) {
          throw unreadableForm(
            value,
            `the ${which} fields ${toolkit} asks a person to fill in`,
          );
        }
        return asRows;
      };

      // Required first so duplicates keep the required entry.
      const rows = [
        ...rowsOf(published.required, "required"),
        ...rowsOf(published.optional, "optional"),
      ];

      const drawn = rows
        .filter((row, index) => {
          if (typeof row !== "object" || row === null || Array.isArray(row)) {
            throw unreadableForm(
              row,
              `field ${index + 1} of what ${toolkit}'s ${authScheme} connection asks a person to fill in`,
            );
          }
          const visible = flagOf(row?.user_visible, true);
          if (visible === null) {
            throw new BrokerRefusalError(
              `${toolkit} describes ${textOf(row?.displayName) ?? textOf(row?.name) ?? "one of the values it asks for"} with ${sent(row?.user_visible)} where the flag saying whether that field is shown to the person filling the form in belongs. A field Composio hides is one Composio fills in itself, so a flag this deployment cannot read is the difference between a form and a form with a box nobody can answer. ${VENDOR_SHAPE_REMEDY}`,
            );
          }
          return visible;
        })
        .map((row) => {
          const name = textOf(row?.name);
          if (textOf(row?.type) !== "string" || name === null) {
            throw new BrokerRefusalError(
              `${toolkit} asks for ${textOf(row?.displayName) ?? "a value"} as ${sent(row?.type)} under the name ${sent(row?.name)}, which cannot be filled in here: a box this deployment can draw is a string, and a box whose answer can be sent back has a name. Connecting this app is not something this deployment can offer yet.`,
            );
          }
          if (name === "status") {
            throw new BrokerRefusalError(
              `${toolkit} publishes a field called ${name}, which is the word this deployment uses to tell Composio what state a connection is being created in, so a value typed into it either overwrites that word or is never sent at all. Neither is a box worth drawing. ${VENDOR_SHAPE_REMEDY}`,
            );
          }
          const suggested = textOf(row.default);
          const required = flagOf(row.required, false);
          if (required === null) {
            throw new BrokerRefusalError(
              `${toolkit} describes ${name} with ${sent(row.required)} where the flag saying whether that field has to be filled in belongs. Read as a no — which is what a value this deployment cannot read would otherwise become — a field ${toolkit} requires is drawn as one a person may leave blank, and what they submit is an account Composio accepts with the credential missing out of it. ${VENDOR_SHAPE_REMEDY}`,
            );
          }
          const secret = flagOf(row.is_secret, false);
          if (secret === null) {
            throw new BrokerRefusalError(
              `${toolkit} describes ${name} with ${sent(row.is_secret)} where the flag saying whether that field holds a secret belongs. Read as a no, the box is drawn as ordinary text, so whatever goes in it — a key, a token — is typed in plain sight and left on the screen. ${VENDOR_SHAPE_REMEDY}`,
            );
          }
          return {
            name,
            label: textOf(row.displayName) ?? name,
            help: textOf(row.description) ?? "",
            required,
            secret,
            ...(suggested === null ? {} : { default: suggested }),
          };
        });

      const drawnNames = new Set<string>();
      return drawn.filter((field) => {
        if (drawnNames.has(field.name)) return false;
        drawnNames.add(field.name);
        return true;
      });
    },

    /**
     * Creates a connected account from user-typed credentials.
     * SECURITY BOUNDARY: never attaches `cause` on any error thrown here because
     * the call frame / vendor error object can hold the user's raw API key/secret.
     */
    async connectWithFields({
      userId,
      toolkit,
      authScheme,
      values,
    }): Promise<{ accountId: string }> {
      const { ours, unreadable } = await configsFor(toolkit);
      if (ours.length === 0) {
        if (unreadable.length > 0) {
          throw new BrokerRefusalError(
            `Composio described ${unreadable.length} of its authorization configs for ${toolkit} in a way this deployment cannot read and none of the rest is one it made, so there is nothing it can show is its own to connect an account against and what was typed into the form was not sent anywhere. ${VENDOR_SHAPE_REMEDY}`,
          );
        }
        throw new BrokerRefusalError(
          `This deployment has no authorization config at Composio for ${toolkit}, so there is nothing to connect an account against and nothing was sent. An administrator removing the app on its Plugins page and adding it again creates one.`,
        );
      }

      const config = ours.find((held) => statusOf(held) === "ENABLED");
      if (!config) {
        throw noEnabledConfigError({
          toolkit,
          ours,
          unreadable,
          lead: `No authorization config this deployment holds at Composio for ${toolkit} could be shown to be enabled, so nothing was sent and what was typed into the form did not leave this deployment.`,
          unsettledTail:
            "whether an account connected against one could work is not something this deployment can tell.",
          attachCause: false,
        });
      }

      let created: { id?: unknown };
      try {
        created = await vendor.connectedAccounts.create({
          auth_config: { id: config.id },
          connection: {
            user_id: userId,
            state: {
              authScheme,
              val: { ...values, status: "ACTIVE" },
            },
          },
        });
      } catch (error) {
        // Drop raw error object to prevent typed secrets in request body from leaking via cause.
        const said = vendorSentence(error);
        throw new BrokerRefusalError(
          said === null
            ? `Composio did not accept the connection to ${toolkit} and said nothing this deployment can pass on. The failure arrived through this deployment's @composio/core with no sentence of Composio's on it, which is what an outage, a cancelled request and a reply the package could not read all look like from here — and the failure itself was dropped rather than recorded, because on this one call the object carrying it also carries what was typed into the form. Nothing was attached. Composio's own dashboard logs the attempt, and asking again is what settles whether the request ever landed.`
            : `Composio refused the connection to ${toolkit}: ${said} Nothing was attached. Nothing further about this attempt is kept here, because what the failure carried was the value typed into the form — the request id in Composio's own words above is what their dashboard searches on.`,
        );
      }

      const accountId = textOf(created?.id);
      if (accountId === null) {
        throw new BrokerRefusalError(
          `Composio answered the connection to ${toolkit} with no account id, so this deployment cannot name the account it just asked for and cannot take it back. An account may be standing at Composio over this: ${toolkit} in Composio's own dashboard is where it can be seen and removed. ${VENDOR_SHAPE_REMEDY}`,
        );
      }
      return { accountId };
    },

    async revokeAccount(accountId): Promise<void> {
      const answer = await askVendor(
        {
          outcome:
            "the one account this call was handed was not withdrawn and may be standing at Composio",
          app: null,
        },
        () =>
          vendor.connectedAccounts.delete(accountId, {
            revoke_on_delete: true,
          }),
      );

      if (answer === null || answer === undefined) return;
      if (typeof answer !== "object" || Array.isArray(answer)) {
        throw new BrokerRefusalError(
          `Composio sent ${sent(answer)} where its reply to the withdrawal of the account this connection just made belongs, so there is no field in it saying whether the account was deleted at all. This deployment cannot tell a withdrawal that happened from one that did not, so the account is reported as still standing and the credential behind it as not withdrawn. ${VENDOR_SHAPE_REMEDY}`,
        );
      }
      const verdict = (answer as { success?: unknown }).success;
      if (verdict === true) return;
      if (verdict === false) {
        throw new BrokerRefusalError(
          `Composio answered the withdrawal of the account this connection just made with success: false, so it did not delete the account and started no revocation of the credential behind it. That account is still standing at Composio and the credential behind it is still live there.`,
        );
      }
      throw new BrokerRefusalError(
        `Composio sent ${sent(verdict)} where its verdict on the withdrawal of the account this connection just made belongs, and that field is the only thing in the reply that says whether the account was deleted at all. This deployment cannot tell a withdrawal that happened from one that did not, so the account is reported as still standing and the credential behind it as not withdrawn. ${VENDOR_SHAPE_REMEDY}`,
      );
    },
  };
}

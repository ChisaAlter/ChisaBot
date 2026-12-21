export const ACCOUNT_SIGNAL_KINDS = [
  "confirmationsChanged",
  "workersChanged",
  "inboxChanged",
] as const;

export type AccountSignalKind = (typeof ACCOUNT_SIGNAL_KINDS)[number];

export type AccountSignalEvent =
  | {
      confirmationsChanged: true;
      workersChanged?: true;
      inboxChanged?: true;
    }
  | {
      confirmationsChanged?: true;
      workersChanged: true;
      inboxChanged?: true;
    }
  | {
      confirmationsChanged?: true;
      workersChanged?: true;
      inboxChanged: true;
    };

export type ChannelAccountSignalEnvelope = {
  accountSignal: {
    userId: string;
    kind: AccountSignalKind;
  };
};

export function isAccountSignalKind(
  value: unknown,
): value is AccountSignalKind {
  return (
    value === "confirmationsChanged" ||
    value === "workersChanged" ||
    value === "inboxChanged"
  );
}

export function toAccountSignalEvent(
  kind: AccountSignalKind,
): AccountSignalEvent {
  if (kind === "confirmationsChanged") return { confirmationsChanged: true };
  if (kind === "inboxChanged") return { inboxChanged: true };
  return { workersChanged: true };
}

export function parseAccountSignalEvent(
  value: unknown,
): AccountSignalEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const confirmationsChanged = record.confirmationsChanged === true;
  const workersChanged = record.workersChanged === true;
  const inboxChanged = record.inboxChanged === true;
  if (!confirmationsChanged && !workersChanged && !inboxChanged) {
    return null;
  }
  return {
    ...(confirmationsChanged ? { confirmationsChanged: true as const } : {}),
    ...(workersChanged ? { workersChanged: true as const } : {}),
    ...(inboxChanged ? { inboxChanged: true as const } : {}),
  } as AccountSignalEvent;
}

export function isAccountSignalEvent(
  value: unknown,
): value is AccountSignalEvent {
  return parseAccountSignalEvent(value) !== null;
}

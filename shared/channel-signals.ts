export type AccountSignalKind = "confirmationsChanged" | "workersChanged";

export type AccountSignalEvent =
  | { confirmationsChanged: true }
  | { workersChanged: true }
  | { confirmationsChanged: true; workersChanged: true };

export type ChannelAccountSignalEnvelope = {
  accountSignal: {
    userId: string;
    kind: AccountSignalKind;
  };
};

export function toAccountSignalEvent(
  kind: AccountSignalKind,
): AccountSignalEvent {
  return kind === "confirmationsChanged"
    ? { confirmationsChanged: true }
    : { workersChanged: true };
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
  if (confirmationsChanged && workersChanged) {
    return { confirmationsChanged: true, workersChanged: true };
  }
  if (confirmationsChanged) {
    return { confirmationsChanged: true };
  }
  if (workersChanged) {
    return { workersChanged: true };
  }
  return null;
}

export function isAccountSignalEvent(
  value: unknown,
): value is AccountSignalEvent {
  return parseAccountSignalEvent(value) !== null;
}

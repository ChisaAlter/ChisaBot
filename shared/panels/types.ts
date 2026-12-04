export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
/** Constructed only by the authenticated server boundary. */
export type ActorContext = {
  actorId: string;
  botId: string;
  isAdmin?: boolean;
};
export type PanelCapability = {
  id: string;
  adapter: string;
  action: string;
  inputSchema: Record<string, Json>;
  outputSchema: Record<string, Json>;
  scope: Json;
  effect: "read" | "write";
};
export type PanelDefinition = {
  name: string;
  html: string;
  css: string;
  script: string;
  manifest: {
    data: readonly PanelCapability[];
    tasks: readonly PanelCapability[];
  };
  stateSchema: Record<string, Json>;
  schemaVersion: number;
  initialState: Json;
  size: { width: number; height: number | "auto" };
};
export type PanelDraft = {
  id: string;
  sessionId: string;
  actorId: string;
  botId: string;
  targetInstanceId: string | null;
  draftRevision: number;
  baseInstanceVersion: number | null;
  baseLibraryVersion: number | null;
  definition: PanelDefinition;
  status: "ready" | "saved" | "cancelled";
};
export type PanelInstance = {
  id: string;
  botId: string;
  instanceVersion: number;
  definition: PanelDefinition;
  sourceLibraryId: string | null;
  sourceVersion: number | null;
  position: number;
  collapsed: boolean;
  title: string;
  size: PanelDefinition["size"];
};
export type PanelSession = {
  sessionId: string;
  targetInstanceId: string | null;
  baseInstanceVersion: number | null;
  baseLibraryVersion: number | null;
  draft: PanelDraft | null;
};
export type DraftWrite = {
  sessionId: string;
  expectedDraftRevision: number;
  definition: PanelDefinition;
};
export type CommitInput = {
  draftId: string;
  expectedDraftRevision: number;
  baseInstanceVersion?: number;
  baseLibraryVersion?: number;
  libraryId?: string;
  mode: "first" | "instance" | "new-library" | "update-library";
  idempotencyKey: string;
  resetState: boolean;
};
export type CommitResult = {
  libraryId?: string;
  instanceId?: string;
  libraryVersion?: number;
  instanceVersion?: number;
};
export type StateWrite = {
  instanceId: string;
  instanceVersion: number;
  stateRevision: number;
  value: Json;
  resetIncompatible?: boolean;
};
export type PanelBinding = {
  instanceId: string;
  instanceVersion: number;
  botId: string;
};
export type PanelGrant = {
  instanceId: string;
  actorId: string;
  capabilityId: string;
  capabilityHash: string;
  adapter: string;
  action: string;
  inputSchema: Record<string, Json>;
  outputSchema: Record<string, Json>;
  scope: Json;
  effect: "read" | "write";
};
export class PanelError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 409,
  ) {
    super(code);
    this.name = "PanelError";
  }
}

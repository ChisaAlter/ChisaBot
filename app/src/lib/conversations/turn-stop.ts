type StopTarget = { runId: string } | { commandId: string };

export type StopHandle = {
  current(): boolean;
  /** True while the session still holds this same turn identity (even after SSE finishes as a result of this stop). */
  sameTurn?: () => boolean;
  send(): Promise<{ stopped: boolean }>;
  detach(): void;
};

/** One local submission/observation. The browser's AG-UI run id isn't a server lease. */
export class TurnIdentity {
  runId?: string;
  private readonly admission = Promise.withResolvers<void>();

  constructor(readonly commandId?: string) {}

  observe(runId: string) {
    this.runId = runId;
    this.admission.resolve();
  }

  finish() {
    this.admission.resolve();
  }

  capture(
    threadId: string,
    ownsTurn: () => boolean,
    detach: () => void,
    matchesTurn?: () => boolean,
  ): StopHandle | null {
    const { runId, commandId } = this;
    const target = runId ? { runId } : commandId ? { commandId } : null;
    if (!target) return null;
    const current = () => ownsTurn() && (!runId || this.runId === runId);
    const sameTurn = () =>
      (matchesTurn ? matchesTurn() : ownsTurn()) &&
      (!runId || this.runId === runId);
    return {
      current,
      sameTurn,
      detach: () => { if (current()) detach(); },
      send: async () => {
        let response = await requestStop(threadId, target);
        if (!runId && (response.status === 409 || response.status === 404)) {
          // The click overtook the POST, possibly even thread creation. Retry the same command
          // only once it has a receipt. A rejected submission needs no remote cancellation.
          await this.admission.promise;
          if (!this.runId) return { stopped: false };
          response = await requestStop(threadId, target);
        }
        if (!response.ok) throw new Error("停止请求尚未确认，请重试。");
        return (await response.json()) as { stopped: boolean };
      },
    };
  }
}

function requestStop(threadId: string, target: StopTarget) {
  return fetch(`/api/conversations/threads/${encodeURIComponent(threadId)}/unlock`, {
    method: "POST",
    credentials: "include",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(target),
    signal: AbortSignal.timeout(8_000),
  });
}

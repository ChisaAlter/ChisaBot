import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useMemo, useRef } from "react";
import { RefusedCard } from "@/components/gallery/refused";
import { useExternalConnection } from "@/hooks";
import { useInteractionRenderer, useRenderTool } from "@/lib/chat/renderers";
import {
  agentComponentsQueryOptions,
  announceGallery,
  componentKeys,
  type GrantedComponent,
} from "@/lib/components/queries";
import { objectConnectionKey } from "@/lib/connection-key";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import {
  GALLERY_COMPONENTS,
  type GalleryComponent,
  galleryManifest,
} from "@/lib/conversations/gallery-registry";
import { useBotOnScreen, useKeptVisibility } from "@/lib/kept-visible";
import { pollingInterval } from "@/lib/polling";
import {
  NOT_SHOWN,
  NOT_SHOWN_TAIL,
} from "../../../../shared/component-markers";

export const AGENT_COMPONENTS_POLL_MS = 45_000;

/** 仅提取已授权组件名列表，让 TanStack Query 结构共享过滤掉无变更轮询。 */
export function selectGrantedComponentNames(
  granted: GrantedComponent[],
): string[] {
  return granted.map((component) => component.name);
}

/**
 * Register compiled gallery components once per name, scoped to the active Bot with `available`.
 * Handlers still recheck grants at call time because a run's offered tool list is only a snapshot.
 */
export function GalleryTools() {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () => {
    const manifest = galleryManifest();
    if (manifest.length === 0) return;
    void announceGallery(manifest).then((added) => {
      if (added.length > 0) {
        void queryClient.invalidateQueries({ queryKey: componentKeys.all });
      }
    });
  });

  // See sandboxed-tools: the placeholder Bot is not fetchable, so the grant query waits for a
  // surface to declare a real one.
  const declared = useDeclaredBotId();
  // 仅门控 refetchInterval，切出聊天时不重渲也不在后台继续轮询（DESIGN.md §98.3）。
  const visibility = useKeptVisibility();
  const declaredOnScreen = useBotOnScreen(declared);
  const declaredOnScreenRef = useRef(declaredOnScreen);
  declaredOnScreenRef.current = declaredOnScreen;
  const { data: grantedNames } = useQuery({
    ...agentComponentsQueryOptions(declared),
    select: selectGrantedComponentNames,
    refetchInterval: pollingInterval({
      intervalMs: AGENT_COMPONENTS_POLL_MS,
      enabled: () => visibility.get() && declaredOnScreenRef.current,
    }),
    refetchIntervalInBackground: false,
  });
  const held = useMemo(() => new Set(grantedNames ?? []), [grantedNames]);

  return <GalleryToolList held={held} />;
}

const GalleryToolList = memo(function GalleryToolList({
  held,
}: {
  held: ReadonlySet<string>;
}) {
  return (
    <>
      {GALLERY_COMPONENTS.map((spec) =>
        spec.kind === "decision" ? (
          <GrantedDecision
            isHeld={held.has(spec.name)}
            key={spec.name}
            spec={spec}
          />
        ) : (
          <GrantedTool
            isHeld={held.has(spec.name)}
            key={spec.name}
            spec={spec}
          />
        ),
      )}
    </>
  );
});

const GrantedTool = memo(function GrantedTool({
  spec,
  isHeld,
}: {
  spec: GalleryComponent;
  isHeld: boolean;
}) {
  const Component = spec.Component;

  const render = useCallback(
    (props: {
      toolCallId?: string;
      args?: Record<string, unknown>;
      result?: string;
    }) => {
      /*
       * A refusal. Component tools are server-owned: the server decides the grant and answers the
       * call itself (`server/src/components/headless.ts`), so the stored result is the only record.
       */
      if (props.result?.startsWith(NOT_SHOWN)) {
        const lead = `${NOT_SHOWN}${spec.title}. `;
        const reason = (
          props.result.startsWith(lead)
            ? props.result.slice(lead.length)
            : props.result.slice(NOT_SHOWN.length)
        ).replace(NOT_SHOWN_TAIL, "");
        return <RefusedCard reason={reason} title={spec.title} />;
      }
      // Render from the polled grant snapshot so revocations show before a new call starts.
      if (!isHeld) {
        return (
          <RefusedCard
            reason={`${spec.title} is not available to this Bot at the moment. An administrator grants components per Bot, and can unpublish one for every Bot at once.`}
            title={spec.title}
          />
        );
      }
      return <Component {...(props.args ?? {})} />;
    },
    [Component, isHeld, spec.title],
  );

  useRenderTool({
    name: spec.name,
    parameters: spec.parameters,
    render,
  });

  return null;
});

const GrantedDecision = memo(function GrantedDecision({
  spec,
  isHeld,
}: {
  spec: GalleryComponent;
  isHeld: boolean;
}) {
  const Component = spec.Component;

  /** Stable component type so in-progress decision cards do not remount. */
  const Render = useMemo(
    () =>
      function DecisionRender(props: Record<string, unknown>) {
        if (isHeld) return <Component {...props} />;
        return (
          <RefusedDecision
            respond={
              props.respond as ((result: unknown) => Promise<void>) | undefined
            }
            title={spec.title}
          />
        );
      },
    [Component, isHeld, spec.title],
  );

  useInteractionRenderer({
    name: spec.name,
    parameters: spec.parameters,
    render: Render,
  });

  return null;
});

/**
 * A decision the Bot was not allowed to ask for.
 *
 * Decision tools suspend the run, so a refusal must also answer the tool call.
 */
function RefusedDecision({
  title,
  respond,
}: {
  title: string;
  respond?: (result: unknown) => Promise<void>;
}) {
  const reason = `${title} is not available to this Bot at the moment, so the person was not asked. An administrator grants components per Bot, and can unpublish one for every Bot at once.`;

  useExternalConnection(
    respond ? `${objectConnectionKey(respond)}:${reason}` : false,
    () => {
      if (!respond) return;
      void respond(reason).catch(() => {
        // The run being gone is not a failure worth reporting: there is nothing left to answer.
      });
    },
  );

  return <RefusedCard reason={reason} title={title} />;
}

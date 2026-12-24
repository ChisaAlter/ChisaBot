import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { ProposedSkillCard } from "@/components/skills/proposed-skill";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  type InteractionRenderProps,
  useInteractionRenderer,
} from "@/lib/chat/renderers";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import { useBotOnScreen, useKeptVisibility } from "@/lib/kept-visible";
import {
  agentPluginsQueryOptions,
  pluginsPageQueryOptions,
} from "@/lib/plugins/queries";
import { pollingInterval } from "@/lib/polling";
import {
  ownershipOf,
  type ProposedSkill,
  proposedSkillSchema,
  SKILL_CREATOR_SLUG,
} from "@/lib/skills/proposal";

/**
 * Writing a skill from inside a conversation.
 *
 * The deployment ships a skill called `skill-creator` whose instruction is how to interview somebody
 * about the skill they want. These four tools are what let that interview end in a saved skill rather
 * than in a wall of text somebody has to retype into a form: three reads so the Bot can see what
 * already exists and which tools it may name, and one write that suspends the run on a card.
 *
 * WHY THE BROWSER AND NOT THE SERVER. A skill is written as a person, not as a Bot: the slug goes
 * under their name, and whether they may take it is a question about them. `POST /api/plugins/skills`
 * already answers exactly that — their own skills, an administrator's for the deployment, a refusal
 * naming the slug otherwise — and a tool that rides the signed-in session inherits every bit of it
 * unchanged, including the audit row. A server-side tool would have to carry an actor into a run that
 * does not always have one (a routine, a Slack thread, a schedule), and the first way that goes wrong
 * is a skill written under the wrong name. Nothing is lost by it being here: authoring a skill is an
 * interview, so there is nobody to interview where there is no browser.
 *
 * WHY THEY ARE GATED ON THE GRANT. Four more tools on every run is not free — a model picks the right
 * tool reliably out of about ten, which is the whole reason per-run narrowing exists — and a Bot for
 * looking up transactions has no business drafting skills. So the gate is the ordinary one: the Bot
 * has to hold the `skill-creator` skill. Granting that skill is what turns a coworker into one you can
 * write skills with, and it is granted the same way everything else is.
 */

const AGENT_PLUGINS_POLL_MS = 15_000;

export function SkillTools() {
  // Grants are only fetched once a surface has declared its Bot; the placeholder is not one the
  // server knows, and asking would 404 on every poll.
  const declared = useDeclaredBotId();
  // 隐藏 KeepAlive 或切到设置页时仅门控 refetchInterval（用非重渲 useKeptVisibility，避免切换期重渲或翻转 enabled）。
  const visibility = useKeptVisibility();
  const declaredOnScreen = useBotOnScreen(declared);
  const declaredOnScreenRef = useRef(declaredOnScreen);
  declaredOnScreenRef.current = declaredOnScreen;
  // Empty rather than undefined: the factory's own `enabled: agentId.length > 0` is the guard for
  // "no Bot declared yet", so the placeholder never reaches the server.
  const { data: granted } = useQuery({
    ...agentPluginsQueryOptions(declared ?? ""),
    refetchInterval: pollingInterval({
      intervalMs: AGENT_PLUGINS_POLL_MS,
      enabled: () => visibility.get() && declaredOnScreenRef.current,
    }),
    refetchIntervalInBackground: false,
  });
  const authoring = (granted?.skills ?? []).some(
    (skill) => skill.slug === SKILL_CREATOR_SLUG,
  );

  /*
   * The Plugins payload carries two of the three reads: every skill scoped to whoever is asking, and
   * every connected server's tools. It is the same query the Skills page runs, so a person who has
   * opened that page pays nothing for this — and it is not run at all on a Bot that cannot author
   * skills, which is most of them.
   */
  const { data: page } = useQuery({
    ...pluginsPageQueryOptions(),
    enabled: authoring,
  });
  const { data: me } = useQuery(currentUserQueryOptions());

  const skills = page?.skills ?? [];

  /**
   * The save, as a card rather than a handler.
   *
   * Stabilised with `useMemo` for the reason the gallery's decisions are: the render component is
   * identity-compared, and a fresh function every render remounts the card, which would reset the
   * pressed-Saving state and any refusal the server has just given it.
   */
  const Card = useMemo(
    () =>
      function ProposedSkillRender(
        props: InteractionRenderProps<ProposedSkill>,
      ) {
        const slug = props.args.slug;
        const existing = slug
          ? skills.find((candidate) => candidate.slug === slug)
          : undefined;
        return (
          <ProposedSkillCard
            args={props.args}
            replaces={
              existing
                ? {
                    ownership: ownershipOf(existing, me?.id),
                    title: existing.title,
                  }
                : undefined
            }
            respond={props.respond}
            result={props.result}
            continuation={props.continuation}
            retryContinuation={props.retryContinuation}
          />
        );
      },
    [me?.id, skills],
  );

  useInteractionRenderer({
    name: "save_skill",
    parameters: proposedSkillSchema,
    render: Card,
  });

  return null;
}

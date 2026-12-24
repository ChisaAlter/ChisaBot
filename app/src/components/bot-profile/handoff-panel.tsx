import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment } from "react";
import { AbstractAvatar } from "@/components/agents/abstract-avatar";
import { PageRows, PageSection } from "@/components/layout/page-shell";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { Separator } from "@/components/ui/separator";
import { handoffRoster } from "@/lib/agents/handoff-roster";
import { setHandoffGrantMutationOptions } from "@/lib/agents/mutations";
import {
  agentHandoffQueryOptions,
  agentListQueryOptions,
} from "@/lib/agents/queries";
import { useT } from "@/lib/i18n";
import { queryClient as sharedQueryClient } from "@/query-client";

/**
 * 这个机器人可以问谁（bot-to-bot 授权，kind="bot"）。
 *
 * 方向性，写在卡上：这是它能问谁，不是谁能问它。写授权是管理员的事
 * （`enablementRefusal` 的 bot 分支 admin-only），非管理员看到的是只读清单。
 * 隐藏的机器人也参与 join——授权不按你的显示偏好过滤，藏起来的只能收回不能新发
 * （见 `handoffRoster` 的说明，那是这条 join 当年踩过的坑）。
 */
export function HandoffPanel({ agentId }: { agentId: string }) {
  const t = useT();
  const handoff = useQuery(agentHandoffQueryOptions(agentId));
  const agents = useQuery(agentListQueryOptions());
  const hiddenAgents = useQuery(agentListQueryOptions(true));
  const setGrant = useMutation(
    setHandoffGrantMutationOptions(sharedQueryClient),
  );

  if (handoff.isPending || !handoff.data) return null;
  const { enabled, canGrant, reachable, grantable } = handoff.data;

  const { candidates, granted, total } = handoffRoster({
    agentId,
    roster: agents.data ?? [],
    hidden: hiddenAgents.data ?? [],
    reachable,
    grantable,
  });

  // 不是管理员、又没有任何已授权可看的，这张卡对它没有内容。
  if (!canGrant && candidates.length === 0) return null;

  return (
    <PageSection
      description={t("botProfile.handoff.description")}
      title={
        total > 0
          ? t("botProfile.handoff.titleCount", { granted, total })
          : t("botProfile.handoff.title")
      }
    >
      <PageRows>
        {!enabled ? (
          <p className="px-5 py-4 text-muted-foreground text-sm">
            {t("botProfile.handoff.disabled")}
          </p>
        ) : null}
        {!grantable ? (
          <p className="px-5 py-4 text-muted-foreground text-sm">
            {t("botProfile.handoff.notGrantable")}
          </p>
        ) : null}
        {setGrant.error ? (
          <p className="break-words px-5 py-4 text-destructive text-sm [overflow-wrap:anywhere]" role="alert">
            {setGrant.error.message}
          </p>
        ) : null}
        {candidates.length === 0 ? (
          <p className="px-5 py-4 text-muted-foreground text-sm">
            {t("botProfile.handoff.empty")}
          </p>
        ) : (
          candidates.map((candidate, index) => (
            <Fragment key={candidate.id}>
              {index > 0 ? <Separator /> : null}
              <SettingsRow
                checked={reachable.includes(candidate.id)}
                description={
                  candidate.hidden
                    ? t("botProfile.handoff.hiddenSuffix", {
                        title: candidate.title,
                      })
                    : candidate.title
                }
                disabled={!canGrant || setGrant.isPending}
                kind="toggle"
                media={
                  <AbstractAvatar
                    agentId={candidate.id}
                    name={candidate.name}
                    seed={candidate.avatarSeed}
                    size={28}
                  />
                }
                onCheckedChange={(next: boolean) =>
                  setGrant.mutate({ agentId, ref: candidate.id, granted: next })
                }
                switchLabel={t("botProfile.handoff.switchLabel", {
                  name: candidate.name,
                })}
                title={candidate.name}
              />
            </Fragment>
          ))
        )}
        {!canGrant && candidates.length > 0 ? (
          <p className="px-5 py-3 text-muted-foreground text-xs">
            {t("botProfile.handoff.adminOnly")}
          </p>
        ) : null}
      </PageRows>
    </PageSection>
  );
}

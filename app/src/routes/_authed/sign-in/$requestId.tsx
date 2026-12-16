import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { SignInForm } from "@/components/passwords/sign-in-form";
import { pageHead } from "@/lib/page-title";
import { signInRequestQueryOptions } from "@/lib/passwords/queries";

/**
 * The private sign-in form, on a page of its own.
 *
 * Its own route, outside the chat layout, because this is where a link sent to Slack, SMS or a phone
 * lands: a person can answer a Bot that is working unattended without opening its conversation, and
 * nothing typed here is ever part of one.
 */
export const Route = createFileRoute("/_authed/sign-in/$requestId")({
  head: () => pageHead("登录授权"),
  component: SignInPage,
});

function SignInPage() {
  const { requestId } = Route.useParams();
  const request = useQuery(signInRequestQueryOptions(requestId));
  const reason =
    request.data?.reason ??
    "您的机器人需要登录才能继续。您在此输入的内容将发送到其浏览器，而非对话。";
  return (
    <PageShell
      asMain
      description={
        request.data?.origin ? (
          <span className="flex flex-col items-start gap-2">
            <span
              className="inline-flex max-w-full items-center rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[12.5px] text-foreground leading-5 [overflow-wrap:anywhere]"
              data-testid="sign-in-origin"
            >
              {request.data.origin}
            </span>
            <span>{reason}</span>
          </span>
        ) : (
          reason
        )
      }
      title="登录授权"
    >
      <SignInForm requestId={requestId} />
    </PageShell>
  );
}

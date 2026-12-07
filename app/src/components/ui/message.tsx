import type * as React from "react";

import { cn } from "@/lib/utils";

function Message({
  className,
  align = "start",
  hasFooter,
  bare,
  ...props
}: React.ComponentProps<"div"> & {
  align?: "start" | "end";
  hasFooter?: boolean;
  bare?: boolean;
}) {
  return (
    <div
      data-slot="message"
      data-align={align}
      data-has-footer={hasFooter ? "true" : undefined}
      data-bare={bare ? "true" : undefined}
      className={cn(
        "group/message relative flex w-full min-w-0 gap-2 text-sm data-[align=end]:flex-row-reverse",
        className,
      )}
      {...props}
    />
  );
}

function MessageAvatar({
  className,
  withFooterOffset,
  ...props
}: React.ComponentProps<"div"> & { withFooterOffset?: boolean }) {
  return (
    <div
      data-slot="message-avatar"
      className={cn(
        "flex w-fit min-w-8 shrink-0 items-center justify-center self-end overflow-hidden rounded-full bg-muted group-data-[has-footer=true]/message:-translate-y-8",
        withFooterOffset && "-translate-y-8",
        className,
      )}
      {...props}
    />
  );
}

function MessageContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="message-content"
      className={cn(
        "flex w-full min-w-0 flex-col gap-2.5 wrap-break-word group-data-[align=end]/message:*:data-slot:self-end",
        className,
      )}
      {...props}
    />
  );
}

function MessageHeader({
  className,
  flush,
  ...props
}: React.ComponentProps<"div"> & { flush?: boolean }) {
  return (
    <div
      data-slot="message-header"
      className={cn(
        "flex max-w-full min-w-0 items-center px-3 text-xs font-medium text-muted-foreground group-data-[bare=true]/message:px-0",
        flush && "px-0",
        className,
      )}
      {...props}
    />
  );
}

function MessageFooter({
  className,
  flush,
  ...props
}: React.ComponentProps<"div"> & { flush?: boolean }) {
  return (
    <div
      data-slot="message-footer"
      className={cn(
        "flex max-w-full min-w-0 items-center px-3 text-xs font-medium text-muted-foreground group-data-[bare=true]/message:px-0 group-data-[align=end]/message:justify-end",
        flush && "px-0",
        className,
      )}
      {...props}
    />
  );
}

export { Message, MessageAvatar, MessageContent, MessageFooter, MessageHeader };

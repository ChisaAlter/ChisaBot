import { cn } from "@/lib/utils";
import type { ConfirmDetail } from "../../../../shared/confirmations";

/** The same facts, in the same order, before the decision on every surface. */
export function DecisionDetails({ details }: { details?: readonly ConfirmDetail[] }) {
  if (!details?.length) return null;
  return (
    <dl className="cf-details">
      {details.map((detail, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: immutable ordered fields may have identical labels
        <div className="cf-row" key={`${detail.label}-${index}`}>
          <dt>{detail.label}</dt>
          <dd className={cn(detail.diff ? "cf-diff" : detail.code && "is-code")}>
            {detail.diff ? <DiffLines diff={detail.value} /> : detail.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function DiffLines({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <pre className="device-diff is-approval tl-inset-output">
      {lines.length > 300 ? diff : lines.map((line, index) => (
        <span
          className={cn(
            line.startsWith("+") && !line.startsWith("+++") && "is-add text-[var(--sem-success)]",
            line.startsWith("-") && !line.startsWith("---") && "is-del text-[var(--sem-danger)]",
            line.startsWith("@@") && "is-hunk text-[var(--ink-4)]",
          )}
          // biome-ignore lint/suspicious/noArrayIndexKey: diff lines do not have stable IDs
          key={index}
        >
          {`${line}\n`}
        </span>
      ))}
    </pre>
  );
}

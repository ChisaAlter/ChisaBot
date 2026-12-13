import { Link } from "@tanstack/react-router";
import { useIsModelAdmin } from "@/lib/model-selection/hooks";

export function ModelSetupHint() {
  const admin = useIsModelAdmin();
  return (
    <p
      className="model-setup-hint pointer-events-auto mb-2 flex flex-wrap items-center justify-center gap-x-2 text-center text-[13px] leading-5 text-muted-foreground"
      role="status"
    >
      {admin ? (
        <>
          {"可以先写草稿，配置模型后再发送。"}
          <Link
            className="font-medium text-[var(--accent-ink)] underline underline-offset-4"
            search={{ open: "1" }}
            to="/admin/models"
          >
            {"模型设置"}
          </Link>
        </>
      ) : "请联系管理员配置模型。你可以先写好草稿。"}
    </p>
  );
}

import { IconCircleCheck, IconCirclePlus } from "@tabler/icons-react";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { BotAvatar } from "@/components/agents/bot-avatar";
import {
  BotProfileForm,
  type TemplatePresetSelection,
} from "@/components/agents/bot-profile-form";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  STARTER_TEMPLATES,
  type StarterTemplate,
} from "../../../../shared/starter-templates";

/**
 * 新建机器人：一张表，一步完成，支持从开箱模板一键预填并自由编辑。
 *
 * 左侧「从模板开始」列出共享目录中的角色模板（点击一次即预填名称、职责、提示词、头像与开场提问，再点「创建机器人」两步完成），
 * 底部「空白自定义」可随时清空回到空白表；机器人一律私有（服务器也强制），一律在这台服务器上运行。
 */
export function CreateAgentDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  /** The new coworker's id, so the caller can open its dialog on it. */
  onCreated: (agentId: string) => void;
}) {
  /*
   * Closing must not re-render the wizard (DESIGN.md §37). Callers pass fresh arrow functions on
   * every render, and the close itself re-renders the caller, so the wizard gets callbacks that
   * never change identity and is memoised: the only work a close does is the exit animation.
   */
  const latest = useRef({ onClose, onCreated });
  useLayoutEffect(() => {
    latest.current = { onClose, onCreated };
  });
  const close = useCallback(() => latest.current.onClose(), []);
  const created = useCallback(
    (agentId: string) => latest.current.onCreated(agentId),
    [],
  );
  return (
    <Dialog onOpenChange={(next) => !next && close()} open={open}>
      <DialogContent className="create-agent-dialog-content">
        {/* All wizard state lives below DialogContent, whose portal unmounts on close: dismissing
            the dialog mid-way discards the half-answered steps rather than pickling them. */}
        <CreateAgentWizard onClose={close} onCreated={created} />
      </DialogContent>
    </Dialog>
  );
}

const CreateAgentWizard = memo(function CreateAgentWizard({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (agentId: string) => void;
}) {
  const [preset, setPreset] = useState<TemplatePresetSelection>({
    version: 0,
    template: null,
  });
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const selectTemplate = (template: StarterTemplate) => {
    setPreset((current) => ({
      version: current.version + 1,
      template,
    }));
  };

  const resetBlank = () => {
    setPreset((current) => ({
      version: current.version + 1,
      template: null,
    }));
    nameInputRef.current?.focus();
  };

  return (
    <>
      <DialogHeader className="create-agent-dialog-header">
        <DialogTitle>{"新建机器人"}</DialogTitle>
        <DialogDescription>
          {"只有你能看到和使用它，在服务器上运行。之后在机器人资料里都能改。"}
        </DialogDescription>
      </DialogHeader>
      <div className="create-agent-layout">
        <aside aria-label="从模板开始" className="create-agent-templates">
          <div className="create-agent-templates-head">{"从模板开始"}</div>
          <div className="create-agent-templates-list">
            {STARTER_TEMPLATES.map((template) => {
              const active = preset.template?.id === template.id;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "create-agent-template-card",
                    active && "is-active",
                  )}
                  data-testid={`starter-template-${template.id}`}
                  key={template.id}
                  onClick={() => selectTemplate(template)}
                  type="button"
                >
                  <BotAvatar
                    decorative
                    draft={{ kind: "monogram", color: template.avatarColor }}
                    name={template.name}
                    size={36}
                  />
                  <div className="create-agent-template-meta">
                    <span className="create-agent-template-name">
                      {template.name}
                    </span>
                    <span className="create-agent-template-title">
                      {template.title}
                    </span>
                  </div>
                  {active ? (
                    <IconCircleCheck
                      aria-hidden="true"
                      className="create-agent-template-check size-4.5 shrink-0"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="create-agent-templates-foot">
            <button
              className="create-agent-blank-btn"
              data-testid="starter-template-blank"
              onClick={resetBlank}
              type="button"
            >
              <IconCirclePlus className="size-4" />
              <span>{"空白自定义"}</span>
            </button>
          </div>
        </aside>
        <div className="create-agent-form-pane">
          {/* 表单自己分成可滚动的字段区 + 固定在底部的按钮（矮屏上「创建」不被顶出窗口）。 */}
          <BotProfileForm
            autoFocus
            firstFieldRef={nameInputRef}
            onCancel={onClose}
            onSaved={onCreated}
            templatePreset={preset}
          />
        </div>
      </div>
    </>
  );
});

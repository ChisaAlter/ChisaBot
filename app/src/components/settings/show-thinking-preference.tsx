import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import {
  setShowThinking,
  useShowThinking,
} from "@/lib/chat/thinking-visibility";
import { useT } from "@/lib/i18n";

/**
 * 「显示思考过程」设置开关（设置 → 通用 → 对话与隐私）。
 * 默认关闭以保持回复简洁；开启后在 AI 回复气泡顶部显示思考过程与耗时，切换即时生效无需刷新。
 */
export function ShowThinkingPreference() {
  const t = useT();
  const enabled = useShowThinking();
  return (
    <Item className="flex-nowrap" data-row-kind="toggle" data-setting-item="general.show-thinking" size="sm">
      <ItemContent>
        <ItemTitle>{t("settings.general.showThinking.title")}</ItemTitle>
        <ItemDescription>
          {t("settings.general.showThinking.description")}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Switch
          aria-label={t("settings.general.showThinking.title")}
          checked={enabled}
          data-testid="show-thinking-switch"
          onCheckedChange={(checked) => setShowThinking(checked)}
        />
      </ItemActions>
    </Item>
  );
}

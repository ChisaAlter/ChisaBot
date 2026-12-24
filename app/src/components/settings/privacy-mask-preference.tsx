import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/lib/i18n";
import { setPrivacyMask, usePrivacyMask } from "@/lib/privacy-mask";

/**
 * 「隐私遮罩模式」一键开关（Ctrl+Shift+P / 设置 → 通用 → 外观）。
 * 开启后立即模糊账号邮箱、密钥提示、机器人名称与聊天预览等带 `data-private` 的敏感区域。
 */
export function PrivacyMaskPreference() {
  const t = useT();
  const enabled = usePrivacyMask();
  return (
    <Item className="flex-nowrap" data-row-kind="toggle" data-setting-item="general.privacy-mask" size="sm">
      <ItemContent>
        <ItemTitle>{t("settings.general.privacyMask.title")}</ItemTitle>
        <ItemDescription>
          {t("settings.general.privacyMask.description")}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Switch
          aria-label={t("settings.general.privacyMask.title")}
          checked={enabled}
          data-testid="privacy-mask-switch"
          onCheckedChange={(checked) => setPrivacyMask(checked)}
        />
      </ItemActions>
    </Item>
  );
}

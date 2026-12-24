import { createFileRoute } from "@tanstack/react-router";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/help")({
  head: () => pageHead("帮助与关于"),
  component: HelpPage,
});

const REPO = "https://github.com/ChisaAlter/ChisaBot";

function HelpPage() {
  return (
    <PageShell
      description="用户手册、常见问题、反馈渠道、法律条款与开源许可。"
      title="帮助与关于"
    >
      <PageRows>
        <PageSection
          description="从快速上手到各端使用说明，以及常见问题和故障排查。"
          id="help-docs"
          settingItem="help.docs"
          title="帮助文档"
        >
          <SettingsRow
            description="快速上手、机器人、IM、记忆、技能、审批、电脑操控、定时任务与各端说明。"
            href={`${REPO}/tree/main/docs/help`}
            kind="action"
            title="用户手册"
          />
          <SettingsRow
            description="常见问题与故障排查。"
            href={`${REPO}/blob/main/docs/help/faq.md`}
            kind="action"
            title="FAQ 与故障排查"
          />
          <SettingsRow
            description="当前版本的已知问题与规避方式。"
            href={`${REPO}/blob/main/docs/help/known-issues.md`}
            kind="action"
            title="已知问题"
          />
        </PageSection>

        <PageSection
          description="遇到问题时可以在这里找到支持与反馈入口。"
          id="help-support"
          settingItem="help.support"
          title="支持与反馈"
        >
          <SettingsRow
            description="支持范围、响应预期与问题反馈方式。"
            href={`${REPO}/blob/main/SUPPORT.md`}
            kind="action"
            title="支持说明"
          />
          <SettingsRow
            description="提交缺陷或功能建议（需要仓库启用 Issues）。"
            href={`${REPO}/issues`}
            kind="action"
            title="问题反馈"
          />
          <SettingsRow
            description="通过 GitHub Security Advisories 私密报告安全问题。"
            href={`${REPO}/security/advisories/new`}
            kind="action"
            title="安全报告"
          />
        </PageSection>

        <PageSection
          description="安全能力、子处理者、事件响应与数据保留说明。"
          id="help-trust"
          settingItem="help.trust"
          title="信任与安全"
        >
          <SettingsRow
            description="ChisaBot 的安全能力、数据保护措施、合规路线图与联系方式。"
            href={`${REPO}/blob/main/docs/legal/TRUST.md`}
            kind="action"
            title="信任页"
          />
          <SettingsRow
            description="架构、信任边界、加密、认证、审计与事件响应的完整说明。"
            href={`${REPO}/blob/main/docs/legal/SECURITY_WHITEPAPER.md`}
            kind="action"
            title="安全白皮书"
          />
          <SettingsRow
            description="托管服务使用的子处理者类别、用途、所在地与保障措施。"
            href={`${REPO}/blob/main/docs/legal/SUBPROCESSORS.md`}
            kind="action"
            title="子处理者清单"
          />
          <SettingsRow
            description="安全事件分级、响应流程与数据泄露通知义务。"
            href={`${REPO}/blob/main/docs/legal/INCIDENT_RESPONSE.md`}
            kind="action"
            title="事件响应与泄露通知"
          />
          <SettingsRow
            description="安全模型、威胁边界、已知限制与漏洞报告方式。"
            href={`${REPO}/blob/main/SECURITY.md`}
            kind="action"
            title="安全模型与漏洞报告"
          />
          <SettingsRow
            description="默认保留策略、账号导出与删除行为。"
            href={`${REPO}/blob/main/docs/data-retention.md`}
            kind="action"
            title="数据保留与账号删除"
          />
        </PageSection>

        <PageSection
          description="服务条款、隐私政策、数据处理协议与退款政策。"
          id="help-legal"
          settingItem="help.legal"
          title="法律与隐私"
        >
          <SettingsRow
            description="使用 ChisaBot 的服务条款。"
            href={`${REPO}/blob/main/docs/legal/TERMS.md`}
            kind="action"
            title="服务条款"
          />
          <SettingsRow
            description="我们收集哪些数据、如何使用与保留。"
            href={`${REPO}/blob/main/docs/legal/PRIVACY.md`}
            kind="action"
            title="隐私政策"
          />
          <SettingsRow
            description="面向企业客户的数据处理协议模板。"
            href={`${REPO}/blob/main/docs/legal/DPA.md`}
            kind="action"
            title="数据处理协议（DPA）"
          />
          <SettingsRow
            description="Cookie 与本地存储的使用说明。"
            href={`${REPO}/blob/main/docs/legal/COOKIE.md`}
            kind="action"
            title="Cookie 政策"
          />
          <SettingsRow
            description="付费订阅的退款与取消规则。"
            href={`${REPO}/blob/main/docs/legal/REFUND.md`}
            kind="action"
            title="退款政策"
          />
          <SettingsRow
            description="桌面端、移动端与浏览器扩展的最终用户许可协议。"
            href={`${REPO}/blob/main/docs/legal/EULA.md`}
            kind="action"
            title="最终用户许可协议（EULA）"
          />
        </PageSection>

        <PageSection
          description="ChisaBot 基于 MIT 许可开源，并包含第三方开源组件。"
          id="help-licenses"
          settingItem="help.licenses"
          title="开源许可"
        >
          <SettingsRow
            description="MIT License，Copyright (c) ChisaBot contributors。"
            href={`${REPO}/blob/main/LICENSE`}
            kind="action"
            title="ChisaBot 主许可"
          />
          <SettingsRow
            description="完整第三方组件、源码来源与许可证文本。"
            href={`${REPO}/blob/main/docs/THIRD_PARTY_NOTICES.md`}
            kind="action"
            title="第三方开源组件声明"
          />
          <SettingsRow
            description="平台分发包中的 LibreOffice（MPL-2.0）、DSH 预发布依赖与源码获取方式。"
            href={`${REPO}/blob/main/docs/platform-licensing.md`}
            kind="action"
            title="平台分发许可"
          />
          <div className="px-4 py-3 text-sm text-muted-foreground">
            <p className="mb-2 font-medium text-foreground">主要第三方组件</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>React、TanStack Router / Query、Vite：MIT</li>
              <li>Hono、Drizzle ORM、Zod：MIT / Apache-2.0</li>
              <li>Playwright / Chromium：Apache-2.0 / BSD-3-Clause</li>
              <li>Electron：MIT；Chromium：BSD-3-Clause</li>
              <li>LibreOffice 与 @deepseek-ai/libreoffice-kit：MPL-2.0</li>
              <li>
                @deepseek-ai/dsh*：以发布包内声明为准（当前 0.2.2-rc.1 预发布）
              </li>
              <li>Sora 字体：SIL Open Font License 1.1</li>
            </ul>
          </div>
        </PageSection>

        <PageSection
          description="查看当前版本、更新记录与账号数据管理。"
          id="help-about"
          settingItem="help.about"
          title="关于 ChisaBot"
        >
          <SettingsRow
            description="查看客户端与服务端版本、检查更新。"
            kind="action"
            linkProps={{ to: "/settings/updates" }}
            title="版本与更新"
          />
          <SettingsRow
            description="导出或删除你的账号数据。"
            kind="action"
            linkProps={{ to: "/settings/account" }}
            title="账号与数据"
          />
          <SettingsRow
            description="查看各版本变更记录。"
            href={`${REPO}/blob/main/CHANGELOG.md`}
            kind="action"
            title="更新日志"
          />
        </PageSection>
      </PageRows>
    </PageShell>
  );
}

/**
 * The China-app connection directory — the whole awesome-china-mcp index (CC0),
 * as browsable data rather than as admissible connectors.
 *
 * WHY A SEPARATE FILE FROM `catalogue.ts`. The catalogue is a reviewed source
 * contract: every host in it is one this deployment may hand a credential to,
 * and the list is deliberately short. This directory is the superset — every
 * service a person might ask about, with an honest answer about HOW to reach
 * it rather than a blanket "unavailable". Promotion is one-directional: an
 * entry here earns a catalogue row only when the vendor publishes an official
 * remote MCP endpoint over Streamable HTTP with a credential model this
 * deployment honours, and `catalogueKey` on the entry marks which ones did.
 *
 * `connect` describes the pathway, so the answer is never "no":
 *
 * - `remote` — a hosted endpoint exists. When `catalogueKey` is set the admin
 *   adds it in one click from its own page; otherwise the address is for the
 *   custom-MCP dialog, and `auth` says why it may still not fit (query-string
 *   keys this build cannot place, OAuth, a personal token, a login session).
 * - `stdio` — an npm/uvx/GitHub package. The pathway is the paired-PC bridge:
 *   `device_mcp_call` runs the command on the person's own computer, which is
 *   also where community servers that hold account sessions belong — the
 *   session stays on the person's machine and the deployment stores nothing.
 * - `link` — official API / Agent Skill / hosted marketplace / registry. No
 *   MCP server to connect; `docsUrl` is the pathway itself.
 */

import { DIRECTORY_PART_A1 } from "./directory-data-a1";
import { DIRECTORY_PART_A2 } from "./directory-data-a2";
import { DIRECTORY_PART_B } from "./directory-data-b";
import type { DirectoryEntry } from "./directory-types";

export type {
  DirectoryCategory,
  DirectoryConnect,
  DirectoryEntry,
} from "./directory-types";

export const CHINA_DIRECTORY: readonly DirectoryEntry[] = Object.freeze([
  ...DIRECTORY_PART_A1,
  ...DIRECTORY_PART_A2,
  ...DIRECTORY_PART_B,
]);

/**
 * The lines a Bot hands a person asking "how do I connect this", by pathway kind.
 *
 * Written as instructions rather than a status report, because that is what the
 * tool exists to produce — the same text `connect_service` composes and the
 * directory page paraphrases. One line per step/option, prefixed by the caller.
 */
export function pathwayLines(entry: DirectoryEntry): readonly string[] {
  switch (entry.connect.kind) {
    case "remote":
      return entry.catalogueKey
        ? [
            `官方 remote MCP，已收录进本部署的连接器目录——管理员在 设置 → 插件 → 探索插件 里一键添加${entry.connect.auth !== "无需凭证" ? `并粘贴凭据（${entry.connect.auth}）` : ""}；也可以直接说「开启 ${entry.title.replace(/（.*）/u, "")}」。`,
          ]
        : [
            `官方/托管 remote MCP 端点：${entry.connect.url}（${entry.connect.auth}）。`,
            "管理员可在 设置 → 插件 → 添加自定义 MCP 填入该地址；若地址本身携带凭证参数或需 OAuth/个人 token，先看备注——本部署可能暂不支持该凭据形态。",
          ];
    case "stdio":
      return [
        `${entry.official ? "官方" : "社区"} stdio MCP 包。两条路：`,
        `1) 你已配对的电脑——我可以直接调 device_mcp_call 在你电脑上拉起${entry.connect.command ? ` \`${entry.connect.command}\`` : "（命令按仓库 README，通常是 npx/uvx）"}${entry.connect.env?.length ? `，需要环境变量 ${entry.connect.env.join("、")}` : ""}；先在 设置 → 设备 配对并允许「命令行」能力。`,
        `2) 你自己的客户端——把仓库里的 MCP 配置加进 Cherry Studio / Cursor / Claude Desktop。仓库：${entry.connect.repoUrl ?? entry.docsUrl}`,
      ];
    case "link":
      return [
        `该服务目前没有可用 MCP Server（官方提供的是 API / Skill / 托管市场）。文档入口：${entry.docsUrl}。`,
        "需要它时可以让我联网查接入细节；等官方出了 MCP 再从目录添加。",
      ];
  }
}

import {
  compileSpecStream,
  defineCatalog,
  type Spec,
  validateSpec,
} from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { z } from "zod";
import { updateSettingParamsSchema } from "./setting-keys";
import { isSafeRenderImageSrc, normaliseTone, TONES, type Tone } from "./utils";

export {
  SETTING_DEFINITIONS,
  SETTING_KEYS,
  type SettingKey,
  updateSettingParamsSchema,
} from "./setting-keys";

export { isSafeRenderImageSrc, normaliseTone, TONES, type Tone };

/**
 * 生成式界面（json-render）的组件目录，服务器与浏览器共用一份。
 *
 * 服务器用它生成提示词（`catalog.prompt()`）并在 `render_ui` 工具里校验机器人给出的规范；浏览器用同一份
 * 目录注册组件实现（app/src/lib/conversations/json-render）。两边读同一个文件，所以「模型被告知能用什么」和
 * 「界面实际能画什么」不会漂移。
 *
 * 开关为 DeploymentConfig.generativeUi
 * （CHISABOT_GENERATIVE_UI），关掉时既不给工具，也不注册渲染器。
 */

export const RENDER_UI_TOOL = "render_ui";

/**
 * 语义色。写成宽松的字符串而不是枚举：模型常写 good / bad / brand / info，枚举会让整个元素被跳过；
 * 浏览器用 normaliseTone 归一（good → success、bad → danger、brand → accent……），不认识的当 default。
 */
const tone = z
  .string()
  .max(16)
  .nullish()
  .describe(
    "语义色：default / accent（品牌蓝）/ info / success（好、涨）/ warn / danger（坏、跌），默认 default",
  );

/** 每一项（行、磁贴、链接）都可以带一个点击动作；三选一，优先 href。 */
const itemActions = {
  href: z
    .string()
    .max(2000)
    .nullish()
    .describe("点击在新标签页打开的 http(s) 链接（会显示 ↗）"),
  ask: z
    .string()
    .max(500)
    .nullish()
    .describe("点击后以用户身份发给你的一句话（例如「展开讲讲这条新闻」）"),
  copy: z.string().max(2000).nullish().describe("点击复制到剪贴板的文字"),
};

/** 图标名（Tabler 图标的子集），不认识的名字不画图标。 */
export const ICON_NAMES = [
  "trending-up",
  "trending-down",
  "chart-line",
  "chart-bar",
  "chart-pie",
  "activity",
  "gauge",
  "coin",
  "currency-dollar",
  "currency-yuan",
  "currency-bitcoin",
  "wallet",
  "building-bank",
  "receipt",
  "sun",
  "moon",
  "cloud",
  "cloud-rain",
  "cloud-storm",
  "snowflake",
  "wind",
  "droplet",
  "temperature",
  "umbrella",
  "sunrise",
  "sunset",
  "mist",
  "server",
  "cpu",
  "database",
  "cloud-computing",
  "wifi",
  "bolt",
  "battery",
  "device-desktop",
  "terminal",
  "code",
  "bug",
  "shield",
  "lock",
  "key",
  "brand-github",
  "git-fork",
  "git-pull-request",
  "git-commit",
  "star",
  "eye",
  "users",
  "user",
  "heart",
  "message",
  "mail",
  "bell",
  "news",
  "article",
  "link",
  "world",
  "rss",
  "book",
  "bookmark",
  "photo",
  "video",
  "music",
  "microphone",
  "clock",
  "calendar",
  "hourglass",
  "alarm",
  "timeline",
  "flag",
  "trophy",
  "target",
  "rocket",
  "flame",
  "sparkles",
  "map-pin",
  "plane",
  "car",
  "train",
  "bike",
  "walk",
  "home",
  "building",
  "package",
  "truck",
  "shopping-cart",
  "tag",
  "check",
  "x",
  "alert-triangle",
  "info-circle",
  "circle-check",
  "circle-x",
  "help",
  "refresh",
  "download",
  "upload",
  "external-link",
  "copy",
  "settings",
  "search",
  "list",
  "filter",
] as const;
const icon = z
  .string()
  .max(40)
  .nullish()
  .describe(`图标名，可选：${ICON_NAMES.join(" ")}`);

/** 数列：数字（或能读成数字的字符串，如 "81,272"）；null 表示这一点缺数据。 */
const numbers = z
  .array(z.union([z.number(), z.string().max(24), z.null()]))
  .max(400);
const gap = z.enum(["sm", "md", "lg"]).nullish().describe("间距，默认 md");

/** 单元格只接受纯文本 / 数字，不接受 HTML。 */
const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const saveSecretParamsSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  intent: z.enum(["save", "cancel"]).optional(),
});

export const jsonRenderCatalog = defineCatalog(schema, {
  components: {
    Card: {
      props: z.object({
        title: z.string().nullish(),
        description: z.string().nullish(),
        tone,
        icon,
      }),
      slots: ["default"],
      description:
        "磨砂玻璃卡片，界面的最外层通常用它。title 为卡片标题，description 为一句说明。",
    },
    Stack: {
      props: z.object({
        direction: z.enum(["vertical", "horizontal"]).nullish(),
        gap,
        align: z.enum(["start", "center", "end", "stretch"]).nullish(),
        justify: z.enum(["start", "center", "end", "between"]).nullish(),
        wrap: z.boolean().nullish(),
      }),
      slots: ["default"],
      description: "纵向（默认）或横向排列子元素。按钮组用 horizontal。",
    },
    Grid: {
      props: z.object({
        columns: z
          .number()
          .int()
          .min(1)
          .max(4)
          .nullish()
          .describe("列数 1–4，默认 2；窄屏自动变成一列"),
        gap,
      }),
      slots: ["default"],
      description: "等宽多列网格，适合放多个 Metric 或小卡片。",
    },
    Heading: {
      props: z.object({
        text: z.string(),
        level: z
          .number()
          .int()
          .min(1)
          .max(3)
          .nullish()
          .describe("1 最大，默认 2"),
        icon,
      }),
      slots: [],
      description: "标题文字。",
    },
    Text: {
      props: z.object({
        text: z.string(),
        tone: z
          .enum(["default", "muted", "success", "warn", "danger"])
          .nullish(),
        size: z.enum(["sm", "md"]).nullish(),
        weight: z.enum(["normal", "medium", "bold"]).nullish(),
      }),
      slots: [],
      description: "一段纯文本（不支持 Markdown / HTML），换行用 \\n。",
    },
    Metric: {
      props: z.object({
        label: z.string(),
        value: z.union([z.string(), z.number()]),
        delta: z.string().nullish().describe("对比说明，例如 “较昨日 +12%”"),
        trend: z.enum(["up", "down", "flat"]).nullish(),
        tone,
        icon,
        variant: z
          .enum(["plain", "tinted"])
          .nullish()
          .describe(
            "tinted = 按 tone 着色的磁贴（带图标、渐变底），plain = 平铺数字（默认）",
          ),
        spark: numbers
          .nullish()
          .describe(
            "可选，最近一段的数列（如 24 小时价格），画成数字下方的迷你走势线",
          ),
        caption: z
          .string()
          .nullish()
          .describe("数字下面一行很短的补充，如「体感 29°」"),
        ...itemActions,
      }),
      slots: [],
      description:
        '统计磁贴：label + 大数字 value（数字 + 单位）+ 可选 delta（配 trend up/down，显示 ▲▼ 着色胶囊）+ 可选 spark（数字数组，画成迷你走势线）+ icon。variant "tinted" = 按 tone 着色的渐变磁贴，用于 2–4 个并排的关键数。刷新时数字会平滑滚动到新值并闪一下。',
    },
    Table: {
      props: z.object({
        columns: z
          .array(
            z.object({
              key: z.string(),
              label: z.string(),
              align: z.enum(["left", "right", "center"]).nullish(),
            }),
          )
          .min(1),
        rows: z.array(z.record(z.string(), cell)),
        caption: z.string().nullish(),
      }),
      slots: [],
      description:
        "数据表格。rows 每一项是 { 列 key: 文本或数字 }。行数多于 20 时只放最重要的。",
    },
    List: {
      props: z.object({
        items: z.array(
          z.object({
            title: z.string(),
            description: z.string().nullish(),
            meta: z.string().nullish().describe("右侧的短信息，例如时间、数量"),
            image: z
              .string()
              .nullish()
              .describe(
                "左侧缩略图，真实的 https 图片地址（新闻配图、商品图）",
              ),
            icon,
            tone,
            badge: z
              .string()
              .nullish()
              .describe("标题后的小标签，如「新」「热」"),
            time: z
              .string()
              .nullish()
              .describe(
                "ISO 时间（2026-10-13T08:00:00+08:00），显示成会自己走的「3 分钟前」",
              ),
            ...itemActions,
          }),
        ),
        ordered: z.boolean().nullish(),
      }),
      slots: [],
      description:
        "列表行：可选缩略图 / 图标 + 标题 + 说明 + 右侧元信息。每一行可带 href（新标签页打开，显示 ↗）、ask 或 copy，整行可点。新闻、搜索结果、待办都用它。",
    },
    Badge: {
      props: z.object({
        text: z.string(),
        tone,
        icon,
        dot: z.boolean().nullish().describe("前面加一个状态圆点"),
        pulse: z
          .boolean()
          .nullish()
          .describe("圆点呼吸闪烁（表示「正在进行 / 在线」）"),
        ...itemActions,
      }),
      slots: [],
      description:
        "胶囊徽标 / 标签 / 链接胶囊（带 href 时可点）。多个放进 horizontal Stack。",
    },
    Button: {
      props: z.object({
        label: z.string(),
        variant: z.enum(["primary", "secondary", "ghost", "danger"]).nullish(),
        disabled: z.boolean().nullish(),
        choice: z
          .boolean()
          .nullish()
          .describe(
            "true = 互斥选项（配合 ask）：同一张界面里所有 choice 按钮只能选一个，选完其余变灰",
          ),
        icon,
        feedback: z
          .union([
            z.enum(["save", "submit", "send", "create", "test"]),
            z.object({
              pending: z.string().max(20),
              success: z.string().max(30),
              error: z.string().max(30),
            }),
          ])
          .nullish()
          .describe("点击受控动作按钮时的原地 pending/success/error 反馈文案"),
        ...itemActions,
      }),
      slots: [],
      description:
        "胶囊按钮。最简单是写 href（打开链接）/ ask（替用户发一句话）/ copy（复制）；也可用 on.press 绑定 update_setting、open_link、copy_text 或内置的 setState。绑了 update_setting 等受控动作的按钮禁止同时写 ask。",
    },
    Input: {
      props: z.object({
        label: z.string(),
        value: z
          .union([z.string(), z.number()])
          .nullish()
          .describe(
            '普通输入用 { "$bindState": "/form/xxx" } 双向绑定；secret/password 输入禁止传 value',
          ),
        placeholder: z.string().nullish(),
        type: z
          .enum(["text", "number", "email", "date", "time", "url", "password"])
          .nullish(),
        secret: z
          .boolean()
          .nullish()
          .describe(
            "仅系统凭据模板：true 时使用密码遮罩、非受控输入，值绝不写入 state",
          ),
        fieldId: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
          .nullish()
          .describe("secret 输入的字段标识，与凭据请求 fields[].name 对应"),
        multiline: z.boolean().nullish().describe("true 时为多行文本框"),
        helper: z.string().nullish(),
      }),
      slots: [],
      description:
        "表单输入框。普通输入 value 用 $bindState 绑定到非敏感 state 路径；secret/password 仅由系统凭据模板使用。",
    },
    Select: {
      props: z.object({
        label: z.string(),
        value: z.string().nullish().describe("用 $bindState 绑定"),
        options: z.array(
          z.union([
            z.string(),
            z.object({ label: z.string(), value: z.string() }),
          ]),
        ),
        placeholder: z.string().nullish(),
      }),
      slots: [],
      description: "下拉选择。value 用 $bindState 绑定。",
    },
    Checkbox: {
      props: z.object({
        label: z.string(),
        checked: z.boolean().nullish().describe("用 $bindState 绑定"),
        description: z.string().nullish(),
      }),
      slots: [],
      description: "勾选框。checked 用 $bindState 绑定。",
    },
    Alert: {
      props: z.object({
        title: z.string().nullish(),
        message: z.string(),
        tone: z
          .string()
          .max(16)
          .nullish()
          .describe("info（默认）/ success / warn / danger"),
        icon,
        actionLabel: z
          .string()
          .nullish()
          .describe("右侧小按钮的文字（配合 href / ask）"),
        ...itemActions,
      }),
      slots: [],
      description:
        "提示条 / 标注：信息 / 成功 / 警告 / 错误，渐变底色 + 图标，可带一个动作。",
    },
    Progress: {
      props: z.object({
        value: z.number().min(0).max(100),
        label: z.string().nullish(),
        tone,
        valueText: z
          .string()
          .nullish()
          .describe("右侧显示的文字，默认是百分比（例如写「3/5」）"),
      }),
      slots: [],
      description: "进度条，value 为 0–100。",
    },
    Image: {
      props: z.object({
        src: z
          .string()
          .describe(
            "必须是 https:// 开头的图片地址，或本站 /api/chat-files/ 图片路径",
          ),
        alt: z.string(),
        caption: z.string().nullish(),
        aspect: z.enum(["16:9", "4:3", "1:1", "auto"]).nullish(),
        href: itemActions.href,
      }),
      slots: [],
      description:
        "图片。只用你确实拿到的真实 https 图片地址或 /api/chat-files/ 路径，不要编造链接。",
    },
    Separator: {
      props: z.object({
        label: z.string().nullish().describe("可选，线中间的小字"),
      }),
      slots: [],
      description: "1px 分隔线，可带中间小字（「今天」「更早」）。",
    },
    Sparkline: {
      props: z.object({
        data: numbers.describe("按时间先后的数列，至少 2 个点"),
        tone,
        label: z.string().nullish(),
        value: z
          .union([z.string(), z.number()])
          .nullish()
          .describe("右侧显示的当前值"),
        height: z
          .number()
          .int()
          .min(16)
          .max(80)
          .nullish()
          .describe("高度 px，默认 32"),
      }),
      slots: [],
      description:
        "迷你走势线（渐变填充），一行：可选 label + 线（data 数列）+ 当前 value。tone 不写时按首尾涨跌自动绿 / 红。",
    },
    Chart: {
      props: z.object({
        kind: z.enum(["line", "area", "bar"]).nullish().describe("默认 area"),
        labels: z
          .array(z.string())
          .max(400)
          .nullish()
          .describe("横轴标签，与数据一一对应（如 10/09、10/10…）"),
        data: numbers.nullish().describe("单条数据；多条用 series"),
        series: z
          .array(z.object({ name: z.string(), data: numbers, tone }))
          .max(3)
          .nullish()
          .describe("最多 3 条数据，每条 { name, data, tone }"),
        unit: z
          .string()
          .nullish()
          .describe("数值单位，悬停提示里显示，如 $、℃、%"),
        height: z
          .number()
          .int()
          .min(60)
          .max(320)
          .nullish()
          .describe("高度 px，默认 140"),
        tone,
        caption: z.string().nullish(),
      }),
      slots: [],
      description:
        "折线 / 面积 / 柱状图（SVG，渐变填充，鼠标悬停或手指按住显示数值）。用于价格走势、气温、流量等。数据点 ≤ 60 个最好。",
    },
    Ring: {
      props: z.object({
        value: z
          .number()
          .min(0)
          .max(100)
          .nullish()
          .describe("单值进度环 0–100"),
        segments: z
          .array(
            z.object({ label: z.string(), value: z.number().min(0), tone }),
          )
          .max(6)
          .nullish()
          .describe("甜甜圈图：几段占比（按 value 比例），不写 value 时用"),
        label: z.string().nullish(),
        center: z.string().nullish().describe("圆心的大字，默认是百分比"),
        caption: z.string().nullish(),
        tone,
        size: z.enum(["sm", "md", "lg"]).nullish(),
      }),
      slots: [],
      description:
        "环形进度（value 0–100）或甜甜圈图（segments: [{label, value, tone}]，按比例，带图例）。CPU、磁盘、预算、占比。center 是圆心大字。",
    },
    Gauge: {
      props: z.object({
        value: z.number(),
        min: z.number().nullish(),
        max: z.number().nullish().describe("默认 100"),
        label: z.string().nullish(),
        unit: z.string().nullish(),
        tone,
        warnAt: z.number().nullish().describe("到这个值变黄"),
        dangerAt: z.number().nullish().describe("到这个值变红"),
      }),
      slots: [],
      description: "半圆仪表：空气质量、负载、速度等有上下限的单个数值。",
    },
    HeatStrip: {
      props: z.object({
        values: numbers.describe(
          "每一格的数值（如每天的提交数 / 每小时是否正常 1/0）",
        ),
        labels: z
          .array(z.string())
          .max(400)
          .nullish()
          .describe("每一格的说明（悬停显示），与 values 对应"),
        rows: z
          .number()
          .int()
          .min(1)
          .max(7)
          .nullish()
          .describe(
            "1 = 一条（默认，如在线率），7 = 日历格（按周排列，如 GitHub 贡献）",
          ),
        tone,
        label: z.string().nullish(),
        caption: z.string().nullish().describe("右侧短说明，如「99.9% 在线」"),
      }),
      slots: [],
      description:
        "热力条 / 日历点：一串小方格按数值深浅着色。rows 1 = 一条（在线率，1 正常 0 故障），rows 7 = 按周排的日历格（GitHub 贡献）。caption 写右侧短结论。",
    },
    Hero: {
      props: z.object({
        title: z.string(),
        subtitle: z.string().nullish(),
        eyebrow: z
          .string()
          .nullish()
          .describe("标题上方的小字，如「今日头条」「香港 · 现在」"),
        image: z
          .string()
          .nullish()
          .describe("真实的 https 封面图；没有就用 tone 渐变"),
        icon,
        tone,
        value: z
          .union([z.string(), z.number()])
          .nullish()
          .describe("可选，大号数字（如气温 26℃）"),
        ...itemActions,
      }),
      slots: [],
      description:
        "封面横幅：封面图（或语义色渐变）+ 渐变遮罩 + 标题 / 副标题 / 可选大数字，可点击打开链接。一张界面最多一个。",
    },
    Avatar: {
      props: z.object({
        name: z.string(),
        src: z
          .string()
          .nullish()
          .describe("真实的 https 头像 / logo 地址；没有就显示名字首字"),
        subtitle: z.string().nullish(),
        size: z.enum(["sm", "md", "lg"]).nullish(),
        shape: z
          .enum(["circle", "square"])
          .nullish()
          .describe("人用 circle，组织 / 项目 logo 用 square"),
        status: tone.describe(
          "右下角状态点颜色（success 在线、warn 忙、danger 离线）",
        ),
        ...itemActions,
      }),
      slots: [],
      description:
        "头像 / logo + 名字 + 一行副标题（身份行）。src 是真实 https 头像（没有就显示首字），人用 shape circle、组织 / 仓库用 square；status 是右下角状态点的 tone。",
    },
    Link: {
      props: z.object({
        url: z.string().describe("http(s) 链接"),
        title: z.string(),
        description: z.string().nullish(),
        image: z.string().nullish().describe("可选缩略图（https）"),
        meta: z.string().nullish().describe("如「2 小时前」「GitHub」"),
      }),
      slots: [],
      description:
        "链接卡：网站图标 + 域名 + 标题 + 可选摘要 / 缩略图，点击在新标签页打开（↗）。",
    },
    Icon: {
      props: z.object({
        name: z
          .string()
          .max(40)
          .describe(`图标名：${ICON_NAMES.join(" ")}`),
        tone,
        size: z.enum(["sm", "md", "lg"]).nullish(),
        label: z.string().nullish(),
      }),
      slots: [],
      description: "带语义色底的图标块，可带一个短标签。",
    },
    Status: {
      props: z.object({
        label: z.string(),
        tone: tone.describe(
          "success 正常 / warn 降级 / danger 故障 / default 未知",
        ),
        detail: z.string().nullish().describe("右侧短信息，如「200 · 85ms」"),
        pulse: z
          .boolean()
          .nullish()
          .describe("圆点呼吸（正常运行中 / 正在进行）"),
        ...itemActions,
      }),
      slots: [],
      description:
        "状态行：彩色状态圆点（可呼吸）+ 名称 + 右侧细节。服务、设备、订单状态。",
    },
    Delta: {
      props: z.object({
        value: z
          .union([z.string(), z.number()])
          .describe("变化量，如 +3.2% 或 -120"),
        trend: z
          .enum(["up", "down", "flat"])
          .nullish()
          .describe("不写时按正负号判断"),
        invert: z
          .boolean()
          .nullish()
          .describe("true = 涨是坏事（如延迟、价格对买家），颜色反过来"),
        label: z.string().nullish().describe("如「24h」「较昨日」"),
      }),
      slots: [],
      description: "涨跌小胶囊：▲ 绿 / ▼ 红（invert 反转）。",
    },
    Tabs: {
      props: z.object({
        tabs: z
          .array(z.string())
          .min(1)
          .max(6)
          .describe("每个标签的文字；children 按顺序一个标签一个"),
        variant: z
          .enum(["tabs", "segmented"])
          .nullish()
          .describe("segmented = 分段开关（默认），tabs = 下划线标签"),
      }),
      slots: ["default"],
      description:
        "标签页 / 分段切换：一次显示一个子元素（children 与 tabs 一一对应）。用来在同一块地方切换「今天 / 本周」「价格 / 成交量」。",
    },
    Products: {
      props: z.object({
        items: z
          .array(
            z.object({
              name: z.string().describe("商品 / 地点名，短"),
              price: z
                .string()
                .nullish()
                .describe(
                  "现价，带货币，如「¥1,899」「约 ¥1,500 起」；没查到就不写",
                ),
              note: z.string().nullish().describe("一句卖点 / 理由，≤ 20 字"),
              badge: z
                .string()
                .nullish()
                .describe("可选角标：首选 / 最划算 / 降噪最强"),
              url: z
                .string()
                .nullish()
                .describe(
                  "商品自己的页面（官网 / 店铺页）http(s)；没有 image 时用这个网页上的图",
                ),
              image: z
                .string()
                .nullish()
                .describe(
                  "商品图 https，只用工具结果里真实出现过的地址；不写就从 url 那个网页取图",
                ),
              source: z
                .string()
                .nullish()
                .describe("价格来源站点，如「京东」「官网」"),
            }),
          )
          .min(1)
          .max(8),
        columns: z
          .number()
          .int()
          .min(2)
          .max(4)
          .nullish()
          .describe("列数，默认 3（2 个商品时 2）；窄屏 2 列"),
      }),
      slots: [],
      description:
        "带图的商品 / 地点卡片网格：每张 = 图 + 名字 + 价格 + 一句卖点 + 角标，整张点开商品页。图由服务器从 image 或商品页转存，不直连第三方。推荐商品、比价、餐厅 / 酒店 / 景点推荐用它。",
    },
    Carousel: {
      props: z.object({
        itemWidth: z
          .enum(["sm", "md", "lg"])
          .nullish()
          .describe("每一项宽度，默认 md"),
      }),
      slots: ["default"],
      description:
        "横向滑动列表（可拖动 / 滚动，吸附对齐）：适合 4 个以上的 Metric / Hero 卡片；展示 2–4 张图片或 1–3 个链接请直接写在正文里让界面画成扇形牌组。",
    },
    Timeline: {
      props: z.object({
        items: z
          .array(
            z.object({
              title: z.string(),
              time: z
                .string()
                .nullish()
                .describe("时间文字（10/13 09:00）或 ISO 时间"),
              description: z.string().nullish(),
              tone,
              icon,
              ...itemActions,
            }),
          )
          .max(20),
      }),
      slots: [],
      description:
        "时间线：竖线 + 节点 + 标题 / 时间 / 说明。行程、发布记录、快递轨迹、事件进展。",
    },
    KeyValue: {
      props: z.object({
        items: z
          .array(
            z.object({
              label: z.string(),
              value: z.union([z.string(), z.number()]),
              tone,
              icon,
              mono: z
                .boolean()
                .nullish()
                .describe("等宽字体（IP、哈希、版本号）"),
              ...itemActions,
            }),
          )
          .max(24),
        columns: z
          .number()
          .int()
          .min(1)
          .max(2)
          .nullish()
          .describe("1 或 2 列，默认 1"),
      }),
      slots: [],
      description:
        "键值清单：左标签、右数值（可着色、可复制、可点链接）。规格、配置、服务器信息。",
    },
    Accordion: {
      props: z.object({
        title: z.string(),
        summary: z.string().nullish().describe("收起时标题右侧的短摘要"),
        open: z.boolean().nullish().describe("默认展开"),
        icon,
      }),
      slots: ["default"],
      description: "可折叠的小节：点标题展开 / 收起 children。放次要细节。",
    },
    Countdown: {
      props: z.object({
        target: z
          .string()
          .describe("目标时间，ISO 格式带时区，如 2026-10-25T09:00:00+08:00"),
        label: z.string().nullish(),
        doneText: z
          .string()
          .nullish()
          .describe("到点后显示的文字，默认「已到时间」"),
        showSeconds: z
          .boolean()
          .nullish()
          .describe("显示秒（默认：不足 1 天时显示）"),
        caption: z.string().nullish(),
      }),
      slots: [],
      description: "倒计时：在浏览器里每秒走动（天 时 分 秒），不需要刷新。",
    },
    Clock: {
      props: z.object({
        timezone: z
          .string()
          .nullish()
          .describe(
            "IANA 时区，如 Asia/Shanghai、America/New_York；默认用户本地",
          ),
        label: z.string().nullish().describe("如「纽约」"),
        showSeconds: z.boolean().nullish(),
        showDate: z.boolean().nullish(),
      }),
      slots: [],
      description: "会走的时钟（浏览器本地计时）。世界时钟用 Grid 放几个。",
    },
    RelativeTime: {
      props: z.object({
        time: z.string().describe("ISO 时间"),
        prefix: z.string().nullish().describe("前缀，如「更新于」「发布于」"),
      }),
      slots: [],
      description:
        "会自己更新的相对时间（「3 分钟前」「2 小时后」），一行淡色小字。",
    },
  },
  actions: {
    send_message: {
      params: z.strictObject({
        text: z
          .string()
          .min(1)
          .max(2000)
          .describe(
            "要发给机器人的固定纯文字字面量（严禁绑定 state，严禁包含密钥或表单值）",
          ),
      }),
      description:
        "仅在需要把一句固定意图（如『确认选方案 A』）作为用户消息发给模型时使用。保存设置用 update_setting；绝不用来保存密钥或提交表单。",
    },
    update_setting: {
      params: updateSettingParamsSchema,
      description:
        "保存一项白名单偏好设置并立即回读生效（直调设置接口，不发聊天消息、不触发模型回合）。value 为非敏感字符串或布尔值，可用 $bindState 绑定普通控件。",
    },
    save_secret: {
      params: saveSecretParamsSchema,
      description:
        "系统凭据模板专用：把当前卡片的非受控密码输入直接提交加密保存并唤醒挂起任务，或取消请求。",
    },
    open_link: {
      params: z.object({ url: z.string().describe("http(s) 链接") }),
      description: "在新标签页打开一个 http(s) 链接。",
    },
    copy_text: {
      params: z.object({ text: z.string().describe("要复制的文字") }),
      description:
        "把一段文字复制到用户的剪贴板（按钮上会短暂显示「已复制」）。",
    },
    refresh_panel: {
      params: z.object({}),
      description:
        "只在右栏面板里有效：让这张面板立刻重新取数据。对话里的界面不要用。",
    },
  },
});

export type JsonRenderComponentName =
  keyof typeof jsonRenderCatalog.data.components;

const COMPACT_UI_PROMPT = [
  `【最高优先级·强制生成式 UI】凡需要用户提供配置、切换设置、选模型/识图模型或补密钥才能继续，必须优先调用 ${RENDER_UI_TOOL} 在当前对话内展示对应设置项当场解决，严禁在正文让用户自己去「设置 → …」等路径手动操作；普通问答、1–3 个链接或 2–4 张图直接正文作答。`,
  "【密钥边界】API Key、令牌、密码等密钥一律交给系统凭据模板（vault_request_secret 安全卡）处理；严禁自己用 render_ui 画密码/密钥输入框或用 send_message 收密钥，也严禁让用户把密钥发进聊天。",
  "【设置原地生效】普通偏好用 update_setting({settingKey,value})，直调设置接口并回读确认，不发聊天、不触发模型回合。白名单 settingKey 仅限：busySendMode、notificationFrequency、notificationSound、messageListEmphasis、continueUnfinishedWork、mainBotId、primaryAgentId、agentModel、visionScenarioModel（仅管理员）、composerEnabled、desktopNotificationsEnabled、notificationExcerptEnabled。",
  'update_setting 写法：普通控件在 state.form 设初值并用 $bindState 绑定；Button 的 on.press 写 {action:"update_setting",params:{settingKey:"busySendMode",value:{"$bindState":"/form/mode"}}}，配 onSuccess/onError 本地 set "/ui/status" 与 "/ui/error"，底部各用一个 Text 显示；改设置严禁再 send_message。模型 id 必须来自真实目录，不编造。',
  "边界：render_ui 只画对话内临时视图；右栏长期看板用 panel_create。调用后正文 ≤2 句，不重复界面数据或输出 JSONL/代码块；严禁编造数据、链接或图片（图片仅限真实 https:// 或 /api/chat-files/）。",
  "spec 传 JSONL（每行一个 RFC 6902 JSON Patch）或 {root,elements,state?}，禁 confirm。",
  '示例：{"op":"add","path":"/root","value":"r"}',
  "可用组件（严格用下列名；* 支持 href/ask/copy）：",
  '容器：Card(title?,description?) | Stack(direction?:"vertical"|"horizontal",gap?,align?,justify?,wrap?) | Grid(columns?:1..4,gap?) | Tabs(tabs,variant?,children数=tabs数) | Carousel(itemWidth?) | Accordion(title,summary?,open?)。',
  '基础：Heading(text,level?) | Text(text,tone?:"default"|"muted"|"success"|"warn"|"danger",size?,weight?) | Badge*(text,dot?,pulse?) | Alert*(message,title?,actionLabel?) | Separator(label?) | Icon(name,size?,label?) | Link(url,title,description?,image?,meta?) | Image(src,alt,caption?,aspect?,href?)。',
  "数据：Metric*(label,value,delta?,trend?,variant?,spark?,caption?) | Delta(value,trend?,invert?,label?) | Table(columns:[{key,label,align?}],rows,caption?) | List(items:[{title,description?,meta?,image?,badge?,time?,href?,ask?,copy?}],ordered?) | KeyValue(items:[{label,value,mono?}],columns?) | Timeline(items) | Status*(label,detail?,pulse?) | Progress(value,label?,valueText?) | Ring(value?,segments?,label?,center?,caption?,size?) | Gauge(value,min?,max?,label?,unit?,warnAt?,dangerAt?) | Sparkline(data,label?,value?,height?) | Chart(kind?,labels?,data?,series?,unit?,height?,caption?) | HeatStrip(values,labels?,rows?,label?,caption?)。",
  "展播时间：Hero*(title,subtitle?,eyebrow?,image?,value?,≤1个) | Avatar*(name,src?,subtitle?,size?,shape?,status?) | Products(items:[{name,price?,note?,badge?,url?,image?,source?}],columns?) | Countdown(target:ISO,label?,doneText?,showSeconds?) | Clock(timezone?,label?,showSeconds?,showDate?) | RelativeTime(time:ISO,prefix?)。",
  '交互：Button*(label,variant?:"primary"|"secondary"|"ghost"|"danger",disabled?,choice?,feedback?)（互斥 choice:true+ask；受控动作按钮禁带 ask） | Input(label,value:{"$bindState":"/form/x"},placeholder?,type?:"text"|"number"|"email"|"date"|"time"|"url",multiline?,helper?) | Select(label,value:{"$bindState":"/form/x"},options:[{label,value}]|string[],placeholder?) | Checkbox(label,checked:{"$bindState":"/form/x"},description?)。',
  "通用：文字用简体中文；tone：default/accent/info/success/warn/danger（整视图 ≤4 处着色）；时间用带时区 ISO。",
  "- on.press 可用 update_setting(settingKey,value)、send_message(text)（仅纯文字字面量，禁绑定 state、禁含密钥）、open_link(url)、copy_text(text)、refresh_panel（仅右栏）、setState/pushState/removeState/validateForm。",
  "- 常用 icon：trending-up sun server cpu clock calendar check x alert-triangle info-circle lock key settings link search。",
].join("\n");

/**
 * 机器人看到的 `render_ui` 说明：紧凑中文组件目录（≤ 3,500 字），配合报错时的精确路径与合法枚举自愈。
 */
export function renderUiPrompt(): string {
  return COMPACT_UI_PROMPT;
}

const DYNAMIC_KEYS = new Set([
  "$state",
  "$bindState",
  "$bindItem",
  "$item",
  "$index",
  "$cond",
  "$template",
  "$computed",
]);

/** `{ "$state": "/x" }` 之类的动态表达式在渲染时才解析，不能按静态类型校验。 */
function isDynamic(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => DYNAMIC_KEYS.has(key))
  );
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[a-z]*\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenced ? (fenced[1] ?? "") : trimmed;
}

/**
 * 把工具参数变成 Spec。接受两种写法：JSONL（json-render SpecStream，推荐，可流式）或一个完整的
 * `{ root, elements, state? }` JSON 对象（有些模型会这样给）。
 *
 * `partial` 为 true 时用于流式渲染：只编译已经完整的行，最后一行可能还没写完。
 */
export function parseRenderUiSpec(
  input: unknown,
  partial = false,
): Spec | null {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Spec;
  }
  if (typeof input !== "string") return null;
  const text = stripFence(input);
  if (!text) return null;
  if (text.startsWith("{") && !partial) {
    try {
      const whole = JSON.parse(text) as Record<string, unknown>;
      if (
        whole &&
        typeof whole === "object" &&
        "root" in whole &&
        "elements" in whole
      ) {
        return whole as unknown as Spec;
      }
    } catch {
      // 不是单个 JSON 对象，按 JSONL 处理。
    }
  }
  const lines = text.split("\n");
  // 流式时最后一行可能没写完；结束后的最后一行也可能没有换行符，但它是完整的。
  const complete = partial && !text.endsWith("\n") ? lines.slice(0, -1) : lines;
  const usable = complete.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return false;
    if (!partial) return true;
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return false;
    }
  });
  if (usable.length === 0) return null;
  try {
    const spec = compileSpecStream<Record<string, unknown>>(usable.join("\n"));
    return spec && typeof spec === "object" ? (spec as unknown as Spec) : null;
  } catch {
    return null;
  }
}

const BUILT_IN_ACTIONS = new Set([
  "setState",
  "pushState",
  "removeState",
  "validateForm",
]);

/** 只认 https 的图片类属性（封面、头像、缩略图）；不是 https 的地址在宽容处理时直接去掉这一项。 */
const IMAGE_PROPS: Record<string, string[]> = {
  Hero: ["image"],
  Avatar: ["src"],
  Link: ["image"],
};
const isHttps = (value: unknown) =>
  typeof value === "string" && /^https:\/\//i.test(value.trim());

export type RenderUiInspectOptions = {
  /** 仅系统凭据/预设模板挂载时传 true；模型 render_ui 一律默认 false。 */
  allowSystemSecretTemplate?: boolean;
};

type BindingShape = {
  action?: unknown;
  params?: unknown;
  onSuccess?: unknown;
  onError?: unknown;
};

/** 展开一个 binding 自身以及 onSuccess/onError 里的链式 { action, params } 步骤。 */
function bindingSteps(binding: unknown): BindingShape[] {
  if (!binding || typeof binding !== "object" || Array.isArray(binding))
    return [{}];
  const root = binding as BindingShape;
  const steps: BindingShape[] = [root];
  for (const chain of [root.onSuccess, root.onError]) {
    const list = Array.isArray(chain) ? chain : chain ? [chain] : [];
    for (const step of list) {
      if (
        step &&
        typeof step === "object" &&
        !Array.isArray(step) &&
        "action" in step
      ) {
        steps.push(step as BindingShape);
      }
    }
  }
  return steps;
}

function pressActionsOf(on: unknown): unknown[] {
  if (!on || typeof on !== "object" || Array.isArray(on)) return [];
  const press = (on as Record<string, unknown>).press;
  const list = Array.isArray(press) ? press : press ? [press] : [];
  return list.flatMap((binding) =>
    bindingSteps(binding).map((step) => step.action),
  );
}

function eventActionsOf(on: unknown): unknown[] {
  if (!on || typeof on !== "object" || Array.isArray(on)) return [];
  return Object.values(on as Record<string, unknown>).flatMap((value) => {
    const list = Array.isArray(value) ? value : [value];
    return list.flatMap((binding) =>
      bindingSteps(binding).map((step) => step.action),
    );
  });
}

/** `on` 里的动作：名字必须存在；按目录校验参数，并执行密钥/动态 send_message 安全铁律。 */
function actionIssues(
  key: string,
  on: unknown,
  options: RenderUiInspectOptions = {},
): string[] {
  if (on === undefined || on === null) return [];
  if (typeof on !== "object" || Array.isArray(on))
    return [
      `[INVALID_ON_OBJECT] /elements/${key}/on: 必须是 { 事件名: 动作 } 对象。`,
    ];
  const allowSecretTemplate = options.allowSystemSecretTemplate === true;
  const actions = jsonRenderCatalog.data.actions as Record<
    string,
    { params: z.ZodObject<z.ZodRawShape> }
  >;
  const validActions = [...Object.keys(actions), ...BUILT_IN_ACTIONS].join(
    " | ",
  );
  const found: string[] = [];
  for (const [event, value] of Object.entries(on as Record<string, unknown>)) {
    const rawList = Array.isArray(value) ? value : [value];
    for (const rawBinding of rawList) {
      for (const step of bindingSteps(rawBinding)) {
        const { action, params } = step;
        if (typeof action !== "string") {
          found.push(
            `[MISSING_ACTION] /elements/${key}/on/${event}/action: 缺少动作名称。合法动作: ${validActions}`,
          );
          continue;
        }
        if (BUILT_IN_ACTIONS.has(action)) continue;
        if (action === "save_secret" && !allowSecretTemplate) {
          found.push(
            `[FORBID_SAVE_SECRET] /elements/${key}/on/${event}/action: 模型视图禁止使用 save_secret，凭据收集只能由系统凭据模板发起。`,
          );
          continue;
        }
        const definition = actions[action];
        if (!definition) {
          found.push(
            `[UNKNOWN_ACTION] /elements/${key}/on/${event}/action: 未知动作 "${action}"。合法动作: ${validActions}`,
          );
          continue;
        }
        const given = (
          params && typeof params === "object" && !Array.isArray(params)
            ? params
            : {}
        ) as Record<string, unknown>;
        const pathBase = `/elements/${key}/on/${event}/params`;
        if (action === "send_message") {
          if ("includeState" in given) {
            found.push(
              `[FORBID_INCLUDE_STATE] ${pathBase}/includeState: send_message 禁止携带 includeState，禁止把表单 state 拼进聊天消息。`,
            );
          }
          if (
            given.text !== undefined &&
            (isDynamic(given.text) ||
              (typeof given.text === "object" && given.text !== null))
          ) {
            found.push(
              `[FORBID_DYNAMIC_SEND_TEXT] ${pathBase}/text: send_message.text 只能是固定纯文字字面量，不能引用 state、表单输入或模板表达式。`,
            );
          }
        }
        if (action === "update_setting" && isDynamic(given.settingKey)) {
          found.push(
            `[INVALID_ACTION_PARAM] ${pathBase}/settingKey: settingKey 必须是白名单内的固定字面量 key。`,
          );
        }
        if (
          action === "save_secret" ||
          action === "send_message" ||
          action === "update_setting"
        ) {
          for (const extra of Object.keys(given)) {
            if (extra in definition.params.shape) continue;
            if (action === "send_message" && extra === "includeState") continue;
            found.push(
              `[INVALID_ACTION_PARAM] ${pathBase}/${extra}: 动作 ${action} 不支持参数 ${extra}。`,
            );
          }
        }
        for (const [name, field] of Object.entries(definition.params.shape)) {
          if (isDynamic(given[name])) {
            if (action === "save_secret") {
              found.push(
                `[INVALID_ACTION_PARAM] ${pathBase}/${name}: save_secret 参数不能绑定动态 state。`,
              );
            }
            continue;
          }
          const parsed = (field as z.ZodType).safeParse(given[name]);
          if (!parsed.success) {
            found.push(
              `[INVALID_ACTION_PARAM] ${pathBase}/${name}: 动作 ${action} 的参数缺失或无效（${parsed.error.issues[0]?.message ?? "无效"}）。`,
            );
          }
        }
      }
    }
  }
  return found;
}

export type RenderUiValidation =
  | { ok: true; spec: Spec; elementCount: number; warnings?: string[] }
  | { ok: false; issues: string[] };

const MAX_ELEMENTS = 200;

function extractZodEnumValues(
  issue: z.core.$ZodIssue | undefined,
  fieldSchema: z.ZodType,
): string[] | null {
  if (
    issue &&
    issue.code === "invalid_value" &&
    "values" in issue &&
    Array.isArray(issue.values)
  ) {
    return issue.values.map((v) => String(v));
  }
  let current: unknown = fieldSchema;
  for (let i = 0; i < 4 && current && typeof current === "object"; i++) {
    const def = (
      current as {
        def?: { type?: string; options?: unknown; innerType?: unknown };
      }
    ).def;
    if (!def) break;
    if (def.type === "enum" && Array.isArray(def.options)) {
      return def.options.map((v) => String(v));
    }
    if (def.innerType) {
      current = def.innerType;
      continue;
    }
    break;
  }
  return null;
}

function formatPropIssue(
  key: string,
  componentType: string,
  propName: string,
  value: unknown,
  fieldSchema: z.ZodType,
  issue: z.core.$ZodIssue | undefined,
): string {
  const subPath = issue?.path.length ? `/${issue.path.join("/")}` : "";
  const fullPath = `/elements/${key}/props/${propName}${subPath}`;
  const enumValues = extractZodEnumValues(issue, fieldSchema);
  if (enumValues && enumValues.length > 0) {
    return `[INVALID_PROP_ENUM] ${fullPath}: ${componentType}.${propName} 值 ${JSON.stringify(value)} 非法。合法枚举: ${enumValues.join(" | ")}`;
  }
  if (value === undefined && !subPath) {
    return `[MISSING_REQUIRED_PROP] ${fullPath}: 缺少必填属性 ${componentType}.${propName}（${issue?.message ?? "必填"}）。`;
  }
  if (issue?.code === "too_small" || issue?.code === "too_big") {
    return `[INVALID_PROP_RANGE] ${fullPath}: ${componentType}.${propName} 超出范围（${issue.message}）。`;
  }
  return `[INVALID_PROP_TYPE] ${fullPath}: ${componentType}.${propName} 无效（${issue?.message ?? "类型不匹配"}）。`;
}

/** 结构（root / children / visible / repeat）+ 目录（组件名）+ 各组件的静态属性。 */
export function validateRenderUiSpec(
  spec: Spec | null,
  options: RenderUiInspectOptions = {},
): RenderUiValidation {
  if (!spec || typeof spec !== "object") {
    return {
      ok: false,
      issues: [
        "[INVALID_SPEC] /: spec 为空或无法解析，请按 JSONL（每行一个 RFC 6902 JSON Patch）或 {root, elements} 格式提供。",
      ],
    };
  }
  const issues: string[] = [];
  if (typeof spec.root !== "string" || !spec.root)
    issues.push("[MISSING_ROOT] /root: 缺少根节点 id。");
  const elements = (spec.elements ?? {}) as Record<string, unknown>;
  const count = Object.keys(elements).length;
  if (count === 0) issues.push("[EMPTY_ELEMENTS] /elements: 没有任何元素。");
  if (count > MAX_ELEMENTS)
    issues.push(
      `[MAX_ELEMENTS_EXCEEDED] /elements: 元素数量 ${count} 超过上限 ${MAX_ELEMENTS}。`,
    );
  if (spec.root && !(spec.root in elements))
    issues.push(
      `[ROOT_NOT_FOUND] /root: root 指向的元素 "${spec.root}" 在 /elements 中不存在。`,
    );

  const structural = validateSpec(spec);
  if (!structural.valid) {
    for (const issue of structural.issues) {
      if (issue.severity !== "error") continue;
      if (issue.code === "missing_child" || issue.code === "missing_root")
        continue;
      const code = String(issue.code ?? "STRUCTURAL_ERROR").toUpperCase();
      const target = issue.elementKey ? `/elements/${issue.elementKey}` : "/";
      issues.push(`[${code}] ${target}: ${issue.message}`);
    }
  }

  const components = jsonRenderCatalog.data.components as Record<
    string,
    { props: z.ZodObject<z.ZodRawShape> }
  >;
  const allowSecretTemplate = options.allowSystemSecretTemplate === true;
  const validComponents = jsonRenderCatalog.componentNames.join(" | ");
  const secretInputKeys: string[] = [];
  const sendMessageKeys: string[] = [];
  for (const [key, raw] of Object.entries(elements)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      issues.push(`[INVALID_ELEMENT] /elements/${key}: 元素必须是对象。`);
      continue;
    }
    const element = raw as {
      type?: unknown;
      props?: unknown;
      children?: unknown;
      on?: unknown;
    };
    const definition =
      typeof element.type === "string" ? components[element.type] : undefined;
    if (!definition) {
      issues.push(
        `[UNKNOWN_COMPONENT] /elements/${key}/type: 未知组件 "${String(element.type)}"。合法组件: ${validComponents}`,
      );
      continue;
    }
    const props = (element.props ?? {}) as Record<string, unknown>;
    if (typeof props !== "object" || Array.isArray(props)) {
      issues.push(
        `[INVALID_PROPS_OBJECT] /elements/${key}/props: props 必须是对象。`,
      );
      continue;
    }
    const shape = definition.props.shape;
    for (const [name, field] of Object.entries(shape)) {
      const value = props[name];
      if (isDynamic(value)) continue;
      const result = (field as z.ZodType).safeParse(value);
      if (!result.success) {
        issues.push(
          formatPropIssue(
            key,
            String(element.type),
            name,
            value,
            field as z.ZodType,
            result.error.issues[0],
          ),
        );
      }
    }
    if (Array.isArray(element.children)) {
      element.children.forEach((child, idx) => {
        if (typeof child !== "string" || !(child in elements)) {
          issues.push(
            `[DANGLING_CHILD] /elements/${key}/children/${idx}: 子元素 "${String(child)}" 在 /elements 中不存在。`,
          );
        }
      });
    }
    issues.push(...actionIssues(key, element.on, options));
    if (element.type === "Input") {
      const isSecretInput = props.secret === true || props.type === "password";
      if (isSecretInput) {
        secretInputKeys.push(`/elements/${key}/props`);
        if (!allowSecretTemplate) {
          issues.push(
            `[FORBID_SECRET_INPUT] /elements/${key}/props/type: 密码或 secret 输入框仅限系统凭据模板使用，模型 render_ui 禁止创建。`,
          );
        }
        if (props.value !== undefined) {
          issues.push(
            `[SECRET_INPUT_BINDING] /elements/${key}/props/value: secret/password 输入框禁止传入或绑定 value，必须使用非受控输入。`,
          );
        }
        if (props.multiline === true) {
          issues.push(
            `[SECRET_INPUT_BINDING] /elements/${key}/props/multiline: secret/password 输入框不能是多行文本框。`,
          );
        }
      }
    }
    if (element.type === "Button" && pressActionsOf(element.on).length > 0) {
      const controlled = pressActionsOf(element.on).some(
        (action) => action === "update_setting" || action === "save_secret",
      );
      if (
        controlled &&
        props.ask !== undefined &&
        props.ask !== null &&
        props.ask !== ""
      ) {
        issues.push(
          `[CONFLICT_BUTTON_ACTION] /elements/${key}/props/ask: 绑定 update_setting 或 save_secret 的按钮禁止同时写 ask。`,
        );
      }
    }
    if (eventActionsOf(element.on).includes("send_message")) {
      sendMessageKeys.push(`/elements/${key}/on`);
    }
    if (
      element.type === "Image" &&
      typeof props.src === "string" &&
      !isSafeRenderImageSrc(props.src)
    ) {
      issues.push(
        `[UNSAFE_IMAGE_SRC] /elements/${key}/props/src: 图片地址必须以 https:// 开头或为本站 /api/chat-files/ 路径。`,
      );
    }
  }

  if (secretInputKeys.length > 0 && sendMessageKeys.length > 0) {
    issues.push(
      `[FORBID_SECRET_FORM_SEND_MESSAGE] ${secretInputKeys[0]}: 含密码/secret 字段的视图禁止绑定 send_message（${sendMessageKeys[0]}）。`,
    );
  }
  if (issues.length > 0)
    return { ok: false, issues: [...new Set(issues)].slice(0, 20) };
  return { ok: true, spec, elementCount: count };
}

/**
 * 宽容处理：把「一个坏节点」限制在那个节点里，而不是整张界面都被拒绝。
 *
 * 线上数据里 render_ui 失败的调用几乎都是这几种（2026-10-11/12，FRA 库里 9 次调用 4 次被拒）：
 *   - send_message 的参数写成 `message` / `content`（目录里叫 `text`）——每个模型都这么写；
 *   - 用了目录里没有的组件（例如 Record）；
 *   - children 引用了不存在的元素（多半是那一行 JSONL 写坏了，被跳过）。
 * 以前任意一条都会让整个界面「无效，没有显示」，模型要再调一次，用户看到的是一行失败或者红色错误卡。
 *
 * 现在：参数别名改成 `text`；未知组件、属性不合法的元素、悬空的 children 引用直接跳过并记成警告；
 * 只有根元素本身不可用时才算失败。服务器和浏览器都先过这一步，所以两边画的是同一份。
 */
export type RenderUiSanitized = { spec: Spec; skipped: string[] };

const ACTION_TEXT_ALIASES = ["message", "content", "prompt", "query"] as const;

function normaliseBinding(binding: unknown): unknown {
  if (!binding || typeof binding !== "object" || Array.isArray(binding))
    return binding;
  const value = binding as { action?: unknown; params?: unknown };
  if (value.action !== "send_message") return binding;
  const params = (
    value.params && typeof value.params === "object"
      ? { ...(value.params as Record<string, unknown>) }
      : {}
  ) as Record<string, unknown>;
  if (typeof params.text !== "string" || !params.text.trim()) {
    const alias = ACTION_TEXT_ALIASES.map((key) => params[key]).find(
      (candidate): candidate is string =>
        typeof candidate === "string" && candidate.trim() !== "",
    );
    if (alias) params.text = alias;
  }
  for (const key of ACTION_TEXT_ALIASES) delete params[key];
  return { ...value, params };
}

function normaliseOn(on: unknown): unknown {
  if (!on || typeof on !== "object" || Array.isArray(on)) return on;
  return Object.fromEntries(
    Object.entries(on as Record<string, unknown>).map(([event, value]) => [
      event,
      Array.isArray(value)
        ? value.map(normaliseBinding)
        : normaliseBinding(value),
    ]),
  );
}

export function sanitizeRenderUiSpec(
  spec: Spec | null,
): RenderUiSanitized | null {
  if (!spec || typeof spec !== "object") return null;
  const components = jsonRenderCatalog.data.components as Record<
    string,
    { props: z.ZodObject<z.ZodRawShape> }
  >;
  const input = (spec.elements ?? {}) as Record<string, unknown>;
  const skipped: string[] = [];
  const kept: Record<string, Record<string, unknown>> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped.push(`${key}（不是对象）`);
      continue;
    }
    const element = { ...(raw as Record<string, unknown>) };
    const type = element.type;
    const definition = typeof type === "string" ? components[type] : undefined;
    if (!definition) {
      skipped.push(`${key}（未知组件 ${String(type)}）`);
      continue;
    }
    const props =
      element.props &&
      typeof element.props === "object" &&
      !Array.isArray(element.props)
        ? { ...(element.props as Record<string, unknown>) }
        : {};
    const bad = Object.entries(definition.props.shape).find(([name, field]) => {
      const value = props[name];
      return (
        !isDynamic(value) && !(field as z.ZodType).safeParse(value).success
      );
    });
    if (bad) {
      skipped.push(`${key}（${String(type)} 的 ${bad[0]} 无效）`);
      continue;
    }
    if (
      type === "Image" &&
      typeof props.src === "string" &&
      !isSafeRenderImageSrc(props.src)
    ) {
      skipped.push(`${key}（图片地址不安全）`);
      continue;
    }
    for (const name of IMAGE_PROPS[type as string] ?? []) {
      if (
        props[name] !== undefined &&
        props[name] !== null &&
        !isDynamic(props[name]) &&
        !isHttps(props[name])
      ) {
        props[name] = null;
        skipped.push(`${key}.${name}（图片地址不是 https，已去掉）`);
      }
    }
    if (type === "Products" && Array.isArray(props.items)) {
      props.items = (props.items as Record<string, unknown>[]).map((item) =>
        item && typeof item === "object" && item.image && !isHttps(item.image)
          ? { ...item, image: null }
          : item,
      );
    }
    if (type === "List" && Array.isArray(props.items)) {
      props.items = (props.items as Record<string, unknown>[]).map((item) =>
        item && typeof item === "object" && item.image && !isHttps(item.image)
          ? { ...item, image: null }
          : item,
      );
    }
    element.props = props;
    if (element.on !== undefined) element.on = normaliseOn(element.on);
    kept[key] = element;
  }
  for (const [key, element] of Object.entries(kept)) {
    const children = Array.isArray(element.children) ? element.children : [];
    const present = children.filter(
      (child): child is string => typeof child === "string" && child in kept,
    );
    if (present.length !== children.length) {
      for (const child of children) {
        if (typeof child !== "string" || !(child in kept)) {
          if (!(typeof child === "string" && child in input))
            skipped.push(`${key} → ${String(child)}（不存在）`);
        }
      }
    }
    const dedupedChildren: string[] = [];
    const seenChildren = new Set<string>();
    for (const child of present) {
      if (seenChildren.has(child)) {
        skipped.push(`${key} → ${child}（重复引用）`);
        continue;
      }
      seenChildren.add(child);
      dedupedChildren.push(child);
    }
    element.children = dedupedChildren;
  }
  return {
    spec: { ...spec, elements: kept } as unknown as Spec,
    skipped: [...new Set(skipped)],
  };
}

/**
 * 校验前轻量规范化：保留全部元素以便暴露未知组件与非法属性路径，同时兼容 send_message 别名并清理非 https 可选缩略图。
 */
function normaliseSpecForInspection(
  spec: Spec | null,
): { spec: Spec; warnings: string[] } | null {
  if (!spec || typeof spec !== "object") return null;
  const input = (spec.elements ?? {}) as Record<string, unknown>;
  const warnings: string[] = [];
  const nextElements: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      nextElements[key] = raw;
      continue;
    }
    const element = { ...(raw as Record<string, unknown>) };
    const type = element.type;
    if (
      element.props &&
      typeof element.props === "object" &&
      !Array.isArray(element.props)
    ) {
      const props = { ...(element.props as Record<string, unknown>) };
      for (const name of IMAGE_PROPS[type as string] ?? []) {
        if (
          props[name] !== undefined &&
          props[name] !== null &&
          !isDynamic(props[name]) &&
          !isHttps(props[name])
        ) {
          props[name] = null;
          warnings.push(`${key}.${name}（图片地址不是 https，已去掉）`);
        }
      }
      if (type === "Products" && Array.isArray(props.items)) {
        props.items = (props.items as Record<string, unknown>[]).map((item) =>
          item && typeof item === "object" && item.image && !isHttps(item.image)
            ? { ...item, image: null }
            : item,
        );
      }
      if (type === "List" && Array.isArray(props.items)) {
        props.items = (props.items as Record<string, unknown>[]).map((item) =>
          item && typeof item === "object" && item.image && !isHttps(item.image)
            ? { ...item, image: null }
            : item,
        );
      }
      element.props = props;
    }
    if (element.on !== undefined) element.on = normaliseOn(element.on);
    if (Array.isArray(element.children)) {
      const dedupedChildren: unknown[] = [];
      const seenChildren = new Set<string>();
      for (const child of element.children) {
        if (typeof child === "string") {
          if (seenChildren.has(child)) {
            warnings.push(`${key} → ${child}（重复引用）`);
            continue;
          }
          seenChildren.add(child);
        }
        dedupedChildren.push(child);
      }
      element.children = dedupedChildren;
    }
    nextElements[key] = element;
  }
  return {
    spec: { ...spec, elements: nextElements } as unknown as Spec,
    warnings: [...new Set(warnings)],
  };
}

/**
 * 一次完整的检查：先找出写坏的 JSONL 行，再保留所有元素做路径与合法枚举校验，失败时给出精确路径、错误码与合法枚举自愈提示。
 */
export function inspectRenderUiSpec(
  input: unknown,
  options: RenderUiInspectOptions = {},
): RenderUiValidation {
  const lineIssues: string[] = [];
  if (typeof input === "string") {
    const text = stripFence(input);
    const looksWhole =
      text.startsWith("{") &&
      (() => {
        try {
          const whole = JSON.parse(text) as Record<string, unknown>;
          return Boolean(whole && "root" in whole && "elements" in whole);
        } catch {
          return false;
        }
      })();
    if (!looksWhole) {
      text.split("\n").forEach((raw, index) => {
        const line = raw.trim();
        if (!line) return;
        try {
          const patch = JSON.parse(line) as { op?: unknown; path?: unknown };
          if (typeof patch?.op !== "string" || typeof patch?.path !== "string")
            lineIssues.push(
              `[INVALID_JSON_PATCH] /lines/${index + 1}: 第 ${index + 1} 行不是合法 RFC 6902 JSON Patch（缺少 op 或 path）。`,
            );
        } catch {
          lineIssues.push(
            `[INVALID_JSONL] /lines/${index + 1}: 第 ${index + 1} 行 JSON 语法错误：${line.slice(0, 80)}`,
          );
        }
      });
    }
  }
  const normalized = normaliseSpecForInspection(parseRenderUiSpec(input));
  const result = validateRenderUiSpec(normalized?.spec ?? null, options);
  if (result.ok) {
    const warnings = [
      ...lineIssues,
      ...(normalized?.warnings.map((item) => `已跳过 ${item}`) ?? []),
    ].slice(0, 20);
    return warnings.length ? { ...result, warnings } : result;
  }
  return {
    ok: false,
    issues: [...lineIssues, ...result.issues].slice(0, 20),
  };
}

/** 工具结果的固定开头，浏览器据此区分「已显示」与「被拒绝」。 */
export const RENDER_UI_SHOWN = "UI shown.";

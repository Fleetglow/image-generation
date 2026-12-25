---
name: image-generation
description: "Image Generation — 通过 OpenAI 兼容格式调用 gpt-image-2.6-sunburst 模型进行文生图与图片编辑，支持自定义 Base URL、API Key 配置引导、自动像素换算与清晰度档位（1K/2K/4K），画幅与档位均有默认值、无需确认即可直接生成。当用户需要生图、文生图、图生图、图片编辑、OpenAI 兼容接口生图、中转站生图、电商主图、广告图、详情页配图、封面图时使用此 Skill。"
description_zh: "Image Generation（生图）— 通过 OpenAI 兼容格式调用 gpt-image-2.6-sunburst 模型进行文生图与图片编辑，支持自定义 Base URL、API Key 配置引导、自动像素换算与清晰度档位（1K/2K/4K）；比例默认 1:1、档位默认 2K，无需向用户确认即可直接出图。当用户需要生图、文生图、图生图、图片编辑时使用此 Skill。"
version: 1.3.0
agent_created: true
---

# Image Generation · OpenAI 兼容接口生图

## 简介

通过标准 OpenAI 兼容协议（`POST /v1/images/generations` 与 `POST /v1/images/edits`）调用模型生成或编辑图片，**默认模型为 `gpt-image-2.6-sunburst`**，可用 `--model` 覆盖。可对接 OpenAI 官方、第三方中转平台（One-API / New-API 等）、自建网关。

零第三方依赖，仅需 Node.js 18+（使用内置 `fetch` / `FormData` / `Blob`）。

## 密钥配置在哪

优先级：命令行参数 > 环境变量 > 配置文件。

| 方式 | 位置 |
|---|---|
| 配置文件（推荐） | `~/.image-generation/config.json`，Windows 为 `C:\Users\<用户名>\.image-generation\config.json`，字段 `api_key` / `base_url` / `model`，由 `setup` 自动生成（权限 0600） |
| 环境变量 | `GPT_IMAGE_API_KEY`、`GPT_IMAGE_BASE_URL`、`GPT_IMAGE_MODEL` |
| 命令行 | `--api-key` / `--base-url` / `--model` |

`setup` 写入后，用 `check` 验证；密钥只存在本地这台机器上，不会随技能目录一起同步。

## 前置流程：没有 Key 时才需要引导配置

唯一必须前置的是密钥可用性（脚本以退出码 `3` 表示未找到 Key）。画幅与清晰度**不需要**向用户确认，直接用默认值生成即可，见下方「默认参数」。

### 流程一：无 API Key 时 —— 引导配置，绝不猜测

**触发判定**：脚本以退出码 `3` 表示「未找到可用 API Key」。任何 `generate` / `edit` / `check` 返回退出码 3 时，必须走配置引导。

**绝对禁止**：
- 编造、猜测或复用其他平台的密钥
- 用假密钥反复重试消耗用户时间
- 未告知用户就自行改写 Base URL 或模型名

**引导步骤**（按序执行，每步都要等用户确认）：

1. **先问清服务来源**，因为这决定后续所有操作：
   - OpenAI 官方 → `https://api.openai.com/v1`
   - 第三方中转 / 聚合平台 → 平台自带的 Base URL，通常形如 `https://<域名>/v1`
   - 自建网关 → 管理员分配的地址

2. **给出获取密钥的具体路径**（对应来源二选一）：
   - **官方**：访问 `https://platform.openai.com/api-keys` → 登录 → `Create new secret key` → 立即复制（关闭后无法再查看）→ 确认账户已绑定付款方式，否则调用报 429 / insufficient_quota
   - **第三方平台**：登录平台控制台 → 「令牌管理 / API Keys / 密钥管理」→ 新建令牌（确认可用模型包含 `gpt-image-2.6-sunburst`）→ 复制 `sk-` 密钥 → 在「使用说明 / 渠道列表」查到 Base URL
   - **自建网关**：向管理员索取 `sk-` 令牌与网关根地址，确认已挂载 `gpt-image-2.6-sunburst` 渠道

3. **让用户自行执行配置**（推荐交互式向导，密钥不落命令行历史）：
   ```bash
   node "$SKILL_PATH/scripts/imagegen.js" setup
   ```
   备选方式：
   ```bash
   # 命令行参数
   node "$SKILL_PATH/scripts/imagegen.js" setup --base-url https://<域名>/v1 --api-key sk-xxx
   # 环境变量（仅当前会话）
   export GPT_IMAGE_API_KEY=sk-xxx
   export GPT_IMAGE_BASE_URL=https://<域名>/v1
   ```

4. **验证连通性**：
   ```bash
   node "$SKILL_PATH/scripts/imagegen.js" check
   ```
   依据返回判断下一步：
   - `[ok] 鉴权成功` → 配置完成，直接生成
   - `401` → 密钥错误或含多余空格，让用户重新复制
   - `403` → 密钥无该模型权限，需在平台侧开通
   - `404` → Base URL 路径错误（多数应为 `.../v1`）
   - `404` 但提示未开放 `/models` → 属正常，直接用真实生图请求验证

## 默认参数：不确认，直接生成

用户没提画幅和清晰度时，**不要再追问**，直接用默认值发起生成，然后在回复里点明用了什么规格即可。

| 项 | 默认值 | 覆盖方式 |
|---|---|---|
| 比例 | `1:1`（2K 档 → 1536×1536） | `--ratio 16:9` / `--size 2048x1152` |
| 档位 | `2k`（标准交付） | `--tier 1k` / `--tier 4k` |

判断规则：

- 用户明确说了场景（「B站封面」「小红书竖版」「手机壁纸」）→ 直接按场景选合适比例，不用问，生成后说明用了哪个规格
- 用户明确说了清晰度（「要高清」「先出个草稿」）→ 分别映射到 `4k` / `1k`
- 用户什么都没说 → 1:1 · 2K，最省事也最常用
- 只有用户自己主动要挑尺寸时，才需要 `ratios --tier all` 列选项给他看

## 命令速查

```bash
# 配置
node "$SKILL_PATH/scripts/imagegen.js" setup                    # 交互式配置 Key 与 Base URL
node "$SKILL_PATH/scripts/imagegen.js" check                    # 验证连通性并列出可用图像模型
node "$SKILL_PATH/scripts/imagegen.js" ratios --tier 2k         # 查看画幅对照表
node "$SKILL_PATH/scripts/imagegen.js" ratios --tier all        # 一次列出 1K / 2K / 4K 三档

# 文生图（比例与档位都可省略，省略时用 1:1 · 2K）
node "$SKILL_PATH/scripts/imagegen.js" generate \
  --prompt "高级商业摄影风格的产品主视觉，主体清晰，材质真实，左侧留出标题空间"

# 需要特定画幅时再传 --ratio / --tier
node "$SKILL_PATH/scripts/imagegen.js" generate \
  --prompt "..." --ratio 16:9 --tier 2k --quality high --format png

# 图生图 / 图片编辑
node "$SKILL_PATH/scripts/imagegen.js" edit \
  --prompt "保持主体形状不变，把材质改成拉丝金属，背景保持简洁" \
  --image ./ref.png

# 只看请求体，不实际调用（用于确认参数）
node "$SKILL_PATH/scripts/imagegen.js" generate --prompt "..." --ratio 4:3 --dry-run
```

## 参数参考

### generate / edit 通用

| 参数 | 说明 | 默认值 |
|---|---|---|
| `--prompt` | 图片描述 / 编辑要求（必填） | — |
| `--ratio` | 比例，如 `16:9`、`1:1`、`5:4`，或 `auto` | `1:1` |
| `--tier` | 清晰度档位 `1k` / `2k` / `4k` | `2k` |
| `--size` | 直接指定像素（如 `1536x1024`），优先于 `--ratio` | — |
| `--quality` | `low` / `medium` / `high` / `auto` | `high` |
| `--n` | 生成数量 1–10 | `1` |
| `--format` | `png` / `jpeg` / `webp` | `png` |
| `--background` | `auto` / `transparent` / `opaque` | 服务端默认 |
| `--compression` | jpeg/webp 压缩强度 0–100 | 服务端默认 |
| `--output-dir` | 输出目录 | `./image-generation-output` |
| `--dry-run` | 只打印请求，不实际调用 | 关闭 |

### 通用连接参数

| 参数 | 说明 |
|---|---|
| `--base-url` | API 根地址，通常形如 `https://<域名>/v1` |
| `--api-key` | API Key |
| `--model` | 模型名，默认 `gpt-image-2.6-sunburst` |

### edit 专属

| 参数 | 说明 |
|---|---|
| `--image` | 参考图路径，可重复传入多张 |
| `--image-field` | multipart 字段名；默认单图 `image`、多图 `image[]` |
| `--input-fidelity` | `high` / `low`，参考图保真度 |

## 画幅对照表

比例会自动换算为符合模型约束的像素（边长为 16 的倍数、总像素 655,360–8,294,400、单边 ≤ 3840、长短边比 ≤ 3:1）。

> 下方三档对照表是查阅用的参考表。省略 `--tier` 默认 `2k`，省略 `--ratio` 默认 `1:1`（即 1536×1536）。

**1K 档**（草稿 / 预览 / 快速迭代）

| 比例 | 像素 | 典型用途 |
|---|---|---|
| 1:1 | 1024×1024 | 头像、图标、商品白底图 |
| 3:2 | 1536×1024 | 横版构图 |
| 2:3 | 1024×1536 | 竖版海报 |
| 16:9 | 1280×720 | 视频封面、横幅 |
| 9:16 | 720×1280 | 短视频封面、竖屏信息流 |
| 4:3 | 1024×768 | 文档插图 |
| 3:4 | 768×1024 | 电商详情页 |
| 2:1 | 1152×576 | 宽 banner |
| 1:2 | 576×1152 | 窄长图 |

**2K 档**（交付 / 主视觉，推荐默认档）

| 比例 | 像素 | 典型用途 |
|---|---|---|
| 1:1 | 1536×1536 | 商品主图、社媒方图 |
| 3:2 | 2304×1536 | 摄影构图主视觉 |
| 2:3 | 1536×2304 | 小红书封面、手机壁纸 |
| 16:9 | 2048×1152 | PPT、视频封面 |
| 9:16 | 1152×2048 | 竖屏信息流 |
| 4:3 | 2048×1536 | 详情页配图 |
| 3:4 | 1536×2048 | 竖版海报 |
| 2:1 | 2304×1152 | 网页头图 |
| 1:2 | 1152×2304 | 竖向拼接素材 |

**4K 档**（大幅面印刷 / 大屏，注意 2K 以上属实验性输出）

| 比例 | 像素 | 典型用途 |
|---|---|---|
| 1:1 | 2880×2880 | 大幅方图 |
| 3:2 | 3504×2336 | 横版高清主视觉 |
| 2:3 | 2336×3504 | 竖版高清海报 |
| 16:9 | 3840×2160 | 4K 视频封面、大屏 |
| 9:16 | 2160×3840 | 4K 竖屏 |
| 4:3 | 2880×2160 | 高清详情页 |
| 3:4 | 2160×2880 | 高清竖版 |

> 注意：`4k` 档中 1:1 实际输出 2880×2880（受总像素上限 8,294,400 约束，无法达到 3840×3840）。
> 自定义比例（如 `5:4`、`21:9`）由脚本自动换算到最近的合法尺寸。

## 提示词结构

按 **用途 → 主体 → 场景构图 → 视觉风格 → 光线色彩 → 必须文字 → 保留项 → 输出规格** 组织：

> 「电商主图，主体是一只哑光陶瓷马克杯，45 度俯拍放在浅灰亚麻布上，柔和的自然侧光，低饱和莫兰迪色调，画面右侧留出三分之一空白用于放置文案，浅景深，真实材质质感，2:3 竖版构图」

要点：
- **必须逐字出现的文字**用引号包围，并说明语言、大小写、位置
- **编辑类**要求拆成「必须保留 / 必须改变 / 可自由发挥」三段
- **参考图**逐张说明角色（图 1 提供主体、图 2 提供材质），避免模型自行猜测冲突关系
- **不要虚构**商品功能、成分、认证等事实信息

## 最佳实践

| 场景 | 建议 |
|---|---|
| 创意探索 / prompt 调试 | `--quality low --tier 1k`，快速迭代 |
| 方案确认后出正式图 | `--quality high --tier 2k` |
| 批量生产 | 先用 `1k` + `low` 跑一版给业务方确认，再统一出 `2k` + `high` |
| 大屏 / 印刷 / 需二次裁切 | `--tier 4k`（注意部分中转站不支持超 2K） |
| 需透明背景 | `--background transparent --format png`（jpeg 不支持透明） |
| 网页素材 | `--format webp --compression 80`，体积更小 |

## 目录结构

```
image-generation/
├── SKILL.md
├── CHANGELOG.md
├── scripts/
│   └── imagegen.js          # 唯一入口，零依赖
└── references/
    ├── api.md               # 接口与参数完整说明
    └── troubleshooting.md   # 错误码与排查手册
```

## 常见问题

**Q1：脚本提示退出码 3？** 未找到 API Key，按「前置流程」引导配置。

**Q2：不写 `--ratio` / `--tier` 会怎样？** 直接用默认值 1:1 · 2K（1536×1536）生成，不再拦截、不再追问用户。

**Q3：`--ratio 16:9` 实际输出多少像素？** 2K 档为 2048×1152，1K 档 1280×720，4K 档 3840×2160。运行 `ratios --tier all` 查看全部三档。

**Q4：报 400 `Invalid size`？** 尺寸违反模型约束。用 `--ratio` 让脚本换算，不要手写 `--size`。

**Q5：报 400 `does not support quality 'xhigh'`？** quality 只支持 `low`/`medium`/`high`/`auto`。

**Q6：报 404？** Base URL 多半少了 `/v1`，或路径写成了 `/v1/chat`。

**Q7：编辑接口报 400？** 多图时字段名可能是 `image` 而非 `image[]`，加 `--image-field image` 重试。

**Q8：返回 429？** 触发限流或额度不足，需在平台侧确认配额。

**Q9：响应里没有图片？** 可能被内容审核拦截，或上游异常，检查 `data` 是否为空。

**Q10：图片保存在哪？** 默认 `./image-generation-output/`，可用 `--output-dir` 更改。

**Q11：需要用 4K 或特定比例怎么办？** 直接带 `--tier 4k` 或 `--ratio 16:9`，不用提前问用户；只有用户自己在挑尺寸时才列对照表。

## 参考文档

- `references/api.md` —— 接口路径、请求/响应字段、参数取值全集
- `references/troubleshooting.md` —— 错误码速查与分平台排查步骤

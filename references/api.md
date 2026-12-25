# 接口与参数完整说明

## 端点

| 用途 | 方法 | 路径 |
|---|---|---|
| 文生图 | POST | `{base_url}/images/generations` |
| 图片编辑 / 图生图 | POST | `{base_url}/images/edits` |
| 模型列表（连通性验证） | GET | `{base_url}/models` |

`base_url` 通常形如 `https://api.openai.com/v1` 或 `https://<中转域名>/v1`。脚本会自动拼接上述路径，配置时**不要**带 `/images/generations`。

## 认证

```
Authorization: Bearer <API_KEY>
Content-Type: application/json     # generations
                              # edits 使用 multipart/form-data，boundary 由 fetch 自动设置
```

## 文生图请求体

```json
{
  "model": "gpt-image-2.6-sunburst",
  "prompt": "图片描述",
  "n": 1,
  "size": "2048x1152",
  "quality": "high",
  "output_format": "png",
  "background": "auto",
  "output_compression": 80,
  "moderation": "auto"
}
```

### 字段说明

| 字段 | 类型 | 取值 | 默认 | 说明 |
|---|---|---|---|---|
| `model` | string | `gpt-image-2.6-sunburst`（默认）、`gpt-image-2`、`gpt-image-2-2026-04-21`、`gpt-image-1.5` | `gpt-image-2.6-sunburst` | 快照版本适合需要结果稳定可复现的场景 |
| `prompt` | string | 最多 32000 字符 | — | 必填 |
| `n` | int | 1–10 | 1 | 生成数量 |
| `size` | string | 见下方约束 | `auto` | 画幅尺寸 |
| `quality` | string | `low` / `medium` / `high` / `auto` | `auto` | 服务端默认 auto，脚本显式传 `high` |
| `output_format` | string | `png` / `jpeg` / `webp` | `png` | 透明背景仅支持 png / webp |
| `background` | string | `auto` / `transparent` / `opaque` | `auto` | transparent 为预览特性 |
| `output_compression` | int | 0–100 | 100 | 仅 jpeg / webp 生效，0 为不压缩 |
| `moderation` | string | `auto` / `low` | `auto` | 内容审核强度 |

### size 取值约束（gpt-image-2）

满足全部条件方可提交：

- 两边均为 **16 的倍数**
- 单边 ≤ **3840px**
- 长边 / 短边 ≤ **3:1**
- 总像素在 **655,360 – 8,294,400** 之间

常用值：

| 用途 | 尺寸 |
|---|---|
| 正方形 | 1024×1024 |
| 横版 | 1536×1024 |
| 竖版 | 1024×1536 |
| 2K 正方形 | 2048×2048 |
| 2K 横版 | 2048×1152 |
| 4K 横版 | 3840×2160 |
| 4K 竖版 | 2160×3840 |
| 自动 | `auto` |

总像素超过 2560×1440（3,686,400）的输出视为实验性功能。

> 部分中转站只透传官方三种尺寸（1024×1024 / 1536×1024 / 1024×1536）。若返回 `Invalid size`，改用 `--ratio` 并配合 `--tier 1k`，或直接用 `--size 1024x1024` 这类保守值。

### 档位（--tier）与尺寸的关系

`--tier` 是**客户端概念**，不作为独立字段发给服务端；脚本用它把比例换算成具体的 `size` 像素值，再把 `size` 提交给接口。

| 档位 | 换算目标总像素 | 1:1 | 16:9 |
|---|---|---|---|
| `1k` | ≈ 1,048,576 | 1024×1024 | 1280×720 |
| `2k` | ≈ 2,359,296 | 1536×1536 | 2048×1152 |
| `4k` | = 8,294,400（上限） | 2880×2880 | 3840×2160 |

因此**同一比例在不同档位下提交的 `size` 不同**，档位直接决定分辨率与计费。`--tier` 省略时默认 `2k`，`--ratio` 省略时默认 `1:1`，两者都不再拦截或要求用户确认。

### 请求体（含 tier 的换算结果）

```json
{
  "model": "gpt-image-2.6-sunburst",
  "prompt": "图片描述",
  "n": 1,
  "size": "2688x896",
  "quality": "high",
  "output_format": "png"
}
```

> 注意：`size` 是唯一决定输出分辨率的字段，`tier` 不会出现在请求体里。`--ratio 3:1 --tier 2k` 换算后即为 `"2688x896"`。

## 文生图响应

```json
{
  "created": 1780000000,
  "data": [
    { "b64_json": "iVBORw0KGgoAAAANSUgEUgAA..." }
  ],
  "usage": {
    "input_tokens": 1041,
    "output_tokens": 358,
    "total_tokens": 1399,
    "input_tokens_details": { "text_tokens": 17, "image_tokens": 1024 }
  }
}
```

GPT image 系列恒返回 `b64_json`（base64），不支持 `response_format: "url"`。部分兼容网关会额外返回 `url` 字段，脚本两种都支持。

`usage.input_tokens_details.image_tokens` 的存在说明模型确实读取了参考图——编辑类请求可据此核对。

## 图片编辑请求（multipart/form-data）

| 字段 | 类型 | 说明 |
|---|---|---|
| `model` | text | 模型名 |
| `prompt` | text | 编辑要求 |
| `image` | file | 参考图，**单图**用此字段名 |
| `image[]` | file | 参考图，**多图**重复此字段名 |
| `mask` | file | 可选，透明像素区域为重绘区；须为带 alpha 的 PNG 且与参考图同尺寸 |
| `n` | text | 数量 |
| `size` / `quality` / `background` / `output_format` | text | 同文生图 |
| `input_fidelity` | text | `high` / `low`，控制参考图保真度 |

单图示例：

```bash
curl -X POST https://api.example.com/v1/images/edits \
  -H "Authorization: Bearer sk-xxx" \
  -F "model=gpt-image-2.6-sunburst" \
  -F "prompt=把材质改成拉丝金属，背景保持简洁" \
  -F "image=@input.png" \
  -F "size=1024x1024" \
  -F "quality=high" \
  -F "output_format=png"
```

多图示例：

```bash
curl -X POST https://api.example.com/v1/images/edits \
  -H "Authorization: Bearer sk-xxx" \
  -F "model=gpt-image-2.6-sunburst" \
  -F "prompt=图1主体 + 图2材质" \
  -F "image[]=@fig1.png" \
  -F "image[]=@fig2.png" \
  -F "size=1024x1024"
```

> 字段名兼容性：官方与多数中转站接受 `image[]`；少数只认 `image`。报错时用 `--image-field image` 切换。

## 配置优先级

| 配置项 | 优先级（高 → 低） |
|---|---|
| API Key | `--api-key` → `GPT_IMAGE_API_KEY` → `OPENAI_API_KEY` → 配置文件 `api_key` |
| Base URL | `--base-url` → `GPT_IMAGE_BASE_URL` → `OPENAI_BASE_URL` → 配置文件 `base_url` → `https://api.openai.com/v1` |
| 模型 | `--model` → `GPT_IMAGE_MODEL` → 配置文件 `model` → `gpt-image-2.6-sunburst` |

配置文件路径：`~/.image-generation/config.json`（权限 0600）

```json
{
  "api_key": "sk-xxx",
  "base_url": "https://api.example.com/v1",
  "model": "gpt-image-2"
}
```

## 退出码

| 码 | 含义 | 应对 |
|---|---|---|
| 0 | 成功 | — |
| 2 | 参数不合法（画幅越界、prompt 缺失等） | 修正参数后重试 |
| 3 | 未找到 API Key | 走配置引导流程 |
| 4 | 接口调用失败 | 按错误码排查 |

## 模型清单

`gpt-image-2` 家族：`gpt-image-2.6-sunburst`（本技能默认）、`gpt-image-2`、`gpt-image-2-2026-04-21`、`gpt-image-1.5`、`gpt-image-1`、`gpt-image-1-mini`，以及仅部分网关提供的 `dall-e-2`、`dall-e-3`。

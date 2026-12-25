# 排查手册

## 按退出码定位

| 退出码 | 场景 | 下一步 |
|---|---|---|
| 3 | 未检测到 API Key | 执行 `setup` 配置 |
| 2 | 参数不合法 | 看错误提示里的具体约束 |
| 4 | 接口返回错误 | 见下方错误码表 |

## HTTP 错误码

### 401 Unauthorized

密钥错误、失效，或复制时带入了空格/换行。

处理：
1. 让用户重新复制密钥，注意首尾空白
2. 确认不是把 `Bearer ` 前缀也一起复制了
3. 确认环境变量没有残留旧值：`echo $GPT_IMAGE_API_KEY`

### 403 Forbidden

密钥有效但无该模型权限。

处理：在平台后台确认该令牌已勾选 `gpt-image-2.6-sunburst` 模型，或换用有权限的令牌。

### 404 Not Found

多为 Base URL 路径错误。

| 写法 | 结果 |
|---|---|
| `https://api.example.com` | 缺少版本段，多数服务返回 404 |
| `https://api.example.com/v1` | ✅ 正确 |
| `https://api.example.com/v1/chat` | 误填其他端点，404 |
| `https://api.example.com/v1/images/generations` | 误填完整路径，会拼成 `.../generations/images/generations` |

若 `/models` 返回 404 但其他接口正常，说明该网关未开放模型列表接口，不能据此判定密钥无效。

### 400 Bad Request

| 错误文案 | 原因 | 处理 |
|---|---|---|
| `Invalid size` | 尺寸违反约束 | 改用 `--ratio` 自动换算 |
| `does not support quality 'xhigh'` | quality 枚举非法 | 只用 `low`/`medium`/`high`/`auto` |
| `Unknown parameter: 'style'` | 传了 DALL·E 的参数 | 移除该字段 |
| `Invalid image file` | 参考图非 PNG/JPEG，或 mask 尺寸不符 | 转成 PNG/JPEG；mask 须与参考图同尺寸 |
| `background must be transparent or opaque` | 背景枚举非法 | 只用 `auto`/`transparent`/`opaque` |

### 429 Too Many Requests

限流或额度不足。

处理：降低并发、改用 `quality: low` 减少消耗，或在平台侧确认配额与余额。

### 500 / 502 / 503

上游异常。

处理：等待片刻重试；持续失败则确认所选模型名是否被网关正确路由。

## 分平台排查

### OpenAI 官方

- 计费需绑定付款方式，未绑定返回 `insufficient_quota`
- `gpt-image-2` 可能需要组织验证
- 官方端点 `https://api.openai.com/v1`，不要加多余路径段

### 第三方中转 / One-API / New-API

- **Base URL** 必须与平台文档完全一致，常见 `https://<域名>/v1`
- **模型名** 可能带前缀（如 `gpt-image-2` 或 `openai/gpt-image-2`），先用 `check` 查看实际列表
- **尺寸支持** 常被限制为官方三档，必要时退回 `--tier 1k`
- **计费** 按平台规则，与官方定价不同

### 自建网关 / LiteLLM / vLLM

- 确认已挂载 `gpt-image-2` 渠道且后端可达
- 网关若不支持 multipart，退回文生图路径
- 检查网关是否改写了 `size` 字段

## 输出相关

**图片未保存 / 目录为空**
- 检查 `--output-dir` 指向的目录是否可写
- 默认目录为**当前工作目录**下的 `./image-generation-output`，非脚本所在目录

**只想看三档画幅对照表**
- `node scripts/imagegen.js ratios --tier all` 一次列出 1K / 2K / 4K 三档
- `node scripts/imagegen.js ratios --tier 1k` 只看某一档

**响应中 data 为空**
- 多为内容审核拦截，换措辞重试
- 确认 `n` 与 `size` 组合未超出平台限制

**图片尺寸与预期不符**
- 服务端可能忽略 `size` 而回落到自身默认尺寸，此时响应里的实际尺寸才是准的
- 部分网关返回 `size` 字段为 `"auto"`

## 环境问题

**Node 版本过低**
需要 Node 18+（内置 `fetch`）。检查：`node --version`

**Windows 下 PowerShell 执行**
```powershell
node "$env:USERPROFILE\.workbuddy\skills\image-generation\scripts\imagegen.js" ratios --tier 2k
```

**网络不通**
```bash
curl -sS -o /dev/null -w "%{http_code}\n" https://api.example.com/v1/models -H "Authorization: Bearer sk-xxx"
```

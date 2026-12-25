#!/usr/bin/env node
/**
 * image-generation — 通过 OpenAI 兼容接口调用 gpt-image-2.6-sunburst 生图 / 改图。
 *
 * 设计要点：
 *   1. 零第三方依赖，只用 Node 内置 fetch / FormData / Blob（需 Node >= 18）。
 *   2. 配置来源优先级：命令行 > 环境变量 > 配置文件 ~/.image-generation/config.json。
 *   3. 未配置 key 时不猜测、不伪造，直接输出详细配置指引并以专用退出码终止。
 *   4. 未指定画幅与档位时直接用默认值（1:1 · 2K），可用 --ratio / --size / --tier 覆盖。
 *
 * 用法：node imagegen.js <command> [options]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline/promises');

/* ============================ 常量 ============================ */

const CONFIG_DIR = path.join(os.homedir(), '.image-generation');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-image-2.6-sunburst';
const DEFAULT_OUTPUT_DIR = 'image-generation-output';
const DEFAULT_TIER = '2k';
const DEFAULT_RATIO = '1:1';

// 退出码：供上层 Agent 判断该走哪条分支
const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_NO_KEY = 3;
const EXIT_API_ERROR = 4;

// gpt-image-2 的分辨率约束
const MIN_PIXELS = 655360;   // 总像素下限
const MAX_PIXELS = 8294400;  // 总像素上限
const MAX_EDGE = 3840;       // 单边上限
const MAX_RATIO = 3;         // 长边/短边 上限
const GRID = 16;             // 边长必须是 16 的倍数

const TIER_TARGETS = {
  '1k': 1048576,  // ≈1024×1024
  '2k': 2359296,  // ≈2048×1152
  '4k': 8294400,  // 3840×2160 上限
};

const TIER_DESC = {
  '1k': '1K 轻量（草稿 / 预览 / 迭代）',
  '2k': '2K 标准（交付 / 主视觉）',
  '4k': '4K 高清（大幅面印刷 / 大屏）',
};


// 常见比例的“好看尺寸”优先表，方向敏感
const NICE_SIZES = {
  '1k': {
    '1:1': [1024, 1024], '3:2': [1536, 1024], '2:3': [1024, 1536],
    '16:9': [1280, 720], '9:16': [720, 1280],
    '4:3': [1024, 768], '3:4': [768, 1024],
    '2:1': [1152, 576], '1:2': [576, 1152],
  },
  '2k': {
    '1:1': [1536, 1536], '3:2': [2304, 1536], '2:3': [1536, 2304],
    '16:9': [2048, 1152], '9:16': [1152, 2048],
    '4:3': [2048, 1536], '3:4': [1536, 2048],
    '2:1': [2304, 1152], '1:2': [1152, 2304],
  },
  '4k': {
    '1:1': [2880, 2880], '3:2': [3504, 2336], '2:3': [2336, 3504],
    '16:9': [3840, 2160], '9:16': [2160, 3840],
    '4:3': [2880, 2160], '3:4': [2160, 2880],
    '2:1': [3840, 1920], '1:2': [1920, 3840],
  },
};

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
};

const EXT_BY_FORMAT = { png: 'png', jpeg: 'jpg', webp: 'webp' };

/* ============================ 工具函数 ============================ */

function die(msg, code = EXIT_USAGE) {
  process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n');
  process.exit(code);
}

/** 抛出一个带 exitCode 的错误，用于在 try/catch 中友好地终止 */
function fail(msg, code = EXIT_USAGE) {
  const err = new Error(msg);
  err.exitCode = code;
  err.userFacing = true;
  throw err;
}

function log(msg) { process.stdout.write(msg + '\n'); }

function maskKey(key) {
  if (!key) return '(未设置)';
  if (key.length <= 12) return key.slice(0, 3) + '****';
  return key.slice(0, 8) + '****' + key.slice(-4);
}

function gcd(a, b) { while (b) { const t = b; b = a % b; a = t; } return a; }

/** 有限小数 -> 最简分数（分母 <= 2000 的最佳有理逼近） */
function toRational(value) {
  const sign = value < 0 ? -1 : 1;
  const x = Math.abs(value);
  if (Math.abs(x - Math.round(x)) < 1e-9) {
    const n = Math.round(x);
    return [n * sign, 1];
  }
  let [p0, q0, p1, q1] = [0, 1, 1, 0];
  let a = Math.floor(x);
  let b = x - a;
  for (let i = 0; i < 40; i++) {
    const p2 = a * p1 + p0;
    const q2 = a * q1 + q0;
    if (q2 > 2000) break;
    [p0, q0, p1, q1] = [p1, q1, p2, q2];
    if (b === 0) break;
    a = Math.floor(1 / b);
    b = 1 / b - a;
  }
  const g = gcd(p1, q1) || 1;
  return [(p1 / g) * sign, q1 / g];
}

/**
 * 解析比例字符串。支持 "16:9" / "16/9" / "1.78" / "1.78:1"
 * 返回 { a, b, key, label }，a/b 为最简整数比，方向即用户书写的方向。
 */
function parseRatio(input) {
  const raw = String(input).trim();
  if (!raw) throw new Error('比例为空');

  let a, b;
  if (/[:/]/.test(raw)) {
    const parts = raw.split(/[:/]/).map((s) => s.trim());
    if (parts.length !== 2) throw new Error(`无法解析比例：${raw}`);
    a = parseFloat(parts[0]);
    b = parseFloat(parts[1]);
  } else {
    a = parseFloat(raw);
    b = 1;
  }
  if (!isFinite(a) || !isFinite(b) || a <= 0 || b <= 0) {
    throw new Error(`比例数值非法：${raw}`);
  }
  const [ra, rb] = toRational(a / b);
  const g = gcd(ra, rb) || 1;
  const ia = ra / g;
  const ib = rb / g;
  return {
    a: ia,
    b: ib,
    key: `${ia}:${ib}`,
    label: `${ia}:${ib}`,
  };
}

/** 依据比例与档位计算最终像素尺寸，并强制满足全部约束 */
function resolveSize(ratio, tier) {
  const nice = NICE_SIZES[tier] && NICE_SIZES[tier][ratio.key];
  if (nice) return { width: nice[0], height: nice[1], exact: true, label: ratio.label };

  const long = Math.max(ratio.a, ratio.b);
  const short = Math.min(ratio.a, ratio.b);
  if (long / short > MAX_RATIO) {
    throw new Error(
      `比例 ${ratio.label} 超出模型限制（长边/短边不得超过 ${MAX_RATIO}:1）`
    );
  }

  const baseArea = GRID * GRID * ratio.a * ratio.b; // k=1 时的像素面积
  let k = Math.max(1, Math.ceil(Math.sqrt(TIER_TARGETS[tier] / baseArea)));

  // 边长上限
  while (GRID * long * k > MAX_EDGE) k--;
  // 像素总量上限
  while (baseArea * k * k > MAX_PIXELS) k--;
  if (k < 1) {
    throw new Error(
      `比例 ${ratio.label} 在 ${tier} 档位下无可用尺寸（受单边 ${MAX_EDGE}px / 总像素 ${MAX_PIXELS} 限制）`
    );
  }
  // 像素总量下限
  while (baseArea * k * k < MIN_PIXELS) {
    k++;
    if (GRID * long * k > MAX_EDGE || baseArea * k * k > MAX_PIXELS) {
      throw new Error(
        `比例 ${ratio.label} 在 ${tier} 档位下无法同时满足最小像素 ${MIN_PIXELS} 与尺寸上限`
      );
    }
  }

  const width = GRID * ratio.a * k;
  const height = GRID * ratio.b * k;
  return { width, height, exact: false, label: ratio.label };
}

function validateSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error(`尺寸必须为整数：${width}x${height}`);
  }
  if (width % GRID !== 0 || height % GRID !== 0) {
    throw new Error(`尺寸两边必须为 ${GRID} 的倍数：${width}x${height}`);
  }
  if (width > MAX_EDGE || height > MAX_EDGE) {
    throw new Error(`尺寸单边不得超过 ${MAX_EDGE}px：${width}x${height}`);
  }
  const pixels = width * height;
  if (pixels < MIN_PIXELS || pixels > MAX_PIXELS) {
    throw new Error(
      `总像素必须在 ${MIN_PIXELS}–${MAX_PIXELS} 之间，当前 ${pixels}（${width}x${height}）`
    );
  }
  const ratio = Math.max(width, height) / Math.min(width, height);
  if (ratio > MAX_RATIO) {
    throw new Error(`长边/短边不得超过 ${MAX_RATIO}:1，当前 ${ratio.toFixed(2)}:1`);
  }
}

/* ============================ 配置管理 ============================ */

function readConfigFile() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch (err) {
    return {};
  }
}

function writeConfigFile(data) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(data, null, 2), 'utf8');
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) { /* Windows 上可能不支持 */ }
}

function resolveConfig(opts = {}) {
  const fileConfig = readConfigFile();
  const apiKey =
    opts.apiKey ||
    process.env.GPT_IMAGE_API_KEY ||
    process.env.OPENAI_API_KEY ||
    fileConfig.api_key ||
    '';
  const baseUrl = (
    opts.baseUrl ||
    process.env.GPT_IMAGE_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    fileConfig.base_url ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const model = opts.model || process.env.GPT_IMAGE_MODEL || fileConfig.model || DEFAULT_MODEL;
  return { apiKey, baseUrl, model, fileConfig };
}

/** 未配置 key 时的详细指引 —— 逐条给出可执行动作 */
function printNoKeyGuide(fileConfig) {
  const bar = '='.repeat(64);
  const lines = [
    '',
    bar,
    '  未检测到可用的 API Key，已停止执行（不会发起任何计费请求）',
    bar,
    '',
    '【当前配置状态】',
    `  配置文件     : ${CONFIG_FILE}${fileConfig && Object.keys(fileConfig).length ? '（存在，但缺少 api_key 字段）' : '（不存在）'}`,
    `  环境变量     : GPT_IMAGE_API_KEY=${process.env.GPT_IMAGE_API_KEY ? '已设置' : '未设置'} / OPENAI_API_KEY=${process.env.OPENAI_API_KEY ? '已设置' : '未设置'}`,
    `  Base URL     : ${resolveConfig().baseUrl}`,
    `  模型         : ${resolveConfig().model}`,
    '',
    '【第 1 步】确认你的服务来源（三选一）',
    '',
    '  A. OpenAI 官方',
    '     1) 打开 https://platform.openai.com/api-keys 并登录',
    '     2) 点击「Create new secret key」，命名后确认',
    '     3) 立即复制保存以 sk- 开头的密钥（关闭弹窗后无法再次查看）',
    '     4) 确保账户已完成付款方式绑定，否则调用会返回 429 / insufficient_quota',
    '',
    '  B. 第三方中转 / 聚合平台（OpenAI 兼容格式，最常见）',
    '     1) 登录你所用平台的控制台',
    '     2) 进入「令牌管理 / API Keys / 密钥管理」',
    '     3) 点击「新建令牌」，设置额度与可用模型（需包含 gpt-image-2.6-sunburst）',
    '     4) 复制生成的 sk- 密钥',
    '     5) 在平台「渠道 / 模型列表 / 使用说明」中查得 API Base URL',
    '        常见形式：https://<域名>/v1',
    '',
    '  C. 自建网关（One-API / New-API / LiteLLM / vLLM 等）',
    '     1) 向管理员索取该网关分配的 sk- 令牌',
    '     2) 索取网关根地址，形如 https://<域名>/v1',
    '     3) 确认网关已挂载 gpt-image-2.6-sunburst 渠道',
    '',
    '【第 2 步】写入配置（三选一，任选其一即可）',
    '',
    '  方式 1 · 交互式（推荐，无需把密钥写进命令行历史）',
    '    node scripts/imagegen.js setup',
    '',
    '  方式 2 · 命令行参数',
    `    node scripts/imagegen.js setup --base-url ${DEFAULT_BASE_URL} --api-key sk-你的密钥`,
    '',
    '  方式 3 · 环境变量（仅当前终端会话有效）',
    '    export GPT_IMAGE_API_KEY=sk-你的密钥',
    '    export GPT_IMAGE_BASE_URL=https://<域名>/v1',
    '',
    '  配置文件最终形如（脚本会自动写入，权限 0600）：',
    '    {',
    '      "api_key": "sk-你的密钥",',
    `      "base_url": "${DEFAULT_BASE_URL}",`,
    `      "model": "${DEFAULT_MODEL}"`,
    '    }',
    '',
    '【第 3 步】验证连通性',
    '    node scripts/imagegen.js check',
    '',
    '  check 会调用 /models 列出可用模型，确认 gpt-image-2.6-sunburst 存在且密钥有效。',
    '  若返回 401 → 密钥错误；403 → 密钥无该模型权限；404 → Base URL 路径写错（多数应为 .../v1）。',
    '',
    '【第 4 步】直接生成（画幅与档位可省略）',
    '    node scripts/imagegen.js generate --prompt "..."',
    '    node scripts/imagegen.js generate --prompt "..." --ratio 16:9 --tier 2k   # 需要特定画幅时再传',
    '',
    bar,
    '',
  ];
  process.stderr.write(lines.join('\n'));
}

/* ============================ HTTP 客户端 ============================ */

class ApiError extends Error {
  constructor(status, body, message) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function apiRequest(cfg, endpoint, { method = 'GET', body, form, timeoutMs = 60000 } = {}) {
  const url = `${cfg.baseUrl}${endpoint}`;
  const headers = { Authorization: `Bearer ${cfg.apiKey}` };
  let payload;
  if (form) {
    payload = form; // fetch 自动设置 multipart 边界
  } else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new ApiError(0, null, `请求超时（${Math.round(timeoutMs / 1000)}s）：${url}`);
    }
    throw new ApiError(0, null, `网络请求失败：${err.message}\n请检查网络、代理与 Base URL 是否正确`);
  }

  const text = await resp.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = text; }

  if (!resp.ok) {
    const detail = parsed && parsed.error
      ? (parsed.error.message || JSON.stringify(parsed.error))
      : (typeof parsed === 'string' ? parsed : JSON.stringify(parsed));
    throw new ApiError(resp.status, parsed, `接口返回 ${resp.status}：${detail}`);
  }
  return parsed;
}

/* ============================ 命令实现 ============================ */

async function cmdSetup(opts) {
  const existing = readConfigFile();
  let apiKey = opts.apiKey || '';
  let baseUrl = opts.baseUrl || existing.base_url || '';
  let model = opts.model || existing.model || DEFAULT_MODEL;

  const interactive = !opts.apiKey && process.stdin.isTTY && !opts.nonInteractive;

  if (interactive) {
    log('=== image-generation 配置向导 ===');
    log('');
    if (existing.api_key) log(`检测到已有密钥：${maskKey(existing.api_key)}（直接回车保留）`);
    log('');
    log('请先确认服务来源：OpenAI 官方 / 第三方中转平台 / 自建网关。');
    log('Base URL 一般形如 https://<域名>/v1');
    log('');

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const keyAnswer = (await rl.question('请输入 API Key（sk-...，回车保留原值）：')).trim();
      if (keyAnswer) apiKey = keyAnswer;
      const urlAnswer = (await rl.question('请输入 Base URL（回车保留原值）：')).trim();
      if (urlAnswer) baseUrl = urlAnswer;
      const modelAnswer = (await rl.question(`请输入模型名（默认 ${DEFAULT_MODEL}）：`)).trim();
      if (modelAnswer) model = modelAnswer;
    } finally {
      rl.close();
    }
  }

  if (!baseUrl) {
    die(
      '缺少 Base URL。\n' +
      '请用 --base-url 指定，例如：--base-url https://api.example.com/v1\n' +
      '（平台用法详见 setup --help）',
      EXIT_USAGE
    );
  }
  if (!apiKey) {
    printNoKeyGuide(existing);
    process.exit(EXIT_NO_KEY);
  }
  if (!/^sk-|^[A-Za-z0-9_\-]{16,}$/.test(apiKey)) {
    log('⚠️  密钥格式看起来不像常见的 sk-...，仍将继续保存。');
  }

  writeConfigFile({
    ...existing,
    api_key: apiKey,
    base_url: baseUrl.replace(/\/+$/, ''),
    model,
  });

  log(`[ok] 配置已写入 ${CONFIG_FILE}`);
  log(`     base_url : ${baseUrl}`);
  log(`     model    : ${model}`);
  log(`     api_key  : ${maskKey(apiKey)}`);
  log('');
  log('下一步：运行 node scripts/imagegen.js check 验证连通性。');
}

async function cmdCheck(opts) {
  const cfg = resolveConfig(opts);
  log('=== 配置检查 ===');
  log(`  Base URL : ${cfg.baseUrl}`);
  log(`  模型     : ${cfg.model}`);
  log(`  API Key  : ${maskKey(cfg.apiKey)}  (来源: ${describeKeySource(opts)})`);
  log('');

  if (!cfg.apiKey) {
    printNoKeyGuide(cfg.fileConfig);
    process.exit(EXIT_NO_KEY);
  }

  try {
    const data = await apiRequest(cfg, '/models', { timeoutMs: 30000 });
    const models = Array.isArray(data) ? data : (data && data.data) || [];
    log(`[ok] 鉴权成功，可用模型 ${models.length} 个`);
    const hit = models.filter((m) => String(m.id || '').includes('gpt-image'));
    if (hit.length) {
      log('');
      log('  图像模型：');
      for (const m of hit) log(`    - ${m.id}`);
      if (!hit.some((m) => m.id === cfg.model)) {
        log('');
        log(`  ⚠️  未找到 ${cfg.model}，请把 --model 设为上面列表中的名称，或确认平台已挂载该模型。`);
      }
    } else {
      log('');
      log('  ⚠️  模型列表中未出现 gpt-image*，请确认该平台提供 gpt-image-2.6-sunburst。');
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      log('[warn] /models 返回 404：部分中转站未开放该接口，不能据此判定密钥无效。');
      log('       可直接用一次真实生图请求验证。');
      return;
    }
    log(`[error] ${err.message}`);
    process.exit(EXIT_API_ERROR);
  }
}

function describeKeySource(opts) {
  if (opts.apiKey) return '命令行参数';
  if (process.env.GPT_IMAGE_API_KEY) return '环境变量 GPT_IMAGE_API_KEY';
  if (process.env.OPENAI_API_KEY) return '环境变量 OPENAI_API_KEY';
  if (readConfigFile().api_key) return `配置文件 ${CONFIG_FILE}`;
  return '未设置';
}

function cmdRatios(opts) {
  const requested = String(opts.tier || '').trim().toLowerCase();
  // `--tier all` 一次列出三档，方便直接向用户展示 1K / 2K / 4K 的差异
  if (requested === 'all') {
    log('=== 可选画幅 · 全部档位 ===');
    log('');
    for (const tier of Object.keys(TIER_TARGETS)) {
      printRatioTable(tier);
    }
    log('  提示：不传 --tier 时默认用 2k 档。');
    return;
  }
  const tier = requested || '2k';
  if (!TIER_TARGETS[tier]) {
    die(`档位非法：${tier}（可选：${Object.keys(TIER_TARGETS).join(' / ')} / all）`);
  }
  printRatioTable(tier);
}

function printRatioTable(tier) {
  log(`--- ${TIER_DESC[tier]}（--tier ${tier}）---`);
  log('');
  log('  比例      像素尺寸        用途参考');
  log('  --------  --------------  ----------------------------------');
  const USAGE = {
    '1:1': '头像 / 图标 / 商品白底图 / 社媒方图',
    '3:2': '横版主视觉 / 摄影构图',
    '2:3': '竖版海报 / 手机壁纸 / 小红书封面',
    '16:9': '视频封面 / PPT / 横幅 / B站封面',
    '9:16': '短视频封面 / 竖屏信息流',
    '4:3': '经典横构图 / 文档插图',
    '3:4': '经典竖构图 / 电商详情页',
    '2:1': '宽banner / 网页头图',
    '1:2': '窄长图 / 竖向拼接素材',
  };
  for (const [key, [w, h]] of Object.entries(NICE_SIZES[tier])) {
    log(`  ${key.padEnd(9)} ${`${w}x${h}`.padEnd(15)} ${USAGE[key] || ''}`);
  }
  log('');
  log(`  自定义比例同样可用，例如 --ratio 5:4（自动对齐到 ${GRID}px 网格并满足像素上下限）`);
  log(`  特殊值 --ratio auto 表示由模型自行决定画幅（服务端返回 auto，兼容性最好但不可控）`);
}

function buildSizeOption(opts) {
  // 返回 { mode: 'auto' | 'ratio' | 'size', size, ratio, width, height }
  try {
    if (opts.size) {
      const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(String(opts.size).trim());
      if (!m) fail(`无法解析 --size：${opts.size}（正确写法如 1536x1024）`);
      const width = parseInt(m[1], 10);
      const height = parseInt(m[2], 10);
      validateSize(width, height);
      return { mode: 'size', width, height, size: `${width}x${height}` };
    }
    if (opts.ratio) {
      if (String(opts.ratio).trim().toLowerCase() === 'auto') {
        return { mode: 'auto', size: 'auto' };
      }
      // 比例靠档位换算像素；档位未指定时用默认档（2K）
      const tier = resolveTier(opts.tier);
      const ratio = parseRatio(opts.ratio);
      const resolved = resolveSize(ratio, tier);
      validateSize(resolved.width, resolved.height);
      return {
        mode: 'ratio',
        ratio: resolved.label,
        tier,
        width: resolved.width,
        height: resolved.height,
        size: `${resolved.width}x${resolved.height}`,
        exact: resolved.exact,
      };
    }
    // 既没给比例也没给尺寸：按默认比例 + 默认档换算，不要求用户确认
    const tier = resolveTier(opts.tier);
    const ratio = parseRatio(DEFAULT_RATIO);
    const resolved = resolveSize(ratio, tier);
    validateSize(resolved.width, resolved.height);
    return {
      mode: 'ratio',
      ratio: resolved.label,
      tier,
      width: resolved.width,
      height: resolved.height,
      size: `${resolved.width}x${resolved.height}`,
      exact: resolved.exact,
      defaulted: true,
    };
  } catch (err) {
    if (err && err.userFacing) throw err;
    fail(`画幅参数不合法：${err.message}\n\n提示：可用 --ratio 16:9 / --ratio 1:1 / --size 1536x1024\n` +
         `运行 node scripts/imagegen.js ratios 查看完整对照表。`);
  }
  return null;
}

/**
 * 解析清晰度档位。
 * 未指定时回落到默认档（2K），不再要求上层先向用户确认。
 */
function resolveTier(rawTier) {
  const tier = String(rawTier || '').trim().toLowerCase() || DEFAULT_TIER;
  if (!TIER_TARGETS[tier]) {
    die(`--tier 只能是 1k / 2k / 4k，当前：${rawTier}`);
  }
  return tier;
}

async function cmdGenerate(opts) {
  const cfg = resolveConfig(opts);
  if (!cfg.apiKey) {
    printNoKeyGuide(cfg.fileConfig);
    process.exit(EXIT_NO_KEY);
  }
  if (!opts.prompt || !String(opts.prompt).trim()) {
    die('缺少 --prompt（图片描述）。');
  }

  // 档位未指定时用默认 2K
  const tier = resolveTier(opts.tier);

  const sizeOpt = buildSizeOption(opts);
  if (sizeOpt.defaulted) {
    log(`  未指定画幅，按默认值生成：${DEFAULT_RATIO} · ${tier.toUpperCase()}（${sizeOpt.size}）`);
  }

  const n = Number(opts.n || 1);
  if (!Number.isInteger(n) || n < 1 || n > 10) die('--n 必须是 1–10 的整数。');
  const quality = opts.quality || 'high';
  if (!['low', 'medium', 'high', 'auto'].includes(quality)) {
    die('--quality 只能是 low / medium / high / auto。');
  }
  const outputFormat = opts.format || 'png';
  if (!['png', 'jpeg', 'webp'].includes(outputFormat)) {
    die('--format 只能是 png / jpeg / webp。');
  }

  const body = {
    model: cfg.model,
    prompt: String(opts.prompt),
    n,
    size: sizeOpt.size,
    quality,
    output_format: outputFormat,
  };
  if (opts.background) {
    if (!['auto', 'transparent', 'opaque'].includes(opts.background)) {
      die('--background 只能是 auto / transparent / opaque。');
    }
    body.background = opts.background;
  }
  if (opts.compression != null && outputFormat !== 'png') {
    const c = Number(opts.compression);
    if (!Number.isInteger(c) || c < 0 || c > 100) die('--compression 必须是 0–100 的整数。');
    body.output_compression = c;
  }
  if (opts.moderation) body.moderation = opts.moderation;

  const outDir = path.resolve(opts.outputDir || DEFAULT_OUTPUT_DIR);
  const meta = {
    endpoint: `${cfg.baseUrl}/images/generations`,
    model: body.model,
    size: body.size,
    ratio: sizeOpt.mode === 'ratio' ? sizeOpt.ratio : (sizeOpt.mode === 'auto' ? 'auto' : 'custom'),
    tier,
    quality: body.quality,
    n: body.n,
    output_format: body.output_format,
    prompt: body.prompt,
  };

  if (opts.dryRun) {
    log('=== dry-run（未发起请求）===');
    log(JSON.stringify(meta, null, 2));
    return;
  }

  log('=== 发起生成请求 ===');
  log(`  模型 ${body.model} · 档位 ${tier.toUpperCase()} · 尺寸 ${body.size} · 质量 ${body.quality} · 数量 ${body.n}`);
  log(`  输出目录 ${outDir}`);
  log('');

  let resp;
  try {
    resp = await apiRequest(cfg, '/images/generations', {
      method: 'POST',
      body,
      timeoutMs: Number(opts.timeout || 600) * 1000,
    });
  } catch (err) {
    log(`[error] ${err.message}`);
    process.exit(EXIT_API_ERROR);
  }

  const saved = saveImages(resp, outDir, body.output_format);
  const usage = resp && resp.usage ? resp.usage : null;

  log('');
  log(`[ok] 已保存 ${saved.length} 张图片 → ${outDir}`);
  for (const s of saved) log(`     ${s}`);
  if (usage) {
    log('');
    log(`  token 用量：input ${usage.input_tokens ?? '-'} / output ${usage.output_tokens ?? '-'} / total ${usage.total_tokens ?? '-'}`);
  }

  if (opts.json) {
    log('');
    log(JSON.stringify({ ...meta, output_dir: outDir, files: saved, usage }, null, 2));
  }
}

async function cmdEdit(opts) {
  const cfg = resolveConfig(opts);
  if (!cfg.apiKey) {
    printNoKeyGuide(cfg.fileConfig);
    process.exit(EXIT_NO_KEY);
  }
  if (!opts.prompt || !String(opts.prompt).trim()) die('缺少 --prompt（编辑要求）。');
  const images = opts.image || [];
  if (!images.length) die('缺少 --image（至少一张参考图）。');
  for (const p of images) {
    if (!fs.existsSync(p)) die(`参考图不存在：${p}`);
  }

  // 档位与画幅都有默认值，未指定时不再拦截
  const tier = resolveTier(opts.tier);

  const sizeOpt = buildSizeOption(opts);
  if (sizeOpt.defaulted) {
    log(`  未指定画幅，按默认值编辑：${DEFAULT_RATIO} · ${tier.toUpperCase()}（${sizeOpt.size}）`);
  }

  const quality = opts.quality || 'high';
  const outputFormat = opts.format || 'png';

  const form = new FormData();
  form.append('model', cfg.model);
  form.append('prompt', String(opts.prompt));
  form.append('n', String(opts.n || 1));
  form.append('size', sizeOpt.size);
  form.append('quality', quality);
  form.append('output_format', outputFormat);
  if (opts.background) form.append('background', opts.background);
  if (opts.inputFidelity) form.append('input_fidelity', opts.inputFidelity);

  // 单图用 image，多图用 image[]（兼容 OpenAI 官方与主流中转站）
  const field = opts.imageField || (images.length > 1 ? 'image[]' : 'image');
  for (const p of images) {
    const buf = fs.readFileSync(p);
    const mime = MIME_BY_EXT[path.extname(p).toLowerCase()] || 'image/png';
    form.append(field, new Blob([buf], { type: mime }), path.basename(p));
  }

  const outDir = path.resolve(opts.outputDir || DEFAULT_OUTPUT_DIR);

  if (opts.dryRun) {
    log('=== dry-run（未发起请求）===');
    log(JSON.stringify({
      endpoint: `${cfg.baseUrl}/images/edits`,
      model: cfg.model,
      size: sizeOpt.size,
      quality,
      images,
      field,
      output_format: outputFormat,
    }, null, 2));
    return;
  }

  log('=== 发起编辑请求 ===');
  log(`  模型 ${cfg.model} · 档位 ${tier.toUpperCase()} · 尺寸 ${sizeOpt.size} · 参考图 ${images.length} 张 · 字段 ${field}`);
  log('');

  let resp;
  try {
    resp = await apiRequest(cfg, '/images/edits', {
      method: 'POST',
      form,
      timeoutMs: Number(opts.timeout || 600) * 1000,
    });
  } catch (err) {
    log(`[error] ${err.message}`);
    if (err.status === 400 && images.length > 1) {
      log('提示：部分中转站只接受 image 字段（而非 image[]），可加 --image-field image 重试。');
    }
    process.exit(EXIT_API_ERROR);
  }

  const saved = saveImages(resp, outDir, outputFormat);
  log('');
  log(`[ok] 已保存 ${saved.length} 张图片 → ${outDir}`);
  for (const s of saved) log(`     ${s}`);
}

function saveImages(resp, outDir, outputFormat) {
  const items = (resp && resp.data) || [];
  if (!items.length) {
    die('响应中没有图片数据（data 为空）。可能是被内容审核拦截或上游异常。');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const saved = [];

  items.forEach((item, idx) => {
    const ext = EXT_BY_FORMAT[outputFormat] || 'png';
    const name = `image-generation_${stamp}_${String(idx + 1).padStart(2, '0')}.${ext}`;
    const outPath = path.join(outDir, name);
    if (item.b64_json) {
      fs.writeFileSync(outPath, Buffer.from(item.b64_json, 'base64'));
      saved.push(outPath);
    } else if (item.url) {
      // URL 形式：可能是 data: base64，也可能是真实 http(s) 链接
      if (item.url.startsWith('data:')) {
        const base64 = item.url.slice(item.url.indexOf(',') + 1);
        fs.writeFileSync(outPath, Buffer.from(base64, 'base64'));
        saved.push(outPath);
      } else {
        // 同步下载远程图片
        try {
          const r = fetchSync(item.url);
          fs.writeFileSync(outPath, r);
          saved.push(outPath);
        } catch (err) {
          process.stderr.write(`  跳过第 ${idx + 1} 张：下载 URL 失败（${err.message}）\n`);
        }
      }
    } else {
      process.stderr.write(`  跳过第 ${idx + 1} 张：响应中没有 b64_json / url\n`);
    }
  });

  if (!saved.length) die('所有图片项均缺少可写数据。');
  return saved;
}

/** 同步下载二进制内容（Node 18+ 提供 fetch 但无同步版本，故用子进程 curl 兜底） */
function fetchSync(url) {
  const { execFileSync } = require('child_process');
  return execFileSync('curl', ['-sSL', '--max-time', '120', url], {
    maxBuffer: 200 * 1024 * 1024,
  });
}

/* ============================ CLI 解析 ============================ */

function parseArgs(argv) {
  const opts = { _: [] };
  const ALIAS = {
    p: 'prompt', r: 'ratio', q: 'quality', n: 'n', t: 'tier', f: 'format',
    o: 'outputDir', b: 'baseUrl', k: 'apiKey', m: 'model', s: 'size',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (arg === '-h') { opts.help = true; continue; }
      if (arg === '-v') { opts.verbose = true; continue; }
      if (arg.startsWith('-') && arg.length > 1) {
        const key = ALIAS[arg.slice(1)];
        if (!key) die(`未知选项：${arg}`);
        const next = argv[++i];
        if (next === undefined) die(`选项 ${arg} 缺少取值`);
        opts[key] = next;
        continue;
      }
      opts._.push(arg);
      continue;
    }
    let key = arg.slice(2);
    let val = null;
    const eq = key.indexOf('=');
    if (eq !== -1) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    // 允许重复传入的选项：--image a.png --image b.png
    const REPEATABLE = new Set(['image']);
    const assign = (k, v) => {
      if (REPEATABLE.has(k)) {
        if (!Array.isArray(opts[k])) opts[k] = [];
        opts[k].push(v);
      } else {
        opts[k] = v;
      }
    };
    if (val === null) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        assign(camel, true);
      } else {
        assign(camel, next);
        i++;
      }
    } else {
      assign(camel, val);
    }
  }
  return opts;
}

const HELP = `
image-generation — 通过 OpenAI 兼容接口调用 gpt-image-2.6-sunburst

用法：
  node imagegen.js <command> [options]

命令：
  setup                 配置 API Key 与 Base URL（交互式向导）
  check                 验证密钥与 Base URL 连通性，列出可用图像模型
  ratios                列出可选画幅比例与对应像素尺寸（--tier all 列出三档）
  generate              文生图
  edit                  基于参考图编辑 / 图生图

通用选项：
  --base-url <url>      API 根地址，通常形如 https://<域名>/v1
  --api-key <key>       API Key（sk-...）
  --model <name>        模型名，默认 gpt-image-2.6-sunburst
  --verbose             输出更多细节

画幅选项（generate / edit，都可省略）：
  --ratio <r>           比例，如 16:9 / 1:1 / 5:4，或 auto，默认 1:1
  --tier <1k|2k|4k>     清晰度档位，默认 2k
  --size <WxH>          直接指定像素尺寸（优先于 --ratio）

  注意：比例与档位都有默认值，直接给 --prompt 就能生成。

generate 选项：
  --prompt <text>       图片描述（必填）
  --n <1-10>            生成数量，默认 1
  --quality <q>         low | medium | high | auto，默认 high
  --format <fmt>        png | jpeg | webp，默认 png
  --background <b>      auto | transparent | opaque
  --compression <0-100> jpeg / webp 压缩强度
  --output-dir <dir>    输出目录，默认 ./image-generation-output
  --dry-run             只打印将要发送的请求，不实际调用
  --json                结束后额外输出 JSON 结果

edit 选项：
  --prompt <text>       编辑要求（必填）
  --image <path>        参考图，可重复传入多张
  --image-field <name>  multipart 字段名，默认单图 image / 多图 image[]
  --input-fidelity <v>  high | low
  其余同 generate
`;

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  const command = opts._[0];

  if (opts.help || !command) {
    log(HELP);
    process.exit(command ? EXIT_OK : EXIT_USAGE);
  }

  switch (command) {
    case 'setup': return cmdSetup(opts);
    case 'check': return cmdCheck(opts);
    case 'ratios': return cmdRatios(opts);
    case 'generate': return cmdGenerate(opts);
    case 'edit': return cmdEdit(opts);
    default:
      die(`未知命令：${command}\n\n${HELP}`);
  }
}

main().catch((err) => {
  if (err && err.userFacing) {
    process.stderr.write(`[error] ${err.message}\n`);
    process.exit(err.exitCode || EXIT_USAGE);
  }
  if (err instanceof ApiError) {
    process.stderr.write(`[error] ${err.message}\n`);
    process.exit(EXIT_API_ERROR);
  }
  process.stderr.write(`[fatal] ${err && err.message ? err.message : err}\n`);
  if (process.env.GPT_IMAGE_DEBUG) {
    process.stderr.write(String(err && err.stack ? err.stack : '') + '\n');
  }
  process.exit(EXIT_API_ERROR);
});

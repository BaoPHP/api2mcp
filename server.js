#!/usr/bin/env node
'use strict';

// api2mcp v0.2.0 — 把 OpenAPI 3.x 定义转成可调用的 MCP Server
// 零依赖 Node.js 18+；stdio newline-delimited JSON-RPC；stdout 仅协议消息。
// v0.2：环境变量密钥注入、securitySchemes 识别、错误体解析、
//       5xx/429 指数退避重试、stderr 请求日志、OpenAPI 3.1 类型数组。

const fs = require('fs');
const path = require('path');

const SERVER_NAME = 'api2mcp';
const SERVER_VERSION = '0.2.0';
const PROTOCOL_VERSION = '2025-06-18';
const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function log(msg) { process.stderr.write(`[api2mcp] ${msg}\n`); }

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// ---------------------------------------------------------------------------
// 命令行参数
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    spec: null,
    baseUrl: null,
    name: null,
    header: [],
    allowWrite: false,
    timeoutMs: 15000,
    secret: [],
    retry: 0,
    retryDelayMs: 500,
    verbose: false,
    emit: null,
    tools: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少值`);
      return argv[++i];
    };
    if (a === '--spec') opts.spec = next();
    else if (a === '--base-url') opts.baseUrl = next();
    else if (a === '--name') opts.name = next();
    else if (a === '--header') opts.header.push(next());
    else if (a === '--allow-write') opts.allowWrite = true;
    else if (a === '--timeout') opts.timeoutMs = parseInt(next(), 10);
    else if (a === '--secret') opts.secret.push(next());
    else if (a === '--retry') opts.retry = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === '--retry-delay') opts.retryDelayMs = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--emit') opts.emit = next();
    else if (a === '--tools') opts.tools = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  return opts;
}

function parseHeaders(list) {
  const out = {};
  for (const item of list) {
    const idx = item.indexOf(':');
    if (idx < 1) throw new Error(`--header 格式应为 "Name: value"，收到：${item}`);
    out[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
  }
  return out;
}

// --secret "Name=$ENV_VAR"：值从环境变量读取，绝不写进生成物 / 配置文件。
// 支持两种写法：
//   --secret "Authorization=$MY_TOKEN"      取 process.env.MY_TOKEN
//   --secret "Authorization=Bearer $MY_TOKEN" 取 "Bearer " + env
function parseSecrets(list) {
  const out = {};
  for (const item of list) {
    const idx = item.indexOf('=');
    if (idx < 1) throw new Error(`--secret 格式应为 "Name=$ENV_VAR"，收到：${item}`);
    const name = item.slice(0, idx).trim();
    const template = item.slice(idx + 1).trim();
    const value = template.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, envName) => {
      const v = process.env[envName];
      if (v === undefined) throw new Error(`环境变量 ${envName} 未设置（--secret ${name}）`);
      return v;
    });
    out[name] = value;
  }
  return out;
}

// 识别 OpenAPI securitySchemes，给出"需要配置鉴权"的提示（不擅自猜测值）。
function detectAuthRequirements(spec) {
  const schemes = (spec.components && spec.components.securitySchemes) || {};
  const schemeNames = Object.keys(schemes);
  if (!schemeNames.length) return [];
  const out = [];
  for (const name of schemeNames) {
    const s = schemes[name] || {};
    if (s.type === 'http' && /^bearer$/i.test(s.scheme || '')) {
      out.push({ name, type: 'bearer', hint: `--secret "Authorization=Bearer $TOKEN"` });
    } else if (s.type === 'apiKey') {
      out.push({ name, type: 'apiKey', location: s.in || 'header', param: s.name || '', hint: `--secret "${s.name || 'X-API-Key'}=$TOKEN"` });
    } else if (s.type === 'oauth2') {
      out.push({ name, type: 'oauth2', hint: `--secret "Authorization=Bearer $TOKEN"` });
    } else {
      out.push({ name, type: s.type || 'unknown', hint: `--header "Name: value"` });
    }
  }
  return out;
}

function printHelp() {
  process.stdout.write([
    `api2mcp v${SERVER_VERSION} — 把 OpenAPI 定义转成 MCP Server`,
    '',
    '用法：',
    '  node server.js --spec <openapi.json> [--base-url <url>] [options]',
    '',
    '选项：',
    '  --spec <path>        OpenAPI 3.x JSON 文件路径（必填）',
    '  --base-url <url>     API 根地址；未填时取 spec.servers[0].url',
    '  --name <name>        Server 名称，默认取自 spec.info.title',
    '  --header "K: V"      注入请求头，可重复（明文，用于非敏感头）',
    '  --secret "K=$ENV"    从环境变量读取密钥注入请求头（不落盘，推荐）',
    '                       例：--secret "Authorization=Bearer $TOKEN"',
    '  --allow-write        允许生成 POST/PUT/DELETE/PATCH 工具（默认仅只读）',
    '  --timeout <ms>       HTTP 超时，默认 15000',
    '  --retry <n>          5xx/429 重试次数，默认 0（指数退避）',
    '  --retry-delay <ms>   重试初始退避，默认 500',
    '  --verbose            stderr 输出每次请求方法与 URL（不打印密钥）',
    '  --emit <dir>         生成独立可运行的 server.js 到指定目录',
    '  --tools              列出将生成的工具后退出（用于验收）',
    '',
    '说明：默认只暴露 GET/HEAD/OPTIONS 工具。写操作需显式加 --allow-write。'
  ].join('\n') + '\n');
}

// ---------------------------------------------------------------------------
// OpenAPI 解析
// ---------------------------------------------------------------------------

function toolNameFromOperationId(operationId) {
  let rawName = String(operationId || '').replace(/^\//, '');
  const parts = rawName.split('_');
  if (parts.length >= 3 && /^(get|post|put|delete|patch|head|options)$/i.test(parts[parts.length - 1])) {
    rawName = parts.slice(0, 2).join('_').replace(/_+$/, '') || rawName;
  }
  return rawName;
}

function safeToolName(raw, used) {
  let name = String(raw || 'api')
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase() || 'api';
  if (!/^[a-z]/.test(name)) name = `api_${name}`;
  if (used.has(name)) {
    let i = 2;
    while (used.has(`${name}_${i}`)) i++;
    name = `${name}_${i}`;
  }
  used.add(name);
  return name;
}

function resolveSchema(schema, spec, depth) {
  if (!schema || depth > 10) return { type: 'object' };
  if (schema.$ref && schema.$ref.startsWith('#/')) {
    const parts = schema.$ref.slice(2).split('/');
    let node = spec;
    for (const p of parts) node = node && node[p];
    if (!node) return { type: 'object' };
    return Object.assign({}, resolveSchema(node, spec, depth + 1), { description: schema.description || node.description });
  }
  if (Array.isArray(schema.allOf)) {
    const merged = { type: 'object', properties: {}, required: [] };
    for (const part of schema.allOf) {
      const r = resolveSchema(part, spec, depth + 1);
      if (r.properties) Object.assign(merged.properties, r.properties);
      if (r.required) merged.required.push(...r.required);
      if (r.type && r.type !== 'object') merged.type = r.type;
    }
    merged.required = Array.from(new Set(merged.required));
    if (!merged.required.length) delete merged.required;
    if (schema.description) merged.description = schema.description;
    return merged;
  }
  // FastAPI / Pydantic 用 anyOf 表达可选字段：{"anyOf":[{type:integer},{type:null}]}。
  // 取第一个非 null 分支作为主类型，含 null 分支则标记 nullable。
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const branches = schema.anyOf || schema.oneOf;
    const nonNull = branches.filter(b => b && b.type !== 'null' && !(Array.isArray(b.type) && b.type.indexOf('null') !== -1));
    const primary = nonNull.length ? nonNull[0] : branches[0];
    const resolved = primary ? resolveSchema(primary, spec, depth + 1) : { type: 'string' };
    if (branches.length !== nonNull.length) resolved.nullable = true;
    if (schema.description && !resolved.description) resolved.description = schema.description;
    return resolved;
  }
  const out = {};
  for (const key of ['type', 'description', 'enum', 'items', 'properties', 'required', 'format', 'default', 'nullable', 'minimum', 'maximum', 'minLength', 'maxLength']) {
    if (schema[key] === undefined) continue;
    if (key === 'items') out.items = resolveSchema(schema.items, spec, depth + 1);
    else if (key === 'properties') {
      out.properties = {};
      for (const [k, v] of Object.entries(schema.properties)) out.properties[k] = resolveSchema(v, spec, depth + 1);
    } else out[key] = schema[key];
  }
  // OpenAPI 3.1 用 type 数组表达可空，如 type: ["string","null"]；
  // 3.0 用 nullable: true。统一转成 JSON Schema 兼容的 type（取第一个非空类型）。
  if (Array.isArray(out.type)) {
    const nonNull = out.type.filter(t => t !== 'null');
    out.type = nonNull.length ? nonNull[0] : 'string';
    if (nonNull.length !== out.type.length || schema.type.includes('null')) out.nullable = true;
  }
  return out;
}

function operationInputSchema(op, spec) {
  const properties = {};
  const required = [];
  const locations = {};

  for (const p of (op.parameters || [])) {
    if (!p || !p.name) continue;
    properties[p.name] = resolveSchema(p.schema || {}, spec, 0);
    if (p.description && !properties[p.name].description) properties[p.name].description = p.description;
    locations[p.name] = p.in || 'query';
    if (p.required) required.push(p.name);
  }

  const body = op.requestBody;
  if (body) {
    const content = body.content || {};
    const jsonKey = Object.keys(content).find(k => k.toLowerCase().includes('json')) || Object.keys(content)[0];
    if (jsonKey && content[jsonKey] && content[jsonKey].schema) {
      const schema = resolveSchema(content[jsonKey].schema, spec, 0);
      if (schema.type === 'object' && schema.properties) {
        for (const [k, v] of Object.entries(schema.properties)) {
          properties[k] = Object.assign({ description: '请求体字段' }, v);
          locations[k] = 'body';
        }
        if (schema.required) for (const k of schema.required) if (!required.includes(k)) required.push(k);
      } else {
        properties.body = Object.assign({ description: '请求体' }, schema);
        locations.body = 'bodyRaw';
      }
      // requestBody.required 表示"请求体整体必填"，字段是否必填由 schema.required 决定。
      // 非对象请求体（bodyRaw）才把 body 本身标为必填。
      if (body.required && !(schema.type === 'object' && schema.properties) && !required.includes('body')) {
        required.push('body');
      }
    }
  }

  const schema = { type: 'object', properties };
  if (required.length) schema.required = required;
  return { schema, locations };
}

function buildTools(spec, opts) {
  const tools = [];
  const used = new Set();
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(item || {})) {
      const m = method.toLowerCase();
      if (!HTTP_METHODS.includes(m)) continue;
      if (!opts.allowWrite && !['get', 'head', 'options'].includes(m)) continue;
      const rawName = toolNameFromOperationId(op.operationId || `${m}_${p}`);
      const name = safeToolName(rawName, used);
      const { schema, locations } = operationInputSchema(op, spec);
      const desc = [op.summary || '', op.description || '', `${m.toUpperCase()} ${p}`].filter(Boolean).join(' — ').slice(0, 400);
      tools.push({
        name,
        description: desc,
        inputSchema: schema,
        _meta: { method: m, path: p, locations, operationId: op.operationId || null }
      });
    }
  }
  return tools;
}

// ---------------------------------------------------------------------------
// HTTP 调用
// ---------------------------------------------------------------------------

function substitutePath(tpl, args) {
  return tpl.replace(/\{([^}]+)\}/g, (_, key) => {
    const v = args[key];
    return v === undefined || v === null ? `{${key}}` : encodeURIComponent(String(v));
  });
}

function buildRequest(tool, args, opts) {
  const meta = tool._meta;
  let url = opts.baseUrl.replace(/\/+$/, '') + substitutePath(meta.path, args);
  const query = new URLSearchParams();
  const body = {};
  let hasBody = false;
  const headers = Object.assign({ Accept: 'application/json' }, opts.headers);

  for (const [key, value] of Object.entries(args || {})) {
    if (value === undefined || value === null) continue;
    const loc = meta.locations[key];
    if (loc === 'path' || loc === 'header') continue;
    if (loc === 'query') query.append(key, String(value));
    else if (loc === 'body') { body[key] = value; hasBody = true; }
    else if (loc === 'bodyRaw') { headers['Content-Type'] = 'application/json'; return { url, headers, body: JSON.stringify(value), method: meta.method }; }
  }
  if (query.toString()) url += (url.includes('?') ? '&' : '?') + query.toString();
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
    return { url, headers, body: JSON.stringify(body), method: meta.method };
  }
  return { url, headers, body: null, method: meta.method };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 把上游错误体解析成结构化信息，方便智能体理解"为什么失败"而不只是拿到一个状态码。
function parseErrorBody(status, text) {
  let payload;
  try { payload = JSON.parse(text); } catch { payload = text; }
  let message = '';
  if (payload && typeof payload === 'object') {
    message = payload.detail || payload.message || payload.error || payload.title || '';
    if (!message && typeof payload.error === 'object') message = payload.error.message || '';
  } else if (typeof payload === 'string') {
    message = payload.slice(0, 500);
  }
  return { status, message: String(message).slice(0, 1000), body: payload };
}

async function invoke(tool, args, opts) {
  const req = buildRequest(tool, args, opts);
  const endpoint = `${req.method.toUpperCase()} ${req.url}`;
  let lastErr = null;
  const maxAttempts = opts.retry + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    try {
      if (opts.verbose) log(`→ attempt ${attempt}/${maxAttempts} ${req.method.toUpperCase()} ${req.url}`);
      const res = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: controller.signal
      });
      const text = await res.text();

      // 可重试状态：5xx / 429 / 408 等，且还有重试机会
      if (RETRYABLE_STATUS.has(res.status) && attempt < maxAttempts) {
        const retryAfter = res.headers.get('retry-after');
        let delay = opts.retryDelayMs * Math.pow(2, attempt - 1);
        if (retryAfter) {
          const secs = Number(retryAfter);
          if (Number.isFinite(secs)) delay = Math.max(delay, secs * 1000);
        }
        if (opts.verbose) log(`↻ ${res.status}, retry in ${delay}ms`);
        clearTimeout(timer);
        await sleep(delay);
        continue;
      }

      let payload;
      try { payload = JSON.parse(text); } catch { payload = text; }
      const out = {
        status: res.status,
        ok: res.ok,
        endpoint,
        attempts: attempt,
        data: payload
      };
      if (!res.ok) out.error = parseErrorBody(res.status, text);
      if (opts.verbose) log(`← ${res.status} ${endpoint} (attempt ${attempt})`);
      return {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        isError: !res.ok
      };
    } catch (err) {
      lastErr = err;
      // 网络错误 / 超时也算可重试
      if (attempt < maxAttempts) {
        const delay = opts.retryDelayMs * Math.pow(2, attempt - 1);
        if (opts.verbose) log(`↻ network error (${err.message}), retry in ${delay}ms`);
        clearTimeout(timer);
        await sleep(delay);
        continue;
      }
      clearTimeout(timer);
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message, endpoint, attempts: attempt }, null, 2) }],
        isError: true
      };
    } finally { clearTimeout(timer); }
  }
  // 理论不可达，但保留兜底
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: lastErr ? lastErr.message : 'unknown', endpoint }, null, 2) }],
    isError: true
  };
}

// ---------------------------------------------------------------------------
// MCP 协议
// ---------------------------------------------------------------------------

function createRuntime(spec, opts) {
  const tools = buildTools(spec, opts);
  const publicTools = tools.map(t => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema
  }));
  const byName = new Map(tools.map(t => [t.name, t]));

  function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
  function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
  function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object') return;
    const id = msg.id;
    if (msg.method && msg.method.startsWith('notifications/')) return;
    switch (msg.method) {
      case 'initialize':
        ok(id, {
          protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: opts.name || SERVER_NAME, version: SERVER_VERSION }
        });
        return;
      case 'ping': ok(id, {}); return;
      case 'tools/list': ok(id, { tools: publicTools }); return;
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        const args = (msg.params && msg.params.arguments) || {};
        const tool = byName.get(name);
        if (!tool) { ok(id, { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true }); return; }
        ok(id, await invoke(tool, args, opts));
        return;
      }
      default:
        if (id !== undefined) fail(id, -32601, `Method not found: ${msg.method}`);
    }
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch (err) { fail(null, -32700, `Parse error: ${err.message}`); continue; }
      Promise.resolve(handle(msg)).catch(err => fail(msg && msg.id, -32603, `Internal error: ${err.message}`));
    }
  });
  process.stdin.on('end', () => process.exit(0));
  return tools;
}

// ---------------------------------------------------------------------------
// 生成独立 server.js
// ---------------------------------------------------------------------------

function emitServer(dir, specPath, opts) {
  fs.mkdirSync(dir, { recursive: true });
  const generator = fs.readFileSync(__filename, 'utf8');
  const target = path.join(dir, 'server.js');
  fs.writeFileSync(target, generator, 'utf8');
  const config = {
    spec: path.resolve(specPath),
    baseUrl: opts.baseUrl,
    name: opts.name,
    headers: parseHeaders(opts.header),
    // 只存密钥"模板"（含 $ENV 变量名），绝不存明文值；运行时重新从环境变量解析。
    secretTemplates: opts.secret || [],
    allowWrite: opts.allowWrite,
    timeoutMs: opts.timeoutMs,
    retry: opts.retry,
    retryDelayMs: opts.retryDelayMs
  };
  fs.writeFileSync(path.join(dir, 'api2mcp.config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8');
  const readme = [
    '# 生成的 MCP Server',
    '',
    `由 api2mcp 从 \`${path.resolve(specPath)}\` 生成。`,
    '',
    '启动：',
    '```bash',
    'node server.js',
    '```',
    '',
    '配置已写入 `api2mcp.config.json`。如需修改 API 地址或鉴权头，直接编辑该文件。',
    '',
    '## 密钥安全',
    '',
    '生成物里只保存密钥的**变量名模板**，不保存明文。启动前设置环境变量即可：',
    '',
    '```bash',
    '# Windows PowerShell:',
    '$env:MY_TOKEN = "your-secret"; node server.js',
    '# macOS / Linux:',
    'MY_TOKEN="your-secret" node server.js',
    '```',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'README.md'), readme, 'utf8');
  return target;
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function main() {
  let opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }

  // 生成目录里的 server.js 无参数启动：自动读取同目录的 api2mcp.config.json
  if (!opts.spec && isFile(path.join(process.cwd(), 'api2mcp.config.json'))) {
    const cfgPath = path.join(process.cwd(), 'api2mcp.config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    opts = {
      spec: cfg.spec,
      baseUrl: cfg.baseUrl,
      name: cfg.name,
      header: Object.entries(cfg.headers || {}).map(([k, v]) => `${k}: ${v}`),
      secret: cfg.secretTemplates || [],
      allowWrite: !!cfg.allowWrite,
      timeoutMs: cfg.timeoutMs || 15000,
      retry: cfg.retry || 0,
      retryDelayMs: cfg.retryDelayMs || 500,
      verbose: !!cfg.verbose
    };
  }
  if (!opts.spec) throw new Error('缺少 --spec 参数。运行 --help 查看用法。');

  const specPath = path.resolve(opts.spec);
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  if (!spec.openapi && !spec.swagger) throw new Error('不是有效的 OpenAPI 定义（缺少 openapi / swagger 字段）。');

  const serverUrl = (spec.servers && spec.servers[0] && spec.servers[0].url) || '';
  if (!opts.baseUrl && /^https?:\/\//.test(serverUrl)) opts.baseUrl = serverUrl;
  // 列工具不需要发请求，允许相对 server url 通过；真正调用时由 buildRequest 兜底校验
  if (!opts.baseUrl && !opts.tools) throw new Error('规范中没有绝对 baseUrl，请用 --base-url 指定。');
  // --secret 从环境变量解析，与 --header 合并；密钥明文只在内存中，不落盘。
  const secrets = parseSecrets(opts.secret);
  opts.headers = Object.assign(parseHeaders(opts.header), secrets);
  opts.name = opts.name || (spec.info && spec.info.title) || SERVER_NAME;

  if (opts.tools || opts.emit) {
    const tools = buildTools(spec, opts);
    if (opts.tools) {
      const lines = tools.map(t => `${t.name}\t${t._meta.method.toUpperCase()} ${t._meta.path}\t${t.description.split(' — ')[0]}`);
      const auth = detectAuthRequirements(spec);
      if (auth.length) {
        lines.push('');
        lines.push('# 该 API 声明了鉴权方案，调用前需配置：');
        for (const a of auth) lines.push(`#   ${a.name} (${a.type}${a.param ? `, ${a.location}:${a.param}` : ''}) → ${a.hint}`);
      }
      process.stdout.write(lines.join('\n') + '\n');
      return;
    }
    const target = emitServer(opts.emit, specPath, opts);
    log(`generated ${target}`);
    process.stdout.write(`generated ${target}\n`);
    return;
  }

  const tools = createRuntime(spec, opts);
  log(`loaded ${specPath} (${tools.length} tools, base=${opts.baseUrl}, write=${opts.allowWrite})`);
}

try { main(); }
catch (err) {
  process.stderr.write(`[api2mcp] fatal: ${err.message}\n`);
  process.exitCode = 1;
}

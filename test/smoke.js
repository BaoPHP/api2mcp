'use strict';

// 端到端验证：真实 MCP 协议 + OpenAPI 解析 + HTTP 转发（本地 mock，不依赖外网）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const PETSTORE = path.join(ROOT, 'examples', 'petstore.openapi.json');
const TIMEOUT = 10000;

class Client {
  constructor(proc) {
    this.proc = proc;
    this.pending = new Map();
    this.buffer = '';
    this.seq = 0;
    proc.stdout.on('data', chunk => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const h = this.pending.get(msg.id);
        if (h) { this.pending.delete(msg.id); clearTimeout(h.timer); h.resolve(msg); }
      }
    });
    proc.stderr.on('data', chunk => process.stderr.write(`[server] ${chunk}`));
  }
  request(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }, TIMEOUT);
      this.pending.set(id, { resolve, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  close() { this.proc.stdin.end(); }
}

function textOf(msg) {
  assert.ok(msg.result && Array.isArray(msg.result.content), `bad result: ${JSON.stringify(msg)}`);
  return msg.result.content.map(c => c.text || '').join('\n');
}

function makeCustomSpec() {
  return {
    openapi: '3.0.3',
    info: { title: 'Test API', version: '1.0.0' },
    servers: [{ url: 'http://127.0.0.1:0' }],
    paths: {
      '/items/{id}': {
        get: {
          operationId: 'getItem',
          summary: 'Get item',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'verbose', in: 'query', schema: { type: 'boolean' } }]
        },
        delete: { operationId: 'deleteItem', summary: 'Delete item', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] }
      },
      '/items': {
        post: {
          operationId: 'createItem',
          summary: 'Create item',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } } }
        }
      }
    }
  };
}

function startMock() {
  return new Promise(resolve => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ echo: req.url, method: req.method, body: body ? JSON.parse(body) : null, auth: req.headers['x-test-token'] || null }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

// 行为可控的 mock：按 URL 路径返回不同状态码 / 错误体 / Retry-After，并记录请求头。
function startBehaviorMock() {
  return new Promise(resolve => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        seen.push({ url: req.url, headers: req.headers });
        // /fail-twice: 前两次 500，第三次 200
        if (req.url.startsWith('/fail-twice')) {
          const prior = seen.filter(s => s.url.startsWith('/fail-twice')).length;
          if (prior < 3) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ detail: 'temporary upstream failure' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, attempts: prior }));
          return;
        }
        // /rate-limited: 第一次 429 带 Retry-After: 0，第二次 200
        if (req.url.startsWith('/rate-limited')) {
          const prior = seen.filter(s => s.url.startsWith('/rate-limited')).length;
          if (prior < 2) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
            res.end(JSON.stringify({ message: 'slow down' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        // /client-error: 400 带结构化错误体
        if (req.url.startsWith('/client-error')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'invalid id format', code: 'E_BAD_ID' }));
          return;
        }
        // /echo-auth: 回显收到的鉴权头
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authorization: req.headers.authorization || null, 'x-api-key': req.headers['x-api-key'] || null }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

function makeBehaviorSpec(port) {
  return {
    openapi: '3.1.0',
    info: { title: 'Behavior API', version: '1.0.0' },
    servers: [{ url: `http://127.0.0.1:${port}` }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
        apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' }
      }
    },
    paths: {
      '/fail-twice': { get: { operationId: 'failTwice', parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }] } },
      '/rate-limited': { get: { operationId: 'rateLimited' } },
      '/client-error': { get: { operationId: 'clientError' } },
      '/echo-auth': { get: { operationId: 'echoAuth' } },
      '/nullable': {
        get: { operationId: 'getNullable', parameters: [{ name: 'label', in: 'query', schema: { type: ['string', 'null'] } }] }
      }
    }
  };
}

// 带 Pydantic 风格 anyOf 的 spec，验证可选字段解析
function makeAnyOfSpec(port) {
  return {
    openapi: '3.1.0',
    info: { title: 'AnyOf API', version: '1.0.0' },
    servers: [{ url: `http://127.0.0.1:${port}` }],
    components: {
      schemas: {
        Payload: {
          type: 'object',
          required: ['text'],
          properties: {
            text: { type: 'string' },
            seed: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
            model: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }], default: 'a' }
          }
        }
      }
    },
    paths: {
      '/gen': { post: { operationId: 'generate',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Payload' } } } } } }
    }
  };
}

function spawnServer(args, cwd) {
  return spawn(process.execPath, [SERVER, ...args], { cwd: cwd || ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
}

async function main() {
  let passed = 0, failed = 0;
  const pass = n => { passed++; process.stdout.write(`PASS ${n}\n`); };
  const fail = (n, e) => { failed++; process.stdout.write(`FAIL ${n}: ${e.message}\n`); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api2mcp-e2e-'));

  // 源文件 UTF-8 校验
  try {
    for (const f of [SERVER, __filename, PETSTORE]) {
      new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(f));
    }
    pass('源文件 UTF-8 合法性');
  } catch (e) { fail('源文件 UTF-8 合法性', e); }

  // 本地 mock
  const mock = await startMock();
  const specPath = path.join(tmp, 'spec.json');
  const spec = makeCustomSpec();
  spec.servers = [{ url: `http://127.0.0.1:${mock.port}` }];
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');

  // 1. 默认只读
  let proc = spawnServer(['--spec', specPath, '--header', 'X-Test-Token: secret123']);
  let client = new Client(proc);
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
    assert.strictEqual(init.result.serverInfo.name, 'Test API');
    pass('initialize 握手与 spec 名称');
  } catch (e) { fail('initialize 握手与 spec 名称', e); }

  try {
    const list = await client.request('tools/list', {});
    const names = list.result.tools.map(t => t.name);
    assert.ok(names.includes('getitem'), `missing getitem: ${names}`);
    assert.ok(!names.includes('deleteitem'), 'write tool leaked in read-only mode');
    assert.ok(!names.includes('createitem'), 'write tool leaked in read-only mode');
    pass('默认只暴露只读工具（写操作被拦住）');
  } catch (e) { fail('默认只暴露只读工具（写操作被拦住）', e); }

  try {
    const list = await client.request('tools/list', {});
    const tool = list.result.tools.find(t => t.name === 'getitem');
    assert.deepStrictEqual(tool.inputSchema.required, ['id']);
    assert.ok(tool.inputSchema.properties.id, 'path param missing');
    assert.ok(tool.inputSchema.properties.verbose, 'query param missing');
    pass('路径参数与查询参数映射为 JSON Schema');
  } catch (e) { fail('路径参数与查询参数映射为 JSON Schema', e); }

  try {
    const call = await client.request('tools/call', { name: 'getitem', arguments: { id: 'abc', verbose: true } });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200);
    assert.match(out.endpoint, /\/items\/abc\?verbose=true/);
    assert.strictEqual(out.data.auth, 'secret123');
    pass('HTTP 转发：路径替换 + query + 自定义头');
  } catch (e) { fail('HTTP 转发：路径替换 + query + 自定义头', e); }

  client.close();
  await new Promise(r => proc.on('exit', r));

  // 2. 允许写操作
  proc = spawnServer(['--spec', specPath, '--base-url', `http://127.0.0.1:${mock.port}`, '--allow-write']);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const list = await client.request('tools/list', {});
    const names = list.result.tools.map(t => t.name);
    assert.ok(names.includes('deleteitem') && names.includes('createitem'), `missing write tools: ${names}`);
    pass('--allow-write 后写工具出现');
  } catch (e) { fail('--allow-write 后写工具出现', e); }

  try {
    const list = await client.request('tools/list', {});
    const tool = list.result.tools.find(t => t.name === 'createitem');
    assert.deepStrictEqual(tool.inputSchema.required, ['name'], 'body required fields not mapped');
    const call = await client.request('tools/call', { name: 'createitem', arguments: { name: 'widget' } });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200);
    assert.deepStrictEqual(out.data.body, { name: 'widget' });
    pass('请求体字段展开 + JSON POST 转发');
  } catch (e) { fail('请求体字段展开 + JSON POST 转发', e); }

  client.close();
  await new Promise(r => proc.on('exit', r));

  // 3. Petstore 真实规范（工具数从 spec 真实推导，不猜）
  const petSpec = JSON.parse(fs.readFileSync(PETSTORE, 'utf8'));
  const expectedReadOnly = Object.values(petSpec.paths).reduce((n, item) => {
    for (const m of Object.keys(item || {})) if (m === 'get' || m === 'head' || m === 'options') n++;
    return n;
  }, 0);
  proc = spawnServer(['--spec', PETSTORE, '--base-url', 'https://petstore3.swagger.io/api/v3']);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const list = await client.request('tools/list', {});
    assert.strictEqual(list.result.tools.length, expectedReadOnly, `expected ${expectedReadOnly} read-only tools, got ${list.result.tools.length}`);
    const getPet = list.result.tools.find(t => t.name === 'getpetbyid');
    assert.ok(getPet, 'getPetById missing');
    assert.deepStrictEqual(getPet.inputSchema.required, ['petId']);
    pass(`Petstore 真实规范生成 ${list.result.tools.length} 个只读工具（与 spec 一致）`);
  } catch (e) { fail('Petstore 真实规范解析', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 4. emit 生成独立 server 并能自举
  try {
    const outDir = path.join(tmp, 'generated');
    const emitted = spawnServer(['--spec', PETSTORE, '--base-url', 'https://petstore3.swagger.io/api/v3', '--emit', outDir]);
    const code = await new Promise(r => emitted.on('exit', r));
    assert.strictEqual(code, 0, 'emit failed');
    assert.ok(fs.existsSync(path.join(outDir, 'server.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'api2mcp.config.json')));
    const boot = spawn(process.execPath, [path.join(outDir, 'server.js')], { cwd: outDir, stdio: ['pipe', 'pipe', 'pipe'] });
    const c = new Client(boot);
    const init = await c.request('initialize', {});
    assert.strictEqual(init.result.serverInfo.name, 'Swagger Petstore - OpenAPI 3.0');
    const list = await c.request('tools/list', {});
    assert.strictEqual(list.result.tools.length, expectedReadOnly, 'emitted server tool count mismatch');
    c.close();
    await new Promise(r => boot.on('exit', r));
    // Windows 上 cwd 仍被占用时删目录会 EBUSY，重试直到进程句柄释放
    let removed = false;
    for (let i = 0; i < 20 && !removed; i++) {
      try { fs.rmSync(outDir, { recursive: true, force: true }); removed = true; }
      catch { await new Promise(r => setTimeout(r, 100)); }
    }
    pass('--emit 生成独立 server 并自举成功');
  } catch (e) { fail('--emit 生成独立 server 并自举成功', e); }

  // 5. voicebox 真实自有系统规范
  const voiceSpec = 'D:/Code/MVP/2026/voicebox/docs/openapi.json';
  if (fs.existsSync(voiceSpec)) {
    const vSpec = JSON.parse(fs.readFileSync(voiceSpec, 'utf8'));
    const methods = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
    let expectedOps = 0;
    for (const item of Object.values(vSpec.paths || {})) {
      for (const m of Object.keys(item || {})) if (methods.includes(m)) expectedOps++;
    }
    proc = spawnServer(['--spec', voiceSpec, '--base-url', 'http://127.0.0.1:8000', '--allow-write']);
    client = new Client(proc);
    try {
      await client.request('initialize', {});
      const list = await client.request('tools/list', {});
      assert.strictEqual(list.result.tools.length, expectedOps, `expected ${expectedOps} voicebox tools, got ${list.result.tools.length}`);
      // 工具名从真实 operationId 推导（FastAPI 风格是下划线后缀），不猜
      const genOp = vSpec.paths['/generate'] && vSpec.paths['/generate'].post;
      assert.ok(genOp && genOp.operationId, 'generate operation missing in spec');
      // 与实现共用同一套命名规则：从源码提取函数并在测试上下文求值，避免两处规则漂移
      const source = fs.readFileSync(SERVER, 'utf8');
      const fnMatch = source.match(/function toolNameFromOperationId\(operationId\) \{[\s\S]*?\n\}/);
      assert.ok(fnMatch, 'naming rule function not found in source');
      const toolNameFromOperationId = new Function(`${fnMatch[0]}; return toolNameFromOperationId;`)();
      const expectedName = toolNameFromOperationId(genOp.operationId).toLowerCase();
      const generate = list.result.tools.find(t => t.name === expectedName);
      assert.ok(generate, `${expectedName} missing from generated tools`);
      pass(`voicebox ${expectedOps} 个操作全部生成（含 ${expectedName}）`);
    } catch (e) { fail('voicebox 自有系统接入', e); }
    client.close();
    await new Promise(r => proc.on('exit', r));
  }

  // 6. v0.2：行为 mock（重试 / 错误解析 / 密钥注入 / 3.1 nullable / 鉴权提示）
  const bmock = await startBehaviorMock();
  const bSpecPath = path.join(tmp, 'behavior.json');
  fs.writeFileSync(bSpecPath, JSON.stringify(makeBehaviorSpec(bmock.port), null, 2), 'utf8');

  // 6a. 5xx 重试：fail-twice 前两次 500，第三次 200
  proc = spawnServer(['--spec', bSpecPath, '--retry', '2', '--retry-delay', '10']);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const call = await client.request('tools/call', { name: 'failtwice', arguments: { q: 'x' } });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200, `expected 200 after retries, got ${out.status}`);
    assert.strictEqual(out.attempts, 3, `expected 3 attempts, got ${out.attempts}`);
    pass('5xx 指数退避重试：第三次成功');
  } catch (e) { fail('5xx 重试', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 6b. 429 + Retry-After 重试
  proc = spawnServer(['--spec', bSpecPath, '--retry', '1', '--retry-delay', '10']);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const call = await client.request('tools/call', { name: 'ratelimited', arguments: {} });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200, `expected 200 after 429 retry, got ${out.status}`);
    assert.strictEqual(out.attempts, 2);
    pass('429 + Retry-After 重试成功');
  } catch (e) { fail('429 重试', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 6c. 错误体结构化解析：400 detail 应进入 out.error.message，且不再重试
  proc = spawnServer(['--spec', bSpecPath, '--retry', '2', '--retry-delay', '10']);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const call = await client.request('tools/call', { name: 'clienterror', arguments: {} });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 400);
    assert.strictEqual(out.error.message, 'invalid id format');
    assert.strictEqual(out.attempts, 1, '4xx should not be retried');
    pass('错误体结构化解析 + 4xx 不重试');
  } catch (e) { fail('错误体解析', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 6d. --secret 从环境变量注入，且明文不落盘
  const env = Object.assign({}, process.env, { E2E_TOKEN: 'env-secret-xyz' });
  proc = spawn(process.execPath, [SERVER, '--spec', bSpecPath,
    '--secret', 'Authorization=Bearer $E2E_TOKEN'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], env });
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const call = await client.request('tools/call', { name: 'echoauth', arguments: {} });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.data.authorization, 'Bearer env-secret-xyz', 'env secret not injected');
    pass('--secret 从环境变量注入鉴权头');
  } catch (e) { fail('--secret 注入', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 6e. OpenAPI 3.1 type 数组（["string","null"]）正确降级
  proc = spawnServer(['--spec', bSpecPath]);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const list = await client.request('tools/list', {});
    const nullable = list.result.tools.find(t => t.name === 'getnullable');
    assert.ok(nullable, 'getnullable tool missing');
    const prop = nullable.inputSchema.properties.label;
    assert.strictEqual(prop.type, 'string', `expected string type, got ${prop.type}`);
    assert.strictEqual(prop.nullable, true, 'expected nullable flag');
    pass('OpenAPI 3.1 type 数组降级为 string + nullable');
  } catch (e) { fail('3.1 nullable', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 6f. --tools 输出鉴权方案提示
  try {
    const emitted = spawnServer(['--spec', bSpecPath, '--tools']);
    let out = '';
    emitted.stdout.on('data', c => out += c);
    await new Promise(r => emitted.on('exit', r));
    assert.match(out, /鉴权方案/, 'auth hint header missing');
    assert.match(out, /bearerAuth/, 'bearer scheme hint missing');
    assert.match(out, /--secret/, 'secret hint missing');
    pass('--tools 输出 securitySchemes 鉴权配置提示');
  } catch (e) { fail('鉴权提示', e); }

  // 6f-2. Pydantic anyOf 可选字段解析
  const aSpecPath = path.join(tmp, 'anyof.json');
  fs.writeFileSync(aSpecPath, JSON.stringify(makeAnyOfSpec(bmock.port), null, 2), 'utf8');
  proc = spawnServer(['--spec', aSpecPath, '--allow-write']);
  client = new Client(proc);
  try {
    await client.request('initialize', {});
    const list = await client.request('tools/list', {});
    const gen = list.result.tools.find(t => t.name === 'generate');
    assert.ok(gen, 'generate tool missing');
    const seed = gen.inputSchema.properties.seed;
    assert.strictEqual(seed.type, 'integer', `seed type should be integer, got ${seed.type}`);
    assert.strictEqual(seed.nullable, true, 'seed should be nullable');
    assert.deepStrictEqual(gen.inputSchema.required, ['text'], 'only text should be required');
    pass('Pydantic anyOf 可选字段解析（seed: integer + nullable）');
  } catch (e) { fail('anyOf 解析', e); }
  client.close();
  await new Promise(r => proc.on('exit', r));

  // 6g. --emit 生成物不落盘密钥明文
  try {
    const outDir = path.join(tmp, 'emitted-secret');
    const emitted = spawn(process.execPath, [SERVER, '--spec', bSpecPath, '--base-url', `http://127.0.0.1:${bmock.port}`,
      '--secret', 'Authorization=Bearer $E2E_TOKEN', '--emit', outDir],
      { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], env });
    await new Promise(r => emitted.on('exit', r));
    const cfg = fs.readFileSync(path.join(outDir, 'api2mcp.config.json'), 'utf8');
    assert.ok(!cfg.includes('env-secret-xyz'), 'secret leaked into config file!');
    assert.match(cfg, /secretTemplates/, 'secret template not stored');
    pass('--emit 生成物不含密钥明文（只存变量名模板）');
  } catch (e) { fail('生成物密钥安全', e); }

  await new Promise(r => bmock.server.close(r));
  await new Promise(r => mock.server.close(r));
  let tmpRemoved = false;
  for (let i = 0; i < 20 && !tmpRemoved; i++) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); tmpRemoved = true; }
    catch { await new Promise(r => setTimeout(r, 100)); }
  }
  process.stdout.write(`\n${passed}/${passed + failed} passed\n`);
  if (failed) process.exitCode = 1;
}

main().catch(e => { process.stderr.write(`fatal: ${e.stack}\n`); process.exitCode = 1; });

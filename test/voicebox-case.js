'use strict';

// voicebox 接入案例验证：用本地 mock 模拟 voicebox 服务，
// 对 --emit 生成的独立 server 走完整 MCP 协议调用，证明"接自有系统"链路可用。
// 说明：本机 Python 环境未安装 fastapi，无法启动真实 voicebox；
// 本脚本用 mock 验证协议与参数链路，不依赖真实服务。

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const GENERATED = path.join(ROOT, 'examples', 'voicebox-generated', 'server.js');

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
  }
  request(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }, 10000);
      this.pending.set(id, { resolve, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  close() { this.proc.stdin.end(); }
}

function textOf(msg) {
  return msg.result.content.map(c => c.text || '').join('\n');
}

// 模拟 voicebox 的少量端点
function startVoiceboxMock() {
  return new Promise(resolve => {
    const calls = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/health') {
          res.end(JSON.stringify({ status: 'ok', model_loaded: true }));
        } else if (req.url === '/profiles') {
          res.end(JSON.stringify([{ id: 'p1', name: 'Demo' }, { id: 'p2', name: 'Test' }]));
        } else if (req.url === '/generate' && req.method === 'POST') {
          const parsed = body ? JSON.parse(body) : {};
          res.end(JSON.stringify({ generation_id: 'gen-123', profile_id: parsed.profile_id, text: parsed.text, language: parsed.language || 'en' }));
        } else {
          res.end(JSON.stringify({ echo: req.url }));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, calls }));
  });
}

async function main() {
  let passed = 0, failed = 0;
  const pass = n => { passed++; process.stdout.write(`PASS ${n}\n`); };
  const fail = (n, e) => { failed++; process.stdout.write(`FAIL ${n}: ${e.message}\n`); };

  assert.ok(fs.existsSync(GENERATED), 'generated server missing');
  const mock = await startVoiceboxMock();
  const cfgPath = path.join(path.dirname(GENERATED), 'api2mcp.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.baseUrl = `http://127.0.0.1:${mock.port}`;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  const proc = spawn(process.execPath, [GENERATED], { cwd: path.dirname(GENERATED), stdio: ['pipe', 'pipe', 'pipe'] });
  const client = new Client(proc);

  try {
    await client.request('initialize', {});
    pass('生成物自举握手成功');
  } catch (e) { fail('生成物自举握手', e); }

  try {
    const list = await client.request('tools/list', {});
    assert.strictEqual(list.result.tools.length, 22, `expected 22 tools, got ${list.result.tools.length}`);
    const names = list.result.tools.map(t => t.name);
    assert.ok(names.includes('generate_speech') && names.includes('list_profiles') && names.includes('health_health'));
    pass('22 个 voicebox 操作全部生成');
  } catch (e) { fail('工具清单', e); }

  try {
    const call = await client.request('tools/call', { name: 'health_health', arguments: {} });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.data.status, 'ok');
    pass('真实调用：health 端点');
  } catch (e) { fail('health 调用', e); }

  try {
    const call = await client.request('tools/call', { name: 'list_profiles', arguments: {} });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200);
    assert.ok(Array.isArray(out.data) && out.data.length === 2);
    pass('真实调用：list_profiles 端点');
  } catch (e) { fail('list_profiles 调用', e); }

  try {
    const call = await client.request('tools/call', {
      name: 'generate_speech',
      arguments: { profile_id: 'p1', text: '你好世界', language: 'zh', seed: 42 }
    });
    const out = JSON.parse(textOf(call));
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.data.generation_id, 'gen-123');
    assert.strictEqual(out.data.text, '你好世界');
    assert.strictEqual(out.data.profile_id, 'p1');
    pass('真实调用：generate_speech（body 展开 + 中文参数）');
  } catch (e) { fail('generate_speech 调用', e); }

  try {
    const genCall = mock.calls.find(c => c.url === '/generate');
    assert.ok(genCall, 'generate request not received by mock');
    assert.strictEqual(genCall.body.seed, 42, 'seed not forwarded in body');
    assert.strictEqual(genCall.body.language, 'zh');
    pass('请求转发校验：seed/language 正确进入 JSON body');
  } catch (e) { fail('转发校验', e); }

  client.close();
  await new Promise(r => proc.on('exit', r));
  await new Promise(r => mock.server.close(r));

  // 恢复配置为原始值，避免污染生成物
  cfg.baseUrl = 'http://127.0.0.1:8000';
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  process.stdout.write(`\n${passed}/${passed + failed} passed\n`);
  if (failed) process.exitCode = 1;
}

main().catch(e => { process.stderr.write(`fatal: ${e.stack}\n`); process.exitCode = 1; });

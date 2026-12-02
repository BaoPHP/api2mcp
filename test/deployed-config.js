'use strict';

// 部署验证：读取本机 MCP 配置，确认原有 server 保留，并按配置真实启动 api2mcp-demo 完成握手。

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const CONFIG = path.join(os.homedir(), '.workbuddy', 'mcp.json');
const EXPECTED = ['fde-platform', 'craft-anything', 'filmcraft', 'wx-doctor', 'api2mcp-demo'];

function main() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  for (const name of EXPECTED) {
    if (!cfg.mcpServers[name]) throw new Error(`配置中缺少 server: ${name}`);
  }
  console.log(`PASS 原有 server 完整保留，共 ${Object.keys(cfg.mcpServers).length} 个`);

  const entry = cfg.mcpServers['api2mcp-demo'];
  if (!fs.existsSync(entry.args[0])) throw new Error(`server 路径不存在: ${entry.args[0]}`);
  for (const a of entry.args.filter(x => x.endsWith('.json'))) {
    if (!fs.existsSync(a)) throw new Error(`spec 路径不存在: ${a}`);
  }
  console.log('PASS 部署路径与 spec 文件均存在');

  const proc = spawn(entry.command, entry.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let stage = 0;
  const timer = setTimeout(() => {
    proc.kill();
    console.error(`FAIL 部署握手超时（stage ${stage}）`);
    process.exitCode = 1;
  }, 10000);

  proc.stdout.on('data', chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      if (stage === 0 && msg.id === 1) {
        if (!msg.result || msg.result.serverInfo.name !== 'Swagger Petstore - OpenAPI 3.0') {
          throw new Error(`握手 serverInfo 异常: ${JSON.stringify(msg)}`);
        }
        stage = 1;
        console.log(`PASS 按部署配置握手成功: ${msg.result.serverInfo.name}`);
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      } else if (stage === 1 && msg.id === 2) {
        const tools = msg.result.tools;
        if (tools.length !== 8) throw new Error(`期望 8 个只读工具，实际 ${tools.length}`);
        console.log(`PASS 部署实例列出 ${tools.length} 个只读工具：${tools.slice(0, 3).map(t => t.name).join(', ')}...`);
        stage = 2;
        clearTimeout(timer);
        proc.stdin.end();
      }
    }
  });
  proc.stderr.on('data', chunk => process.stderr.write(`[server] ${chunk}`));
  proc.on('exit', () => clearTimeout(timer));
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
}

try { main(); } catch (err) {
  console.error(`FAIL ${err.message}`);
  process.exitCode = 1;
}

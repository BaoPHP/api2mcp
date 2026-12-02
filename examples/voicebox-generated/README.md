# 生成的 MCP Server

由 api2mcp 从 `D:\Code\MVP\2026\voicebox\docs\openapi.json` 生成。

启动：
```bash
node server.js
```

配置已写入 `api2mcp.config.json`。如需修改 API 地址或鉴权头，直接编辑该文件。

## 密钥安全

生成物里只保存密钥的**变量名模板**，不保存明文。启动前设置环境变量即可：

```bash
# Windows PowerShell:
$env:MY_TOKEN = "your-secret"; node server.js
# macOS / Linux:
MY_TOKEN="your-secret" node server.js
```

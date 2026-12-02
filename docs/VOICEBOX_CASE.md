# 案例：把 voicebox（真实自有系统）接成 MCP Server

> 这是一份可复用的接入案例：从一份真实的 OpenAPI 定义出发，生成一个 AI 智能体能调用的 MCP Server，并验证整条链路。
> 它展示了"接自有系统"这个付费服务的核心交付物长什么样。
>
> **说明**：文中出现的 `D:/Code/...` 是演示机器上的本地路径，用于证明这是真实跑通过的流程；实际使用时替换为你自己的 OpenAPI 定义路径即可。

---

## 背景

voicebox 是一个语音合成 / 转写服务，后端用 FastAPI 编写，自动生成了 OpenAPI 3.1 定义，共 **22 个操作**（profile 管理、语音生成、转写、历史、模型管理等）。

目标是：让编辑器里的 AI 智能体能直接调用这些能力，例如说一句"用 voicebox 生成一个欢迎语音"，智能体就能填好参数发出请求。

**为什么这个案例有代表性**：FastAPI / Pydantic 自动生成的 OpenAPI 有几个真实世界的特点——operationId 带路径后缀、可选字段用 `anyOf` 表达、请求体 `$ref` 到 components。这些都不是"玩具 API"会遇到的情况。

---

## 第一步：确认 API 定义可用

```bash
# 看清楚有多少操作、什么鉴权
node -e "const o=require('./docs/openapi.json'); \
  console.log(o.openapi, Object.keys(o.paths).length, 'paths'); \
  console.log('security:', o.components && o.components.securitySchemes)"
```

实测输出：`3.1.0`，22 个操作，无鉴权声明（本地开发服务）。

**这一步的意义**：不猜 API 长什么样，先看定义。如果 API 定义了 `securitySchemes`，生成器会在 `--tools` 时主动提示需要配置哪种鉴权。

---

## 第二步：先看会生成哪些工具

```bash
node server.js \
  --spec D:/Code/MVP/2026/voicebox/docs/openapi.json \
  --base-url http://127.0.0.1:8000 \
  --allow-write \
  --tools
```

实测输出（节选，共 22 个）：

```
root                    GET /        Root
health_health           GET /health  Health
list_profiles           GET /profiles  List Profiles
create_profile          POST /profiles  Create Profile
get_profile             GET /profiles/{profile_id}  Get Profile
generate_speech         POST /generate  Generate Speech
transcribe_audio        POST /transcribe  Transcribe Audio
get_model_progress      GET /models/progress/{model_name}  Get Model Progress
...
```

几个关键处理：

- FastAPI 风格的 `list_profiles_profiles_get` 自动简化为 `list_profiles`。
- 名字撞车时自动加后缀（`get_profile_2`），绝不悄悄覆盖。
- 默认只显示 GET；写操作必须显式 `--allow-write` 才出现。

---

## 第三步：生成独立 Server

```bash
node server.js \
  --spec D:/Code/MVP/2026/voicebox/docs/openapi.json \
  --base-url http://127.0.0.1:8000 \
  --allow-write \
  --emit ./examples/voicebox-generated
```

生成物（3 个文件，零依赖）：

```
voicebox-generated/
├── server.js              # 完整可运行，拷走即用
├── api2mcp.config.json    # spec 路径、baseUrl、鉴权模板
└── README.md              # 使用说明
```

生成物中的配置：**

```json
{
  "spec": "D:\\Code\\MVP\\2026\\voicebox\\docs\\openapi.json",
  "baseUrl": "http://127.0.0.1:8000",
  "name": "voicebox API",
  "headers": {},
  "secretTemplates": [],
  "allowWrite": true,
  "timeoutMs": 15000,
  "retry": 0
}
```

关键点：`secretTemplates` 只存**变量名**，不存密钥明文。如果 API 需要鉴权，用 `--secret "Authorization=Bearer $TOKEN"` 注入，明文只在运行时内存中出现，绝不写进生成物。

---

## 第四步：接入编辑器

在 MCP 配置里加一条：

```json
"voicebox": {
  "command": "node",
  "args": ["D:/Code/MVP/2026/minapp/api2mcp/examples/voicebox-generated/server.js"]
}
```

信任之后，对话里即可调用：

> "用 voicebox 查一下有哪些 profile" → 调用 `list_profiles`
>
> "用 p1 这个音色生成一段中文欢迎语" → 调用 `generate_speech`，自动填 `profile_id`、`text`、`language`

---

## 第五步：验证链路

本机 Python 环境未安装 fastapi，无法启动真实 voicebox 服务。因此验证采用**本地 mock** 模拟 voicebox 端点，对生成的独立 server 发真实 MCP 调用：

```bash
node test/voicebox-case.js
```

实测结果 **6/6 PASS**：

| 验证项 | 结果 |
|---|---|
| 生成物自举握手 | ✅ |
| 22 个操作全部生成 | ✅ |
| 真实调用 `health` | ✅ |
| 真实调用 `list_profiles` | ✅ |
| 真实调用 `generate_speech`（含中文参数） | ✅ |
| `seed`/`language` 正确进入 JSON body | ✅ |

这验证了协议层、参数映射层、请求转发层全部打通。**接入真实服务时，只需把 `api2mcp.config.json` 的 `baseUrl` 指向实际地址**——如果服务有鉴权，再加一条 `--secret`。

---

## 本次接入中修复的真实缺陷

这些不是假设问题，是接入 voicebox 时实际抓到并修掉的：

1. **`requestBody.required` 语义错误**：v0.1 把"请求体必填"误实现为"每个字段必填"，导致 Pydantic 的可选字段 `seed`、`model_size` 被标成必填。已改为由 `schema.required` 决定字段必填性。
2. **Pydantic `anyOf` 未解析**：`seed` 这种 `anyOf: [{integer},{null}]` 的可选整数字段，原先解析成空 schema，智能体不知道该填什么。已改为取第一个非 null 分支作为类型并标记 nullable。
3. **OpenAPI 3.1 `type` 数组未处理**：`type: ["string","null"]` 原先直接透传，不符合 JSON Schema。已降级为 `type: string` + `nullable: true`。

这三条恰好说明"接真实系统"的价值——玩具 API 不会暴露这些问题，只有对着真实服务的定义做接入才会踩到。

---

## 交付物清单（这就是可售卖的服务内容）

| 交付物 | 说明 |
|---|---|
| 可运行的 MCP Server | 零依赖单文件，拷走即用 |
| 工具清单与参数 Schema | 22 个工具，智能体可直接填参 |
| 配置文件 | 地址、鉴权模板、安全策略分离 |
| 接入文档 | 如何配置到编辑器、如何调用 |
| 验证脚本 | 证明链路可用的可复现证据 |

复制这套流程到任何一个有 OpenAPI 定义的服务，边际成本极低——这正是把它做成付费服务的底气。

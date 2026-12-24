# control · 控制层与实验工具

这里的四个 Node 组件把 Coo 的对话接到卡卡的身体；`rig_arm_3d` 是只读影子、查看器和标定工具。它们按原始工作目录的相对关系摆放，所以包内相对导入可以直接工作。

```
Coo（Cortico 桌面宿主，本仓库不含）
 ├─ World `rig-arm` ── control/world ── MCP ── 卡卡（云 MCP / 局域网 MCP）
 ├─ 语音网关 ──────── control/llm-api ── /asr /tts ── 卡卡固件
 ├─ pet_say 气泡 ──── control/coo_speak_bridge ── 设备 say ── 网关 /tts
 └─ 反向 MCP 桥 ───── control/bridge ── 卡卡云端智能体可调用 Coo 的传话工具
```

## 运行前的边界

- 需要 Node.js 22+。`llm-api` 的依赖只有 `remote-world-client@0.1.1`（MIT，见其 lockfile）。
- **Coo / Cortico 桌面宿主、卡卡真机、ESP-IDF 构建环境不在仓库内。** `control/bridge` 与语音回环依赖正在运行的 Coo 本地接口；只跑测试不需要它们。
- 本仓库的地址/路径默认值是示例或通用值。首次运行前，用环境变量或配置指向你的设备、网关与 Coo 数据目录；**不要把 `.env`、token、Wi-Fi 密码或 `config.json` 提交回仓库**。
- 没有任何测试默认会驱动真机。不要为了让测试通过而接通设备；真机测试/标定属于单独授权动作。

## 各组件

### world — Cortico World `rig-arm`

入口：`world.js`（`RigArmWorld`）。`mcp.js` 处理云 MCP 与局域网 MCP 两种传输；`vision.js` 实现 `rig_arm_look` / `rig_arm_find` 的取景与判稳；`findtask.js` 是找人状态机；`gaze.js` 是离线参考模型；`face_hint.py` 给人脸候选计数；`body.js` 是只读能力描述表（`describe_body`，2026-12-24 增量）；`reconcile_body.mjs` 对账脚本。

- 云模式：官方 `https://mcp-xl.xgorobot.com/mcp`，凭据名由 `tokenSecret`（默认 `RIG_ARM_MCP_TOKEN`）提供。默认只读列表里只保留设备状态等；动作要显式配置。
- 本地模式：`mcpMode: 'rig_local'` 时走 `mcpUrl`（设备局域网 MCP，默认示例 `http://192.168.1.20/mcp`）。`readOnly` 默认拒绝写入；写动作还要求 `allowLocalActions: true` 与用户明确授权。World 不代替固件限位，也不是跨控制端的独占锁。
- 影子工具：`rig_arm_shadow` 调用 `../rig_arm_3d/shadow.py`。可用环境变量 `RIG_ARM_SHADOW_PYTHON`（默认 `python`）、`RIG_ARM_SHADOW_DIR`（默认 `State/rig-arm-shadow`）、`RIG_ARM_MCP_URL`（默认示例 `http://192.168.1.20/mcp`）覆盖；也可在 World 配置里传 `shadowDir` / `shadowPython` / `shadowMcpUrl`。影子是派生参照，不是设备真相。
- `cloud_readonly_check.mjs` 是官方云只读探测；需要设置 `RIG_ARM_ENV_FILE` 指向包含 `RIG_ARM_MCP_TOKEN` 的 `.env`，并且会向真实云 MCP 发只读请求（不产生动作）。

测试（无设备）：

```powershell
node --test world.test.mjs findtask.test.mjs gaze.test.mjs body.test.mjs
```

### llm-api — Coo 作为 OpenAI 兼容语音网关

入口：`server.mjs`。`POST /v1/chat/completions`（SSE/JSON）与设备用的 `WS /asr`、`POST /tts`、`POST /camera/explain`。一轮语音带一个 24 位十六进制 `request_id`；Coo 经 `kaka_reply` 回填同一个编号。`ack` 只表示事件入库；`200` 也可能是明确的「未收到回答」兜底文本。

关键环境变量（其余见 `server.mjs` 顶部与 `check.mjs`）：

- `COO_ROOT`：Coo 数据根（默认仓库根下 `.coo`）；密钥默认从 `$COO_ROOT/data/home/companion/.env` 读，也可直接提供环境变量。
- `RIG_ARM_LLM_KEY`：网关/设备共享的独立随机密钥；对外监听（`COO_LLM_HOST=0.0.0.0`）时必须显式提供，未设置时 `server.mjs` 会拒绝 LAN 绑定。
- `COO_LLM_PORT`（默认 18090）、`COO_LLM_HOST`（默认 `127.0.0.1`）、`COO_LLM_TIMEOUT_MS`（默认 18000）。
- `COO_ASR_URL`、`COO_TTS_URL`、`COO_VLM_URL`、`COO_TTS_STREAM=1` 等：对应本地 ASR、TTS、VLM 服务；默认值里的地址是示例（`192.168.1.10`）。
- 测试用 `npm ci && npm test`；`check.mjs` 只读检查正在运行的本机服务，不连真机。

### coo_speak_bridge — 把 Coo 的朗读气泡送到卡卡喇叭

入口：`bridge.mjs`（从 Coo `runs/<run>/toolcalls.jsonl` 只读追踪成功的 `pet_say`，按字节切段、串行调设备 `self.audio_speaker.say`，再等 `output-observed`）。设备 `say` 的 `true` 只表示受理；网关预检失败会记 `say-fail`，不会盲重发。

```powershell
Copy-Item config.example.json config.json   # 改成自己的路径/设备地址；config.json 不应提交
node bridge.mjs --selftest                  # 解析/切分自测 + 读设备 tools/list（不出声）
node --test bridge.test.mjs                 # 离线测试
```

环境变量可覆盖 `COO_DATA_DIR`、`DEVICE_MCP_URL`、`COO_BRIDGE_GATEWAY_HEALTH_URL`、`COO_BRIDGE_DRY_RUN=1`。其余字段见 `bridge.mjs` 的 `DEFAULTS`。只重试只读遥测，不重发异步 `say`。

### bridge — 反向 MCP 桥（卡卡 → Coo）

入口：`bridge.mjs`。连 Coo remote world 的本地 WebSocket，并作为 MCP server 连「小陆同学 MCP 接入点」。向卡卡云端智能体暴露 `coo_notify / coo_say / coo_status / coo_ask`。凭据来自环境变量或 `$COO_ROOT/data/home/companion/.env` 的 `RIG_MCP_ENDPOINT`；`coo_ask` 还依赖 `llm-api` 在环回 18090 运行。不要把它当安全边界：拿到接入点的调用者可以传话或触发 Coo。

```powershell
$env:COO_ROOT = 'C:\Coo'          # 含 data/home/companion/{.env,config.json} 的目录
node bridge.mjs
node --test bridge.test.mjs       # 离线测试
```

### rig_arm_3d — 影子、查看器、控制面板与静差工具

**只读**：`shadow.py`（MJCF 固定底座影子；`--demo` 离线模拟，`--live` 只读采样）、`viewer.py`（MuJoCo 原生窗口）、`shadow_view.py`、`mcp_client.py`（设备 LAN MCP 客户端，默认示例 `http://192.168.1.20/mcp`）。`control_panel.py` 是 Tk 小控制窗；它在明确开启后会写设备，使用前先读代码与帮助文本。`calibrate_static_error.py` 默认 DRY-RUN，只有 `--execute` 才发动作/采样；`analyze_static_error.py` 离线读结果。

```powershell
python -m pip install -r requirements.txt
python shadow.py --demo                       # 离线演示，不碰设备
python shadow.py --live --url http://192.168.1.20/mcp --seconds 5 --hz 5   # 只读；设备必须在网
python shadow.py --demo --view                 # 用 MuJoCo 原生窗口回放离线演示（需要显示环境）
python viewer.py --url http://192.168.1.20/mcp # 实时同步画面（只读轮询，需要显示环境）
```

`viewer.py` 只用于实时同步；离线演示的 3D 窗口用 `shadow.py --demo --view`。

`shadow.py` / `viewer.py` 默认从 `training/simple/assets/rig_arm_fixed.xml` 读模型（相对仓库根）。`--demo` 是模拟，不是实机测量；`age_s` 是主机侧未变化近似，不是原生采样年龄。

## 许可

控制层与本项目原创部分为 Apache-2.0；上游归属见仓库根 [`NOTICE.md`](../NOTICE.md)。运行依赖（Coo/Cortico、SoftVoice、MuJoCo 等）不在本仓库内，遵守各自许可。

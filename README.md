# RIG-Arm「卡卡」× Coo

**给桌面上的对话伙伴一具能看、能说、能动的身体。** 这是《机器人 MCP 启示录》的配套源码仓库：2026-12-17 — 12-23 第一阶段实际使用的控制层源码、固件改动和脱敏数据。控制层文件取自 2026-12-24 晚间快照，因此还包含随后并入的只读 `describe_body` 增量；固件补丁对应 2026-12-23 22:18 的语音动作 v3 终态。

Coo 在电脑上运行；卡卡是一台桌面五轴机械臂，带摄像头、麦克风、扬声器和一块 240×240 圆屏。这个仓库让两者经 MCP 接在一起：Coo 可以看、找人、做手势、说话，也能收到「停稳了吗、到没到位、失败在哪」的真实回执。

完整故事与真机边界：[卡卡一阶段 · 机器人 MCP 启示录（博客）](https://woaiy.xyz/kaka-mcp-llm-body/)

## 里面有什么

| 目录 | 内容 |
| --- | --- |
| [`control/world/`](control/world/) | Cortico World `rig-arm`：把卡卡的 MCP 工具接给 Coo；含找人任务、反馈新鲜度判稳、影子查询与 `describe_body` 只读能力表 |
| [`control/llm-api/`](control/llm-api/) | 语音网关：OpenAI 兼容 `/v1/chat/completions`、设备 ASR 的 WebSocket 代理、TTS 代理与相机说明路由；正在运行的 Coo 本人作答，不复制人格 |
| [`control/coo_speak_bridge/`](control/coo_speak_bridge/) | 把 Coo 的朗读气泡 `pet_say` 镜像到卡卡喇叭；按 UTF-8 字节切分，等本轮回执与输出观测 |
| [`control/bridge/`](control/bridge/) | 反向 MCP 桥：让卡卡云端智能体经 MCP 调用本机 Coo 的 `coo_notify / coo_say / coo_status / coo_ask` |
| [`control/rig_arm_3d/`](control/rig_arm_3d/) | 只读 MJCF 数字影子、MuJoCo 原生 viewer、Tk 控制面板、静差标定与分析脚本 |
| [`firmware/patches/`](firmware/patches/) | 从官方 RIG-Arm 3.8.2 到 Coo 款固件的完整补丁（72 个文件；二进制安全） |
| [`firmware/tools/`](firmware/tools/) | 无 SDK 的主机侧语音动作测试 |
| [`training/simple/assets/`](training/simple/assets/) | 影子/视图使用的固定底座 MJCF 与 STL 模型 |
| [`data/phase1/`](data/phase1/) | 一期脱敏数据：转头静差、影子演示、MD-01 回放与响应图 |

## 你可能先想知道

- **它不是「给机器人多一个 API」。** 库里值钱的部分是让回执、时间与证据对得上：`accepted` 不等于 `reached`；同一个反馈读数复读两次不算两次测量；模型改口、软件停止、固件保持与硬件断电是不同的事。
- **以真实设备边界为准。** 第一阶段的真机切片、离线测试和仍然未知的项目，都留在代码注释、测试与博客里。听感/观感、整链声学与故障注入并未全部验收。
- **没有硬件急停、碰撞避免或自稳。** `motion_hold`、`cancel`、TTL 与 MCP 的 stop 工具都不是安全停。请只在有人看管、空间安全、可随时断电的环境里做实验；不要把它用于无人值守、生产或人身安全相关场景。

## 先跑不需要设备的测试

需要 Node.js 22+；不需要 Coo、不需要机器人，也不会发声或动作。

```powershell
cd control/world
node --test world.test.mjs findtask.test.mjs gaze.test.mjs body.test.mjs

cd ../bridge
node --test bridge.test.mjs

cd ../coo_speak_bridge
node --test bridge.test.mjs

cd ../llm-api
npm ci
npm test
```

Python 影子（需要 MuJoCo；`control/rig_arm_3d/requirements.txt`）：

```powershell
python -m pip install -r control/rig_arm_3d/requirements.txt
python control/rig_arm_3d/shadow.py --demo
```

接真机前的配置、环境变量与启动方式见 [`control/README.md`](control/README.md)。

## 固件补丁

补丁基于官方 [`LuwuDynamics/rig_arm`](https://github.com/LuwuDynamics/rig_arm) 的 `3.8.2`（commit `40b5d0337e72e301a8fe4a16eb2292a5a5dc30dd`），并包含移植自 [`LuwuDynamics/rig_local`](https://github.com/LuwuDynamics/rig_local)（commit `486500a9ad9c93719680cd3d8273d2689d001cbf`）的直连语音管线。公开快照把源码里原有的私有局域网地址替换成了 `192.168.1.10` 这类示例值，使用前请换成你的网关地址。

```powershell
git clone https://github.com/LuwuDynamics/rig_arm.git
cd rig_arm
git checkout 40b5d0337e72e301a8fe4a16eb2292a5a5dc30dd
git apply --binary /path/to/rig-arm-coo/firmware/patches/0001-rig-arm-3.8.2-to-coo.patch
```

需要 ESP-IDF 5.5.x。仓库不发布编译好的二进制；刷机步骤、上游出处与已知限制见 [`firmware/README.md`](firmware/README.md)。

## 许可与署名

- 本项目的原创控制源码、文档与固件修改：**Apache License 2.0**，见 [`LICENSE`](LICENSE)。
- 上游生态：**Cortico** 框架（Pal-AI-Lab/Cortico）为 **MIT**；Coo 的桌面宿主 **Coopanion**（Pal-AI-Lab/Coopanion）为 **AGPL-3.0-or-later**（含 Steamworks 第 7 条附加许可）。两者均未在本仓库捆绑，只通过公开/本机接口使用。
- 官方 RIG-Arm 与 luwu_mjlab 按其 **Apache-2.0** 条款署名使用；`rig_local` 仓库在打包时未声明许可证，其代码只作为补丁中必要的上游内容保留，本项目不重新许可它。
- 完整归属、修改声明与第三方依赖见 [`NOTICE.md`](NOTICE.md)。

本仓库是研究/实验代码，不提供任何明示或暗示的安全保证。机器人动作有物理风险，请自行评估。

# NOTICE · 归属、修改声明与许可

Copyright 2026 the RIG-Arm × Coo project contributors.

除本文件另行说明外，本仓库中本项目原创的代码、文档与数据以 **Apache License 2.0** 提供，全文见 [`LICENSE`](LICENSE)。

## 修改声明

本仓库包含对官方 RIG-Arm（卡卡）固件与生态的实验性修改，时间范围为 2026-12-17 — 2026-12-24。修改包括：Coo 款表情与语音状态、直连语音链路（ASR / LLM / TTS 网关）、局域网 MCP 控制与状态扩展、反馈序号/年龄、运动保持、语音动作、TTS 尾帧与取消加固等。`firmware/patches/0001-rig-arm-3.8.2-to-coo.patch` 是官方 3.8.2 到公开快照的完整差异；补丁中的私有局域网地址已替换为示例值。

## 上游与借用

| 来源 | 版本 / 位置 | 许可与署名 | 在本仓库中的位置 |
| --- | --- | --- | --- |
| [`Pal-AI-Lab/Cortico`](https://github.com/Pal-AI-Lab/Cortico) | 事件流 Agent 框架（Cortico API 6） | **MIT License**（上游 `LICENSE`） | `control/world` 是它的 World 扩展；本项目未捆绑其源码 |
| [`Pal-AI-Lab/Coopanion`](https://github.com/Pal-AI-Lab/Coopanion) | Coo 的桌面宿主应用（Electron 宿主） | **GNU AGPL-3.0-or-later**，含 GNU AGPL v3 第 7 条下的 Steamworks 附加许可（上游 `LICENSE`；`package.json` 的 `license` 同为 `AGPL-3.0-or-later`） | 未捆绑。本项目只通过本机 HTTP / WebSocket 接口与其交互，不改其源码 |
| [`LuwuDynamics/rig_arm`](https://github.com/LuwuDynamics/rig_arm) | commit `40b5d0337e72e301a8fe4a16eb2292a5a5dc30dd`（3.8.2） | **Apache License 2.0**；上游 README 载明 "Copyright © 2024–2026 RIG-Omni Contributors" | 固件补丁的基线 |
| [`LuwuDynamics/rig_local`](https://github.com/LuwuDynamics/rig_local) | commit `486500a9ad9c93719680cd3d8273d2689d001cbf` | **打包时（2026-12-24）该公开仓库未含 LICENSE/COPYING 文件，GitHub 许可识别为空**；版权归其作者所有。本项目不主张其著作权，也不对其重新许可。直连语音管线（`main/cloud_api/` 等）由此移植，仅作为重建固件改动所必需的上游内容出现在补丁中；如上游另行声明许可，以上游条款为准 | 固件补丁内 `main/cloud_api/`、`main/mcp_http_server.*` 等新增/修改文件 |
| [`LuwuDynamics/luwu_mjlab`](https://github.com/LuwuDynamics/luwu_mjlab) | commit `a4f2c08f6de2dbe3d750b2f78ebcde5c90215372`；仓库含 Apache-2.0 `LICENCE` | **Apache License 2.0** | `training/simple/assets/` 的 RIG-Arm MJCF 与 STL 模型（`rig_arm_fixed.xml` 为去掉自由关节的固定底座衍生版；`rig_arm_freebase_official.xml` 为官方自由底座原样） |
| `remote-world-client` | npm `0.1.1` | **MIT** | `control/llm-api` 的运行时依赖，未在仓库内捆绑 |
| MuJoCo | Python 包（本项目测试用 `mujoco==3.11.0`） | Apache License 2.0 | `control/rig_arm_3d/` 的可选运行依赖，未捆绑 |
| OpenCV | Python 包（`face_hint.py` 使用自带 Haar 级联） | Apache License 2.0（OpenCV 4.x） | 可选运行依赖，未捆绑 |

未在本仓库捆绑、但运行可能需要的组件（Coopanion 桌面宿主、Cortico 框架、SoftVoice TTS 适配服务、ESP-IDF 与管理组件等）各自遵循其自身许可；本项目只通过公开/本地接口与它们交互，不重新分发它们。Cortico 的 MIT 与 Coopanion 的 AGPL-3.0-or-later 是两个不同上游的许可：引用/修改 Cortico 时遵守 MIT；分发 Coopanion 或其衍生整体时，AGPL 的义务由 Coopanion 那一侧承担。本仓库本身不包含 Coopanion 源码或二进制。

## 特别说明：rig_local

`rig_local` 在本次核查时是公开可读仓库，但没有显式许可证文件或许可字段。开放源代码并不自动等于授予再分发许可。因此：

- `firmware/patches/` 为可复现的补丁，不包含完整固件树或预编译二进制；
- 其中来自 `rig_local` 的部分仅作必要上下文保留，**不适用本仓库的 Apache-2.0 重新授权**；
- 如需再分发包含该部分的补丁或构建物，请先向上游`LuwuDynamics/rig_local`确认条款，或自行以官方仓库授权副本替代该部分。

若你是权利人或发现归属/许可标注有误，请开 issue 更正。

## 数据

`data/phase1/` 为一期已脱敏回放数据与图（由项目整理发布）；`training/simple/assets/` 的模型归属见上表。其余代码与文档为本项目原创或修改。

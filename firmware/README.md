# firmware · Coo 款固件修改（补丁）

本目录只放**源码改动**，不放预编译固件。补丁把官方 RIG-Arm 3.8.2 变成 2026-12-23 22:18 刷入的 Coo 款固件（语音动作 v3；公开快照仅替换了私有地址/注释，见下）。

## 基线

- 官方 [`LuwuDynamics/rig_arm`](https://github.com/LuwuDynamics/rig_arm)：commit `40b5d0337e72e301a8fe4a16eb2292a5a5dc30dd`（板级 `version.txt` 为 3.8.2）。上游 README 声明 Apache License 2.0，Copyright © 2024–2026 RIG-Omni Contributors。
- 移植来源 [`LuwuDynamics/rig_local`](https://github.com/LuwuDynamics/rig_local)：commit `486500a9ad9c93719680cd3d8273d2689d001cbf`（BYOK 直连固件 3.7.0）。其 `main/cloud_api/` 与局域网 MCP 服务是 Coo 款“直连语音、不经官方云”的基础。**该仓库在打包时没有显式许可证**，归属与再分发说明见根 [`NOTICE.md`](../NOTICE.md)。
- 不是基于官方云端 `rig_arm` 原样编译：补丁同时包含上述移植与 Coo 款自己的修改。

## 应用补丁

```powershell
git clone https://github.com/LuwuDynamics/rig_arm.git
cd rig_arm
git checkout 40b5d0337e72e301a8fe4a16eb2292a5a5dc30dd
git apply --binary /path/to/rig-arm-coo/firmware/patches/0001-rig-arm-3.8.2-to-coo.patch
```

补丁是二进制安全的（包含 10 个 `coo_*.eaf` 表情动画与生成头文件），共改动 **72 个文件**。本机已实测 `git apply --check` / `git apply` 通过且结果与公开快照的固件树一致。上游应用补丁后生成文件属于构建产物，不应提交回上游。

## 改了什么（读者向摘要）

- **Coo 款语音链**：`cloud_api/` 直连 ASR / LLM / TTS 网关；语音会话代号，防止上一轮的音频或失败回调污染下一轮；TTS 尾帧 960 采样零补齐；纯 say 被打断可转回聆听；`say` 上限是 300 UTF-8 字节。
- **机械臂身体**：反馈 `seq` / `age_ms` / 由实际反馈角算出的 `achieved`；`motion_hold`（临时压制呼吸/微动，带 TTL，**不是急停**）；M0 的稳定性/回位判据、三模式 IK 演进、语音节拍驱动（点头/侧倾 + 肩部随动）。
- **局域网 MCP**：设备 LAN MCP 的自描述工具表（最终运行态 42 个工具），包括 `self.arm.get_pose` 反馈元数据、`self.arm.motion_hold`、`self.arm.*` 动作、设备状态与语音工具。云 MCP 与本补丁的 LAN MCP 不是同一个入口。
- **表情**：`main/boards/arm/emoji/coo_*.eaf` 与 `emote.json`；源图与绘制脚本不在本仓库（它们是另作资产）。

## 公开快照的脱敏

与实机运行源码相比，本补丁只做了以下非功能/示例值改动：

- `main/cloud_api/asr_client.cc/.h`、`tts_client.cc/.h` 里的私有网关地址统一替换为示例地址 `192.168.1.10`；对应注释同步。
- `main/boards/arm/idle_motion.cc` 一条注释里的本机临时汇编文件路径替换为普通描述。
- `main/cloud_api/` 等上游移植文件的来源与许可说明见根 `NOTICE.md`。

真实使用前，请在 NVS（`asr_url` / `tts_url` / `llm_base_url` 等）或配置里写入自己的网关地址。设备的热点默认密码、上游示例等保持官方原样。

## 构建

本机验证环境为 **ESP-IDF v5.5.3**、目标 **esp32s3**、板型 **RIG-Arm**。一般流程：

```powershell
. <你的 ESP-IDF>\export.ps1
idf.py set-target esp32s3
idf.py build
```

板型选择与 sdkconfig 细节以补丁中的 `sdkconfig.defaults*` 和官方 `rig_arm` 构建说明为准。刷机（esptool）与设备侧配置不属于本仓库可复现的离线步骤；**不要在没有确认设备型号、串口、供电与周围安全的情况下刷写**。仓库不发布 `.bin`。

## 主机侧测试

`tools/speech_motion_test.cpp` 直接包含固件里的 `speech_motion.h`，不需要 SDK/硬件/网络。把它复制到打完补丁的源码的 `tools/` 下，用 MSVC（或改成 GCC/Clang 的等价参数）编译：

```powershell
cl /nologo /utf-8 /W4 /WX /EHsc /std:c++17 tools\speech_motion_test.cpp /Fe:speech_motion_test.exe
.\speech_motion_test.exe
```

期望输出：`PASS beats=15 nod=11.0 bob=4.95 tilt=[-7.0,7.0] interrupts=5 bounds=6644`。这只验证动作数学、速率、限位与打断相位；不验证真实解码、舵机观感或 `idle_motion.cc` 集成。观感仍需人眼确认。

## 边界

- Coo 款固件来自实验线；`3.8.2-coo` 是版本字符串，不表示官方支持。
- 没有硬件急停/碰撞避免/自稳；`motion_hold`、`stall_guard` 参考模型、LLM 判断都不能替代它们。
- 许多路径仅经离线/模拟验证（TTS 取消/失败注入、部分 find 失败分支等）；真机已验与未验的精确范围见博客与项目日志，本仓库不把它们打包成“已通过”。

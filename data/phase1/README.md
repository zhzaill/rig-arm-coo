# data / phase1

一期脱敏后的公开数据，对应博客 <https://woaiy.xyz/kaka-mcp-llm-body/> 的图与叙述。所有文件均为派生/统计或离线回放数据，**不是实时设备快照，也不替代新的真机测量**。

| 文件 | 内容 |
| --- | --- |
| `kaka-yaw.csv` | 卡卡 yaw 静差谱（`trial, cycle, approach, target_deg, feedback_fk_deg, error_deg`）；`feedback_fk_deg` 是舵机反馈经固件 FK 的估计，不是外部光学真值 |
| `kaka-shadow-demo.csv` | 离线影子演示：不同 yaw 下按几何/模型计算的屏幕中心水平位移（`expected_mm` 与 `model_mm` 的差异只表明同一几何的内部一致性，非真机测量） |
| `md01-replay.csv` | 另一台机器人 MD-01 的历史回放：指令换算角、关节反馈变化、早期参考曲线随时间的值；事先看过的回放数据，不是新的盲测 |
| `md01-response.svg` | 由上述回放绘制的响应图 |

数据仅作研究记录，按 Apache License 2.0 提供，见仓库根 [`LICENSE`](../../LICENSE)。

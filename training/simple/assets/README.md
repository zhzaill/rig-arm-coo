# RIG-Arm 固定底座模型资产

本目录供 `control/rig_arm_3d/` 的影子与 MuJoCo 视图使用。

- `rig_arm_freebase_official.xml`：来自官方 [`LuwuDynamics/luwu_mjlab`](https://github.com/LuwuDynamics/luwu_mjlab)（commit `a4f2c08f6de2dbe3d750b2f78ebcde5c90215372`）的 RIG-Arm 自由底座 MJCF 原样，Apache License 2.0。
- `rig_arm_fixed.xml`：同源的固定底座衍生版（去掉 `<freejoint>`，其余几何与关节保持一致），用于第一阶段的只读数字影子。它不是自由底座动力学的验证。
- `*.stl`：上述官方模型引用的网格（meshdir 为当前目录）。

版权与许可：上游 `luwu_mjlab` 为 Apache License 2.0，见仓库根 [`NOTICE.md`](../../../NOTICE.md) 与 [`LICENSE`](../../../LICENSE)。

模型是仿真资产，不构成真机标定、碰撞或安全行程证明。

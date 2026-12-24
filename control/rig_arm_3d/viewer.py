"""RIG-Arm 3D 同步画面（MuJoCo 原生窗口 + 设备实时关节角反馈）。

用法：
    python viewer.py [--url http://192.168.1.20/mcp] [--hz 10] [--xml <fixed.xml>]

窗口内容：
  - 实体模型 = 设备 self.arm.get_pose 的 angles（5 路舵机实际反馈，弧度）实时驱动；
  - 半透明蓝色虚影 = 设备当前 IK 目标（get_pose.targets，经本地 CLIK 预览）；
  - 半透明橙色虚影 = 控制面板写入的 preview.json 目标（未下发前的预览）；
  - 绿色小球 + 短轴 = 当前目标末端位置与朝向（x 前向）。

关节映射（设备 arm_angle 约定 → MJCF joint1..5）：
    q_mj = sign * d + offset
    sign   = (+1, +1, +1, -1, -1)
    offset = (+pi, 0, 0, 0, 0)
  推导与实测见同目录 AGENTS.md。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time

import mujoco
import mujoco.viewer
import numpy as np

from mcp_client import DEFAULT_URL, McpError, RigArmClient
from rig_arm_ik import RigArmIK

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_XML = os.path.normpath(
    os.path.join(HERE, "..", "..", "training", "simple", "assets", "rig_arm_fixed.xml")
)
PREVIEW_JSON = os.path.join(HERE, "preview.json")

JOINT_NAMES = ("joint1", "joint2", "joint3", "joint4", "joint5")
GHOST_PREFIX = "g_"
# 设备角度（get_pose.angles / solve.angles，弧度，固件 arm_angle 约定）→ MJCF qpos
JOINT_SIGN = (1.0, 1.0, 1.0, -1.0, -1.0)
JOINT_OFFSET = (math.pi, 0.0, 0.0, 0.0, 0.0)

GHOST_RGBA_LIVE = np.array([0.25, 0.65, 1.0, 0.22])
GHOST_RGBA_PREVIEW = np.array([1.0, 0.55, 0.10, 0.30])
GHOST_RGBA_BAD = np.array([1.0, 0.15, 0.15, 0.28])
MARKER_RGBA_LIVE = np.array([0.1, 0.9, 0.25, 0.55])
MARKER_RGBA_PREVIEW = np.array([1.0, 0.55, 0.1, 0.65])


def device_to_mjcf(angles_rad) -> np.ndarray:
    """设备关节角（弧度，arm_angle 约定）→ MJCF joint1..5 角度。"""
    d = np.asarray(angles_rad, dtype=float)
    return np.array(JOINT_SIGN) * d + np.array(JOINT_OFFSET)


def build_model(xml_path: str):
    """固定底座 MJCF + 带前缀 g_ 的半透明虚影（同一模型 attach 两份）。"""
    spec = mujoco.MjSpec.from_file(xml_path)
    spec.modelname = "rig_arm_live"
    ghost = mujoco.MjSpec.from_file(xml_path)
    frame = spec.worldbody.add_frame()
    spec.attach(ghost, prefix=GHOST_PREFIX, frame=frame)
    model = spec.compile()

    for i in range(model.ngeom):
        name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, i)
        if not name or not name.startswith(GHOST_PREFIX):
            continue
        model.geom_contype[i] = 0
        model.geom_conaffinity[i] = 0
        # 虚影的底座/基座与实体完全重合，隐藏以免透明叠加发花
        if name.startswith(GHOST_PREFIX + "foundation") or name.startswith(GHOST_PREFIX + "base"):
            model.geom_rgba[i] = [0.0, 0.0, 0.0, 0.0]
        else:
            model.geom_rgba[i] = GHOST_RGBA_LIVE
    return model


def _id(model, obj, name):
    i = mujoco.mj_name2id(model, obj, name)
    if i < 0:
        raise ValueError("MJCF 中找不到 %s" % name)
    return i


def _set_ghost_color(model, rgba):
    for i in range(model.ngeom):
        name = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, i)
        if name and name.startswith(GHOST_PREFIX) and not (
            name.startswith(GHOST_PREFIX + "foundation") or name.startswith(GHOST_PREFIX + "base")
        ):
            model.geom_rgba[i] = rgba


def draw_marker(viewer, pos, R, rgba):
    """在 user_scn 里画目标末端小球 + 前向短轴（半透明）。"""
    scn = viewer.user_scn
    if scn.ngeom + 2 > scn.maxgeom:
        return
    pos = np.asarray(pos, dtype=float)
    g = scn.geoms[scn.ngeom]
    mujoco.mjv_initGeom(
        g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([0.006, 0.0, 0.0]), pos, np.eye(3).flatten(),
        np.asarray(rgba, dtype=np.float32),
    )
    scn.ngeom += 1

    fwd = np.asarray(R, dtype=float)[:, 0]
    fwd = fwd / max(np.linalg.norm(fwd), 1e-9)
    center = pos + fwd * 0.025
    ref = np.array([0.0, 0.0, 1.0]) if abs(fwd[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    x = ref - fwd * np.dot(ref, fwd)
    x /= np.linalg.norm(x)
    y = np.cross(fwd, x)
    mat = np.column_stack([x, y, fwd]).flatten()
    g2 = scn.geoms[scn.ngeom]
    mujoco.mjv_initGeom(
        g2, mujoco.mjtGeom.mjGEOM_CAPSULE, np.array([0.002, 0.025, 0.0]), center, mat,
        np.asarray(rgba, dtype=np.float32),
    )
    scn.ngeom += 1


def read_preview():
    """读取控制面板写的预览目标（preview.json）。不存在/非法返回 None。"""
    try:
        with open(PREVIEW_JSON, "r", encoding="utf-8") as f:
            obj = json.load(f)
        t = obj.get("targets", obj)
        out = {
            "x": float(t["x"]),
            "y": float(t["y"]),
            "z": float(t["z"]),
            "yaw": float(t["yaw"]),
            "pitch": float(t["pitch"]),
            "roll": float(t["roll"]),
        }
        if isinstance(obj.get("mode"), str):
            out["mode"] = obj["mode"]
        return out
    except Exception:
        return None


def solve_preview(solver: RigArmIK, tgt: dict, mode: str = "orientation_first"):
    """目标（cm/度）→ (ok, q_mj[5], p_ee[3], R_ee[3,3], info)，失败返回 None。

    mode 与固件 IK 模式一致；cold=True（确定性冷启动）让预览不依赖历史。
    与固件同算法（rig_arm_ik.py 是 ik.cc 的移植）。
    """
    x = tgt["x"] / 100.0
    y = tgt["y"] / 100.0
    z = tgt["z"] / 100.0
    res = solver.solve_ex(
        x, y, z, math.radians(tgt["roll"]), math.radians(tgt["pitch"]), math.radians(tgt["yaw"]),
        mode=mode, cold=True,
    )
    q_mj = device_to_mjcf(res["angles_rad"])
    p = np.array([x, y, z])
    from rig_arm_ik import rpy_to_rot

    R = rpy_to_rot(math.radians(tgt["roll"]), math.radians(tgt["pitch"]), math.radians(tgt["yaw"]))
    info = {
        "ok": res["ok"], "mode": mode, "pe": res["pos_err_m"], "oe": res["ori_err_rad"],
        "saturated": res["saturated"], "reachable": res["reachable"], "achieved": res["achieved"],
    }
    return res["ok"], q_mj, p, R, info


def main(argv=None):
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="RIG-Arm 3D 同步画面")
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--xml", default=DEFAULT_XML)
    ap.add_argument("--hz", type=float, default=25.0, help="轮询频率（默认 25 Hz；想更顺可 --hz 30）")
    ap.add_argument("--timeout", type=float, default=1.2, help="MCP 请求超时（秒）")
    args = ap.parse_args(argv)

    if not os.path.isfile(args.xml):
        print("找不到 MJCF：%s" % args.xml, file=sys.stderr)
        return 2
    model = build_model(args.xml)
    data = mujoco.MjData(model)

    jadr = [_id(model, mujoco.mjtObj.mjOBJ_JOINT, n) for n in JOINT_NAMES]
    qadr = [int(model.jnt_qposadr[j]) for j in jadr]
    gqadr = [int(model.jnt_qposadr[_id(model, mujoco.mjtObj.mjOBJ_JOINT, GHOST_PREFIX + n)]) for n in JOINT_NAMES]
    site_actual = _id(model, mujoco.mjtObj.mjOBJ_SITE, "screen_center")

    client = RigArmClient(args.url, timeout=args.timeout)
    solver_live = RigArmIK()
    solver_preview = RigArmIK()

    q_actual = np.zeros(5)
    q_ghost = np.zeros(5)
    dev_deg = np.zeros(5)
    ghost_ok = False
    have_pose = False
    have_target = False
    last_err = ""
    online = False
    last_status = 0.0
    last_offline_print = 0.0
    last_ghost_src = None
    last_text = 0.0
    overlay = "RIG-Arm 3D | waiting for device get_pose"

    print("RIG-Arm 3D viewer | MJCF=%s | 设备=%s | %.0f Hz" % (args.xml, args.url, args.hz))
    print("映射 sign=%s offset=%s（设备弧度→MJCF）" % (JOINT_SIGN, tuple(round(o / math.pi, 3) for o in JOINT_OFFSET)))
    print("等设备 self.arm.get_pose …（Ctrl+C 或关闭窗口退出）")

    period = 1.0 / max(1.0, args.hz)
    with mujoco.viewer.launch_passive(model, data, show_left_ui=False, show_right_ui=False) as viewer:
        viewer.cam.lookat[:] = [0.0, 0.0, 0.13]
        viewer.cam.distance = 0.62
        viewer.cam.azimuth = 150.0
        viewer.cam.elevation = -18.0

        while viewer.is_running():
            t0 = time.time()
            pose = None
            try:
                pose = client.get_pose()
                if not online:
                    print("[%s] 设备在线，get_pose 已连接" % time.strftime("%H:%M:%S"))
                online = True
                last_err = ""
            except (McpError, Exception) as exc:  # noqa: BLE001 - 任何失败都按离线处理
                if online or time.time() - last_offline_print > 2.0:
                    print("[%s] OFFLINE：%s（保持上次姿态，重试中）" % (time.strftime("%H:%M:%S"), str(exc)[:120]))
                    last_offline_print = time.time()
                online = False
                last_err = str(exc)

            if isinstance(pose, dict):
                angles = pose.get("angles")
                if angles is not None and len(angles) == 5:
                    q_actual = device_to_mjcf(angles)
                    have_pose = True
                    dev_deg = np.rad2deg(np.asarray(angles, dtype=float))
                targets = pose.get("targets")
                ik_info = pose.get("ik") if isinstance(pose.get("ik"), dict) else {}
                dev_mode = pose.get("mode") or ik_info.get("mode") or "orientation_first"
                marker_pos = marker_R = marker_rgba = None
                ghost_info = None
                if isinstance(targets, dict):
                    have_target = True
                    res = solve_preview(solver_live, targets, dev_mode)
                    if res is not None:
                        ghost_ok, q_ghost, marker_pos, marker_R, ghost_info = res
                        marker_rgba = MARKER_RGBA_LIVE
                preview = read_preview()
                ghost_src = "device"
                if preview is not None:
                    ghost_src = "preview"
                    res = solve_preview(solver_preview, preview, preview.get("mode") or dev_mode)
                    if res is not None:
                        ghost_ok, q_ghost, marker_pos, marker_R, ghost_info = res
                        marker_rgba = MARKER_RGBA_PREVIEW
                if ghost_src != last_ghost_src:
                    print("[%s] 虚影来源：%s" % (time.strftime("%H:%M:%S"), "preview.json 预览" if ghost_src == "preview" else "设备 get_pose.targets"))
                    last_ghost_src = ghost_src
                if ghost_src == "preview":
                    _set_ghost_color(model, GHOST_RGBA_PREVIEW if ghost_ok else GHOST_RGBA_BAD)
                else:
                    _set_ghost_color(model, GHOST_RGBA_LIVE if ghost_ok else GHOST_RGBA_BAD)

                if isinstance(targets, dict):
                    extra = ""
                    if ghost_info is not None:
                        extra = " | %s pe=%.1fmm oe=%.1f°%s %s" % (
                            ghost_info["mode"], ghost_info["pe"] * 1000, math.degrees(ghost_info["oe"]),
                            (" sat=" + ",".join(ghost_info["saturated"])) if ghost_info["saturated"] else "",
                            ghost_info["reachable"])
                    overlay = "RIG-Arm 3D | ONLINE | tgt=(%.0f,%.0f,%.0f)cm yaw=%.0f pitch=%.0f roll=%.0f | ghost=%s%s%s" % (
                        targets.get("x", 0), targets.get("y", 0), targets.get("z", 0),
                        targets.get("yaw", 0), targets.get("pitch", 0), targets.get("roll", 0),
                        "preview" if ghost_src == "preview" else "target",
                        "" if ghost_ok else " (IK not converged)",
                        extra,
                    )
                else:
                    overlay = "RIG-Arm 3D | ONLINE | no targets"

                # 写模型
                data.qpos[qadr] = q_actual
                data.qpos[gqadr] = q_ghost
                mujoco.mj_forward(model, data)

                # 目标标记（user_scn）
                viewer.user_scn.ngeom = 0
                if marker_pos is not None:
                    draw_marker(viewer, marker_pos, marker_R, marker_rgba)

                if time.time() - last_status >= 1.0:
                    last_status = time.time()
                    ee = data.site_xpos[site_actual]
                    if isinstance(targets, dict):
                        tgt_txt = "tgt=(%.0f,%.0f,%.0f)cm yaw=%.0f pitch=%.0f roll=%.0f" % (
                            targets.get("x", 0), targets.get("y", 0), targets.get("z", 0),
                            targets.get("yaw", 0), targets.get("pitch", 0), targets.get("roll", 0),
                        )
                        terr = float(np.linalg.norm(ee - np.array([targets["x"] / 100.0, targets["y"] / 100.0, targets["z"] / 100.0])))
                        terr_txt = " EE=%.1f,%.1f,%.1fcm |EE-tgt|=%.1fmm" % (ee[0] * 100, ee[1] * 100, ee[2] * 100, terr * 1000)
                    else:
                        tgt_txt = "tgt=(无)"
                        terr_txt = " EE=%.1f,%.1f,%.1fcm" % (ee[0] * 100, ee[1] * 100, ee[2] * 100)
                    print(
                        "[%s] ONLINE fb=[%s]deg %s ik_ok=%s mode=%s idle=%s fb_valid=%s | ghost=%s%s%s"
                        % (
                            time.strftime("%H:%M:%S"),
                            " ".join("%6.1f" % v for v in dev_deg),
                            tgt_txt,
                            pose.get("ik_ok"),
                            dev_mode,
                            pose.get("idle_motion"),
                            pose.get("fb_valid"),
                            "ok" if ghost_ok else "未收敛",
                            terr_txt,
                            (" pe=%.1fmm oe=%.1f° sat=%s" % (
                                ghost_info["pe"] * 1000, math.degrees(ghost_info["oe"]),
                                ",".join(ghost_info["saturated"]) or "-")) if ghost_info is not None else "",
                        )
                    )
            else:
                # 离线：不更新 qpos，仅清空目标标记
                viewer.user_scn.ngeom = 0
                overlay = "RIG-Arm 3D | OFFLINE | %s" % (last_err[:60] if last_err else "retrying get_pose")

            if time.time() - last_text >= 0.5:
                last_text = time.time()
                try:
                    viewer.set_texts(
                        (mujoco.mjtFontScale.mjFONTSCALE_100, mujoco.mjtGridPos.mjGRID_TOPLEFT, overlay, None)
                    )
                except Exception:
                    pass

            mujoco.mj_forward(model, data)
            viewer.sync()
            dt = time.time() - t0
            if dt < period:
                time.sleep(period - dt)

    client.close()
    print("viewer 已退出")
    return 0


if __name__ == "__main__":
    sys.exit(main())

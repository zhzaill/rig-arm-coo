"""真机实测：IK 网格（只读 solve）与 move_to 回归。

用法：
  python test_live.py --solve-only [--mode position_first]   # 只读 solve 全网格，不驱动
  python test_live.py [--mode orientation_first] [--cases all|subset]  # move_to 子集 + 反馈比对
  python test_live.py --url http://192.168.1.20/mcp

说明：
  - 不刷机、不改固件；只调用 get_pose / solve / move_to / idle_motion。
  - 判定按模式：position_first 看 pe<=5mm；orientation_first 看 oe<=2.9°；balanced 看 pe<=15mm 且 oe<=5.7°；
    同时记录“IK 预测残差”（get_pose.ik 或本地同算法）与“反馈跟踪误差”（|FK(反馈)-achieved|）。
  - 结束时恢复初始 targets 与 idle_motion 状态。
"""

from __future__ import annotations

import argparse
import math
import os
import sys
import time

import mujoco
import numpy as np

from mcp_client import DEFAULT_URL, McpError, RigArmClient
from rig_arm_ik import RigArmIK, fk as fw_fk, orientation_error, rpy_to_rot, geodesic_error
from viewer import DEFAULT_XML, JOINT_NAMES, build_model, device_to_mjcf

HERE = os.path.dirname(os.path.abspath(__file__))

# (name, x, y, z, yaw, pitch, roll)  x,y,z cm；yaw,pitch,roll 度
GRID = [
    ("base", 0, 0, 20, 0, 0, 0),
    ("x+2", 2, 0, 20, 0, 0, 0),
    ("x-2", -2, 0, 20, 0, 0, 0),
    ("x+4", 4, 0, 20, 0, 0, 0),
    ("x-4", -4, 0, 20, 0, 0, 0),
    ("y+2", 0, 2, 20, 0, 0, 0),
    ("y-2", 0, -2, 20, 0, 0, 0),
    ("z15", 0, 0, 15, 0, 0, 0),
    ("z23", 0, 0, 23, 0, 0, 0),
    ("yaw-45", 0, 0, 20, -45, 0, 0),
    ("yaw-20", 0, 0, 20, -20, 0, 0),
    ("yaw+20", 0, 0, 20, 20, 0, 0),
    ("yaw+45", 0, 0, 20, 45, 0, 0),
    ("pitch-30", 0, 0, 20, 0, -30, 0),
    ("pitch-15", 0, 0, 20, 0, -15, 0),
    ("pitch+15", 0, 0, 20, 0, 15, 0),
    ("pitch+30", 0, 0, 20, 0, 30, 0),
    ("roll-30", 0, 0, 20, 0, 0, -30),
    ("roll-15", 0, 0, 20, 0, 0, -15),
    ("roll+15", 0, 0, 20, 0, 0, 15),
    ("roll+30", 0, 0, 20, 0, 0, 30),
    ("corner+", 4, 2, 23, 45, 30, 30),
    ("corner-", -4, -2, 15, -45, -30, -30),
    ("xy1", 2, 1, 20, 0, 0, 0),
    ("xy1_yaw20", 2, 1, 20, 20, 0, 0),
]
SUBSET = ["base", "x+2", "x-2", "y+2", "z15", "z23", "yaw+20", "pitch-15", "pitch-30", "roll+15"]


def dev_to_internal_q(deg):
    """设备角度(度, arm_angle 约定) → 固件 FK 内部 q(弧度)。"""
    d = [math.radians(v) for v in deg]
    return np.array([d[0], d[1], -d[2], d[3], -d[4]])


def mjcf_ee(model, data, sid, qadr, angles_rad):
    data.qpos[qadr] = device_to_mjcf(angles_rad)
    mujoco.mj_forward(model, data)
    return data.site_xpos[sid].copy()


def get_pose(client):
    p = client.get_pose()
    if not isinstance(p, dict):
        raise RuntimeError("get_pose 返回非 JSON：%r" % (p,))
    return p


def fmt_pose(p):
    a = p.get("angles")
    t = p.get("targets", {})
    ang = "None" if a is None else "[" + " ".join("%.1f" % math.degrees(v) for v in a) + "]"
    return "angles_deg=%s targets=(x=%.1f y=%.1f z=%.1f yaw=%.1f pitch=%.1f roll=%.1f) ik_ok=%s idle=%s fb_valid=%s" % (
        ang, t.get("x", 0), t.get("y", 0), t.get("z", 0), t.get("yaw", 0), t.get("pitch", 0), t.get("roll", 0),
        p.get("ik_ok"), p.get("idle_motion"), p.get("fb_valid"))


def mode_ok(mode, pe, oe):
    if mode == "position_first":
        return pe <= 0.005
    if mode == "orientation_first":
        return oe <= 0.05
    if mode == "balanced":
        return pe <= 0.015 and oe <= 0.10
    return pe < 0.02


def analyze(model, data, sid, qadr, pose, mode):
    """反馈 FK / MJCF / 目标 / IK achieved 的残差与判定。"""
    a = pose.get("angles")
    t = pose.get("targets", {})
    if not a:
        return "angles=None"
    deg = [math.degrees(v) for v in a]
    p_fw, R_fw = fw_fk(dev_to_internal_q(deg))
    p_mj = mjcf_ee(model, data, sid, qadr, a)
    tgt = np.array([t.get("x", 0) / 100.0, t.get("y", 0) / 100.0, t.get("z", 0) / 100.0])
    R_tgt = rpy_to_rot(math.radians(t.get("roll", 0)), math.radians(t.get("pitch", 0)), math.radians(t.get("yaw", 0)))
    pe_fb = float(np.linalg.norm(p_fw - tgt))
    oe_fb = float(geodesic_error(R_tgt, R_fw)[0])
    ik = pose.get("ik") or {}
    track_txt = ""
    if isinstance(ik.get("achieved"), dict):
        ach = ik["achieved"]
        p_ach = np.array([ach.get("x", 0) / 100.0, ach.get("y", 0) / 100.0, ach.get("z", 0) / 100.0])
        R_ach = rpy_to_rot(math.radians(ach.get("roll", 0)), math.radians(ach.get("pitch", 0)), math.radians(ach.get("yaw", 0)))
        pe_track = float(np.linalg.norm(p_fw - p_ach))
        oe_track = float(geodesic_error(R_ach, R_fw)[0])
        track_txt = " | track(fb-achieved)=%.1fmm/%.1f°" % (pe_track * 1000, math.degrees(oe_track))
    verdict = "OK" if mode_ok(mode, pe_fb, oe_fb) else "NG"
    return ("fwEE=(%.1f,%.1f,%.1f)cm mjEE=(%.1f,%.1f,%.1f)cm tgt=(%.1f,%.1f,%.1f)cm "
            "pe_fb=%.1fmm oe_fb=%.2f° [%s %s]%s ik=(%s pe=%.1fmm oe=%.2f° sat=%s %s)") % (
        p_fw[0] * 100, p_fw[1] * 100, p_fw[2] * 100,
        p_mj[0] * 100, p_mj[1] * 100, p_mj[2] * 100,
        tgt[0] * 100, tgt[1] * 100, tgt[2] * 100,
        pe_fb * 1000, math.degrees(oe_fb), verdict, mode, track_txt,
        ik.get("mode", "-"), float(ik.get("pos_err_m", 0)) * 1000, math.degrees(float(ik.get("ori_err_rad", 0))),
        ik.get("saturated", []), ik.get("reachable", "-"))


def solve_only(client, mode):
    print("== solve-only 网格（只读，不驱动） mode=%s" % mode)
    local = RigArmIK()
    rows = []
    for name, x, y, z, yaw, pitch, roll in GRID:
        args = dict(x=x, y=y, z=z, yaw=yaw, pitch=pitch, roll=roll, mode=mode, cold=True)
        try:
            r = client.call_tool("self.arm.solve", args)
        except McpError as exc:
            print("%-10s 设备 solve 失败: %s" % (name, exc))
            continue
        if not isinstance(r, dict):
            print("%-10s 返回: %r" % (name, r))
            continue
        lr = local.solve_ex(x / 100.0, y / 100.0, z / 100.0, math.radians(roll), math.radians(pitch),
                            math.radians(yaw), mode=mode, cold=True)
        d_ang = max(abs(math.degrees(a) - b) for a, b in zip(r.get("angles", []), lr["angles_deg"])) if r.get("angles") else 0.0
        d_pe = abs(float(r.get("pos_err_m", 0)) - lr["pos_err_m"]) * 1000
        d_oe = abs(float(r.get("ori_err_rad", 0)) - lr["ori_err_rad"]) * 1000
        dev_mode = r.get("mode", "?")
        print("%-10s (%d,%d,%d; %d,%d,%d) ok=%-5s pe=%5.1fmm oe=%5.2f° sat=%-8s %-20s it=%-3s | py Δang=%.3f° Δpe=%.2fmm Δoe=%.2fmrad" % (
            name, x, y, z, yaw, pitch, roll, r.get("ok"), float(r.get("pos_err_m", 0)) * 1000,
            math.degrees(float(r.get("ori_err_rad", 0))), r.get("saturated", []), r.get("reachable", "-"),
            r.get("iters", "-"), d_ang, d_pe, d_oe))
        rows.append((name, r))
    if rows:
        pes = [float(r.get("pos_err_m", 0)) * 1000 for _, r in rows]
        oes = [math.degrees(float(r.get("ori_err_rad", 0))) for _, r in rows]
        oks = sum(1 for _, r in rows if r.get("ok"))
        print("汇总[%s]: n=%d ok=%d/%d pe(mean/median/max)=%.1f/%.1f/%.1fmm oe(mean/median/max)=%.2f/%.2f/%.2f°" % (
            mode, len(rows), oks, len(rows), float(np.mean(pes)), float(np.median(pes)), float(np.max(pes)),
            float(np.mean(oes)), float(np.median(oes)), float(np.max(oes))))
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--mode", default="orientation_first")
    ap.add_argument("--solve-only", action="store_true")
    ap.add_argument("--cases", default="subset", choices=("subset", "all"))
    ap.add_argument("--wait", type=float, default=2.0)
    args = ap.parse_args()

    model = build_model(DEFAULT_XML)
    data = mujoco.MjData(model)
    qadr = [int(model.jnt_qposadr[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, n)]) for n in JOINT_NAMES]
    sid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, "screen_center")

    client = RigArmClient(args.url, timeout=6.0)
    tools = [t["name"] for t in client.list_tools()]
    print("工具数:", len(tools), [n for n in tools if n in ("self.arm.get_pose", "self.arm.solve", "self.arm.move_to", "self.arm.idle_motion")])
    if "self.arm.get_pose" not in tools:
        print("get_pose 未上线，退出")
        return 2

    if args.solve_only:
        solve_only(client, args.mode)
        client.close()
        return 0

    p0 = get_pose(client)
    print("初始:", fmt_pose(p0))
    t0 = p0.get("targets", {})
    idle0 = bool(p0.get("idle_motion", False))
    restore = dict(x=int(round(t0.get("x", 0))), y=int(round(t0.get("y", 0))), z=int(round(t0.get("z", 20))),
                   yaw=int(round(t0.get("yaw", 0))), pitch=int(round(t0.get("pitch", 0))), roll=int(round(t0.get("roll", 0))))

    # 关掉 idle_motion，避免正弦叠加干扰读数
    try:
        print("idle_motion(0) ->", client.call_tool("self.arm.idle_motion", {"enable": 0}))
    except McpError as exc:
        print("idle_motion(0) 失败:", exc)
    time.sleep(0.8)

    cases = GRID if args.cases == "all" else [c for c in GRID if c[0] in SUBSET]
    for name, x, y, z, yaw, pitch, roll in cases:
        try:
            r = client.move_to(x, y, z, yaw, pitch, roll, mode=args.mode)
        except McpError as exc:
            print("%-10s move_to 失败: %s" % (name, exc))
            continue
        time.sleep(args.wait)
        p = get_pose(client)
        print("%-10s move_to(%d,%d,%d; %d,%d,%d; mode=%s) -> %s" % (name, x, y, z, yaw, pitch, roll, args.mode, r))
        print("           ", fmt_pose(p))
        print("           ", analyze(model, data, sid, qadr, p, args.mode))

    # 恢复初始目标与 idle 状态
    try:
        r = client.move_to(**restore, mode="orientation_first")
        print("恢复目标", restore, "->", r)
        time.sleep(1.5)
        print("idle_motion(%d) ->" % (1 if idle0 else 0), client.call_tool("self.arm.idle_motion", {"enable": 1 if idle0 else 0}))
        print("最终:", fmt_pose(get_pose(client)))
    except McpError as exc:
        print("恢复失败:", exc)
    client.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

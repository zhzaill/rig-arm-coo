#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""RIG-Arm 卡卡 · MJCF 数字影子（现实反馈角 → 虚拟形态）

核心是 digital shadow：把设备现实反馈 angles(设备弧度 d) 按 q = sign*d + offset 映射为
MJCF qpos，再 mj_forward 得到固定底座模型的虚拟形态。它不是用命令/目标倒推现实，
也不是只统计报表；下面四项都是这个虚拟形态的派生读数（全部只读，不驱动、不写目标、不改设备状态）：
  1. 屏幕中心轨迹：反馈 angles(设备弧度 d) → MJCF qpos（q = sign*d + offset）→ screen_center 世界坐标
  2. 视线方向代理：screen_center site 的局部 +x 轴（脸/屏幕前向）→ 水平角 yaw / 俯仰 pitch
  3. 最小剩余角：固件软夹限 kLimLoDeg/kLimHiDeg（idle_motion.cc；counts × 300/1024）到当前角度的最小余量
  4. 读数未变化时长：angles 最后一次变化到当前读数的秒数（**主机侧近似**；当前固件无每轴序号/采样时间戳，
     因此它不是原生反馈年龄，真实反馈年龄标为 unknown）

用法：
  python shadow.py --demo                         # 离线演示（内置 yaw 0→+20→-20→0，含重复读数段）
  python shadow.py --demo --view                  # 额外打开 MuJoCo 原生 3D 窗口回放
  python shadow.py --demo --view --loop           # 循环回放
  python shadow.py --demo --snapshot out.png      # 离屏渲染一张 PNG（不开窗）
  python shadow.py --demo --out r.json            # 另存报告（求解器 review-effect.mjs 的契约）
  python shadow.py --live --hz 5 --seconds 10     # 在线只读轮询 self.arm.get_pose（设备离线会失败）
  python shadow.py --samples rec.json --view      # 回放：{"samples":[{"t":0.0,"angles":[rad...]}, ...]} 或直接 [ ... ]

报告中的 age_s / max_feedback_age_s 为兼容既有求解器读取而保留原名，但语义是
“主机侧读数未变化时长（近似）”，不是硬件采样年龄；详见 AGENTS.md 与 shadow.py.agent.md。
"""
import argparse
import json
import math
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
DEFAULT_XML = os.path.join(ROOT, "training", "simple", "assets", "rig_arm_fixed.xml")
SCHEMA = "rig_arm_shadow/v1"
CHANGE_EPS = 1e-6  # 弧度；约 0.000057°，用于判断主机读到的 angles 是否变化

# 设备弧度 d → MJCF qpos（viewer.py 同一映射）
JOINT_SIGN = np.array([1.0, 1.0, 1.0, -1.0, -1.0])
JOINT_OFFSET = np.array([math.pi, 0.0, 0.0, 0.0, 0.0])

# 固件软夹限（idle_motion.cc 的 kLimLoDeg / kLimHiDeg：counts * M_A / M_N，M_A=300, M_N=1024）
_LIM_LO_CNT = np.array([-505.0, -302.0, -480.0, -285.0, -252.0])
_LIM_HI_CNT = np.array([505.0, 302.0, 92.0, 285.0, 228.0])
LIM_LO = _LIM_LO_CNT * 300.0 / 1024.0
LIM_HI = _LIM_HI_CNT * 300.0 / 1024.0
JOINT_NAMES = ["J1", "J2", "J3", "J4", "J5"]


def load_model(xml):
    """加载固定底座 MJCF，返回 (model, data, screen_center site id)。"""
    import mujoco

    if not os.path.isfile(xml):
        raise FileNotFoundError("MJCF not found: " + xml)
    model = mujoco.MjModel.from_xml_path(xml)
    if model.nq < 5:
        raise RuntimeError("MJCF must have at least 5 hinge qpos (got nq=%d): %s" % (model.nq, xml))
    data = mujoco.MjData(model)
    sid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_SITE, "screen_center")
    if sid < 0:
        raise RuntimeError("screen_center site not found in " + xml)
    return model, data, sid


def _validate_angles(angles, where="angles"):
    """严格校验 5 路设备角（弧度）；坏数据不进入 FK。"""
    try:
        d = np.asarray(angles, dtype=float)
    except (TypeError, ValueError):
        raise ValueError("%s must be five finite numbers" % where)
    if d.shape != (5,):
        raise ValueError("%s must contain exactly 5 numbers (got shape %s)" % (where, d.shape))
    if not np.all(np.isfinite(d)):
        raise ValueError("%s contains non-finite values" % where)
    return d


def qpos_from_d(d):
    """设备弧度 d → MJCF joint1..5 的 qpos。"""
    d = _validate_angles(d, "angles")
    return JOINT_SIGN * d + JOINT_OFFSET


def forward(model, data, sid, d):
    """返回 (屏幕中心世界坐标 m, 脸/屏幕前向单位向量)。d = 设备弧度 angles。"""
    import mujoco

    data.qpos[:5] = qpos_from_d(d)
    mujoco.mj_forward(model, data)
    pos = np.array(data.site_xpos[sid], dtype=float)
    mat = np.array(data.site_xmat[sid], dtype=float).reshape(3, 3)
    direction = mat[:, 0].copy()  # site 局部 +x = 脸/屏幕前向（与 body face 同向）
    return pos, direction


def margins_deg(d_rad):
    """各关节到固件软夹限的余量（度）。d 为设备弧度（arm_angle 约定）。"""
    d_deg = np.degrees(_validate_angles(d_rad, "angles"))
    lo = d_deg - LIM_LO
    hi = LIM_HI - d_deg
    m = np.minimum(lo, hi)
    i = int(np.argmin(m))
    return d_deg, m, i


def dir_angles(direction):
    """世界系单位方向 → (水平角 yaw°, 俯仰角 pitch°)，正俯仰向上。"""
    yaw = math.degrees(math.atan2(direction[1], direction[0]))
    pitch = math.degrees(math.asin(max(-1.0, min(1.0, direction[2]))))
    return yaw, pitch


def format_ik(ik):
    """把设备 ik 诊断压成一行；字符串原样返回；None 返回 None。"""
    if ik is None:
        return None
    if isinstance(ik, str):
        return ik
    if isinstance(ik, dict):
        parts = []
        if ik.get("mode") is not None:
            parts.append(str(ik.get("mode")))
        if ik.get("pos_err_m") is not None:
            try:
                parts.append("pe=%.1fmm" % (float(ik["pos_err_m"]) * 1000.0))
            except (TypeError, ValueError):
                pass
        if ik.get("ori_err_rad") is not None:
            try:
                parts.append("oe=%.1f°" % math.degrees(float(ik["ori_err_rad"])))
            except (TypeError, ValueError):
                pass
        return " ".join(parts) if parts else json.dumps(ik, ensure_ascii=False)[:160]
    return str(ik)


def fmt_state(t, age, pos, direction, m, i, ik=None):
    yaw, pitch = dir_angles(direction)
    line = ("t=%5.2fs unchanged=%5.2fs face=(%7.2f,%7.2f,%7.2f)mm dir=(%+6.1f°,%+5.1f°) margin=%5.2f°(%s)"
            % (t, age, pos[0] * 1000, pos[1] * 1000, pos[2] * 1000, yaw, pitch, m[i], JOINT_NAMES[i]))
    text_ik = format_ik(ik)
    if text_ik:
        line += " ik=%s" % text_ik
    return line


def run(samples, model, data, sid, out_path=None, print_rows=True):
    """回放 samples（[{t, angles(rad), ik?}]），返回报告 dict。

    每个样本先用现实 angles 算 qpos_mj（MJCF joint1..5）并 mj_forward 得到虚拟形态，
    再从虚拟形态读 screen_center / site +x 等派生量。t 为秒，必须有限且非递减。
    age_s 是主机侧“angles 距上次变化”的时长（近似），不是原生每轴反馈年龄；
    当前固件没有该元数据，summary 中明确标为 unavailable。
    """
    rows = []
    prev_d = None
    last_change_t = None
    prev_t = None
    t0 = None
    for idx, s in enumerate(samples):
        if not isinstance(s, dict):
            raise ValueError("sample %d must be an object" % idx)
        try:
            t = float(s["t"])
        except (KeyError, TypeError, ValueError):
            raise ValueError("sample %d: t must be a finite number" % idx)
        if not math.isfinite(t):
            raise ValueError("sample %d: t must be finite" % idx)
        if prev_t is not None and t < prev_t:
            raise ValueError("sample %d: t decreases from %.6f to %.6f (must be non-decreasing)" % (idx, prev_t, t))
        prev_t = t
        if t0 is None:
            t0 = t
        d = _validate_angles(s.get("angles"), "sample %d angles" % idx)
        if prev_d is None or float(np.max(np.abs(d - prev_d))) > CHANGE_EPS:
            last_change_t = t
            prev_d = d.copy()
        age = t - last_change_t
        pos, direction = forward(model, data, sid, d)
        d_deg, m, i = margins_deg(d)
        yaw, pitch = dir_angles(direction)
        ik = s.get("ik")
        rows.append({"t": round(t - t0, 3), "age_s": round(age, 3),
                     "qpos_mj": [round(float(v), 6) for v in qpos_from_d(d)],
                     "face_mm": [round(float(v) * 1000, 3) for v in pos],
                     "dir_yaw_deg": round(yaw, 3), "dir_pitch_deg": round(pitch, 3),
                     "min_margin_deg": round(float(m[i]), 3), "min_margin_joint": JOINT_NAMES[i],
                     "margins_deg": [round(float(v), 3) for v in m],
                     "d_deg": [round(float(v), 3) for v in d_deg]})
        if print_rows:
            print(fmt_state(t - t0, age, pos, direction, m, i, ik))
    if not rows:
        return {"schema": SCHEMA, "samples": [], "summary": {}}
    face = np.array([r["face_mm"] for r in rows])
    disp = face - face[0]
    max_unchanged = max(r["age_s"] for r in rows)
    summary = {
        "n": len(rows),
        "duration_s": rows[-1]["t"],
        "face_displacement_mm": {"dx": [round(float(disp[:, 0].min()), 3), round(float(disp[:, 0].max()), 3)],
                                 "dy": [round(float(disp[:, 1].min()), 3), round(float(disp[:, 1].max()), 3)],
                                 "dz": [round(float(disp[:, 2].min()), 3), round(float(disp[:, 2].max()), 3)]},
        "max_horizontal_displacement_mm": round(float(np.max(np.hypot(disp[:, 0], disp[:, 1]))), 3),
        "min_margin_deg": min(r["min_margin_deg"] for r in rows),
        "min_margin_at": min(rows, key=lambda r: r["min_margin_deg"])["min_margin_joint"],
        # 兼容旧字段名；语义见 age_s_semantics / note，不是原生反馈年龄。
        "max_feedback_age_s": max_unchanged,
        "max_unchanged_s": max_unchanged,
        "repeated_reads": sum(1 for r in rows[1:] if r["age_s"] > 0),
        "feedback_age_status": "unavailable_no_per_axis_sample_metadata",
        "age_s_semantics": "host_time_since_last_observed_angle_change_not_native_feedback_age",
        "note": "qpos_mj 是现实反馈 angles 映射出的 MJCF 虚拟形态关节角（joint1..5）；"
                "age_s 是主机侧 angles 最后一次变化的近似（固件尚无每轴序号/采样时间戳）；"
                "face 为 MJCF screen_center，非镜头光心；dir 为 site +x 代理，非标定光轴。",
    }
    rep = {"schema": SCHEMA, "samples": rows, "summary": summary}
    if out_path:
        parent = os.path.dirname(os.path.abspath(out_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(rep, f, ensure_ascii=False, indent=1)
        print("report ->", out_path)
    return rep


def demo_samples(dt=0.2, rest_deg=None):
    """离线演示：以真机静止姿态为基（x=1,y=-1,z=20,pitch=-17 的反馈），只动 yaw：
    0→+20°（1.6s）→ 保持重复读数 1.0s → -20°（1.6s）→ 回 0（1.6s）→ 保持重复读数 1.0s。"""
    if rest_deg is None:
        rest_deg = [0.0, -60.64, -102.54, -0.29, -59.77]
    base = np.radians(np.array(rest_deg, dtype=float))
    segs = [(0.0, 1.6, 0.0, 20.0), (1.6, 2.6, 20.0, 20.0), (2.6, 4.2, 20.0, -20.0),
            (4.2, 5.8, -20.0, 0.0), (5.8, 6.8, 0.0, 0.0)]
    out = []
    t = 0.0
    for (a, b, y0, y1) in segs:
        n = max(1, int(round((b - a) / dt)))
        for k in range(n):
            u = k / n
            y = y0 + (y1 - y0) * u
            d = base.copy()
            d[0] = math.radians(y)
            out.append({"t": t, "angles": d.tolist()})
            t += dt
    d = base.copy()
    d[0] = 0.0
    out.append({"t": t, "angles": d.tolist()})
    return out


def load_samples(path):
    """读取回放 JSON：{samples:[...]} / {rows:[...]} / [...]。

    每行可用 angles / d / d_rad（弧度，5 个）；t 缺省用行号。angles=null 或全缺角的行跳过。
    行内其它坏数据（非数值、非有限、非 5 个）在 run() 中报错，不静默吞掉。
    """
    with open(path, "r", encoding="utf-8-sig") as f:
        raw = json.load(f)
    if isinstance(raw, dict):
        raw = raw.get("samples", raw.get("rows"))
        if raw is None:
            raise ValueError("sample file object must contain 'samples' or 'rows'")
    if not isinstance(raw, list):
        raise ValueError("sample file must be a list or an object with a samples list")
    out = []
    for i, s in enumerate(raw):
        if not isinstance(s, dict):
            raise ValueError("sample %d must be an object" % i)
        ang = s.get("angles")
        if ang is None:
            ang = s.get("d")
        if ang is None:
            ang = s.get("d_rad")
        if ang is None:
            continue
        t_raw = s.get("t", i)
        try:
            t = float(t_raw)
        except (TypeError, ValueError):
            raise ValueError("sample %d: t must be a finite number" % i)
        if not math.isfinite(t):
            raise ValueError("sample %d: t must be finite" % i)
        out.append({"t": t, "angles": ang, "ik": s.get("ik")})
    return out


def live_samples(hz, seconds, url):
    """只读轮询 self.arm.get_pose，返回采样列表；不调用任何写工具。"""
    from mcp_client import RigArmClient

    c = RigArmClient(url=url, timeout=2.0)
    out = []
    start = time.monotonic()
    dt = 1.0 / max(0.5, hz)
    next_at = start
    try:
        while True:
            now = time.monotonic()
            if now - start >= seconds:
                break
            if next_at > now:
                time.sleep(next_at - now)
            try:
                p = c.get_pose()
            except Exception as e:  # noqa: BLE001 - 在线只读，失败就保留已有样本并退出
                print("get_pose failed at t=%.2f: %s" % (time.monotonic() - start, str(e)[:160]))
                break
            t = time.monotonic() - start
            if isinstance(p, dict):
                ang = p.get("angles")
                if ang is not None:
                    try:
                        _validate_angles(ang, "get_pose.angles")
                    except ValueError as e:
                        print("bad feedback at t=%.2f: %s" % (t, e))
                        break
                    ik = p.get("ik") if isinstance(p.get("ik"), dict) else None
                    out.append({"t": t, "angles": ang, "ik": ik})
                else:
                    print("no feedback (angles=null) at t=%.2f" % t)
            else:
                print("get_pose returned non-object at t=%.2f" % t)
            now = time.monotonic()
            next_at += dt
            while next_at <= now:
                next_at += dt
    finally:
        try:
            c.close()
        except Exception:
            pass
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="RIG-Arm 卡卡 · MJCF 影子只读仪表")
    ap.add_argument("--xml", default=DEFAULT_XML)
    ap.add_argument("--demo", action="store_true", help="离线演示（内置序列）")
    ap.add_argument("--samples", help="回放 JSON：{samples:[{t,angles(rad)}]} 或 [...]")
    ap.add_argument("--live", action="store_true", help="在线只读轮询 self.arm.get_pose（不发送任何控制）")
    ap.add_argument("--hz", type=float, default=5.0)
    ap.add_argument("--seconds", type=float, default=8.0)
    ap.add_argument("--url", default="http://192.168.1.20/mcp")
    ap.add_argument("--out", help="报告 JSON 输出路径")
    visual = ap.add_mutually_exclusive_group()
    visual.add_argument("--view", action="store_true", help="打开 MuJoCo 原生 3D 窗口回放（回放完成后停住）")
    visual.add_argument("--snapshot", help="离屏渲染 PNG 输出路径（不打开窗口）")
    ap.add_argument("--loop", action="store_true", help="--view 时循环回放")
    ap.add_argument("--speed", type=float, default=1.0, help="--view 回放倍速（默认 1.0）")
    ap.add_argument("--width", type=int, default=1280, help="--snapshot 宽度")
    ap.add_argument("--height", type=int, default=800, help="--snapshot 高度")
    args = ap.parse_args(argv)

    if args.demo + bool(args.samples) + bool(args.live) > 1:
        ap.error("--demo / --samples / --live 只能选一个")
    if args.speed <= 0 or not math.isfinite(args.speed):
        ap.error("--speed 必须是正数")
    if args.width < 64 or args.height < 64:
        ap.error("--width/--height 至少 64")

    model, data, sid = load_model(args.xml)
    if args.demo:
        samples = demo_samples()
        source = "demo"
    elif args.samples:
        samples = load_samples(args.samples)
        source = "replay"
    elif args.live:
        samples = live_samples(args.hz, args.seconds, args.url)
        source = "live"
    else:
        ap.print_help()
        return 0
    if not samples:
        print("no samples")
        return 2
    print("# shadow: face=screen_center(mm)  dir=site +x axis (proxy)  margin=min distance to firmware soft limits  unchanged=host-side approx")
    rep = run(samples, model, data, sid, args.out)
    s = rep["summary"]
    print("# summary: n=%d  max_horizontal_displacement=%.2fmm  min_margin=%.2f°(%s)  max_unchanged=%.2fs  repeated_reads=%d"
          % (s["n"], s["max_horizontal_displacement_mm"], s["min_margin_deg"], s["min_margin_at"], s["max_feedback_age_s"], s["repeated_reads"]))
    print("# native per-axis feedback age: unknown (no per-axis sample metadata in get_pose)")
    if args.snapshot or args.view:
        from shadow_view import play, render_snapshot

        if args.snapshot:
            render_snapshot(model, data, samples, rep["samples"], args.snapshot, source=source,
                            width=args.width, height=args.height)
            print("snapshot ->", args.snapshot)
        else:
            play(model, data, samples, rep["samples"], source=source, loop=args.loop, speed=args.speed)
    return 0


if __name__ == "__main__":
    sys.exit(main())

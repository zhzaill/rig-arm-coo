#!/usr/bin/env python3
"""M0 静差谱采集（真机，写 yaw；默认只读预览）。

默认不连接/不驱动；只有 --execute 才连接 LAN MCP、开启 overlay hold、只改 yaw 扫点。
需要固件含 self.arm.motion_hold 与 get_pose.feedback（2026-12-23 M0 之后）。
前置：用户已批准、设备空闲、起始位姿安全且稳定；本脚本不改变 x/y/z/pitch/roll/mode/idle_motion。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from mcp_client import McpError, RigArmClient  # noqa: E402

DEFAULT_OFFSETS = [-48, -24, -20, 0, 20, 24, 48]
RECORD_SCHEMA = "rig_arm_static_error_frame/v1"
META_SCHEMA = "rig_arm_static_error_run/v1"
COO_STATUS = "http://127.0.0.1:17788/api/status"


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def compact(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def append_jsonl(path: Path, obj) -> None:
    with open(path, "a", encoding="utf-8") as f:
        f.write(compact(obj) + "\n")
        f.flush()


def write_json(path: Path, obj) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def coo_is_idle(timeout=1.5):
    try:
        with urllib.request.urlopen(COO_STATUS, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8"))
        phase = ((data.get("loop") or {}).get("phase") or {})
        return phase.get("state") == "idle" and not (phase.get("running") or []), phase.get("state")
    except Exception as e:  # noqa: BLE001
        return False, "unavailable:" + str(e)[:80]


def yaw_of(feedback):
    a = (feedback or {}).get("achieved") or {}
    v = a.get("yaw")
    return float(v) if isinstance(v, (int, float)) else None


def full_feedback(p):
    fb = p.get("feedback") if isinstance(p, dict) else None
    if not isinstance(fb, dict):
        return None
    seq, age, pos = fb.get("seq"), fb.get("age_ms"), fb.get("pos")
    if not (isinstance(seq, list) and len(seq) == 5 and all(isinstance(x, int) for x in seq)):
        return None
    if not (isinstance(age, list) and len(age) == 5 and all(x is None or isinstance(x, (int, float)) for x in age)):
        return None
    if not (isinstance(pos, list) and len(pos) == 5):
        return None
    if yaw_of(fb) is None:
        return None
    return fb


def pose_ok(p):
    fb = full_feedback(p)
    return bool(p and p.get("calibrate_mode") == 0 and p.get("fb_valid") is True and fb is not None)


def check_targets(p, baseline, expect_yaw):
    t = p.get("targets") or {}
    for k in ("x", "y", "z", "roll", "pitch"):
        a, b = t.get(k), baseline.get(k)
        if not isinstance(a, (int, float)) or not isinstance(b, (int, float)) or abs(a - b) > 0.03:
            raise RuntimeError(f"target {k} changed: {a!r} != baseline {b!r}")
    y = t.get("yaw")
    if not isinstance(y, (int, float)) or abs(y - expect_yaw) > 0.05:
        raise RuntimeError(f"target yaw changed: {y!r} != {expect_yaw}")


def check_safety(p, baseline, expect_yaw):
    if not pose_ok(p):
        raise RuntimeError("precondition lost: no fresh pose/feedback or calibrate mode")
    if p.get("ik_ok") is not True:
        raise RuntimeError("precondition lost: ik_ok not true")
    ik = p.get("ik") or {}
    if ik.get("saturated_mask") != 0:
        raise RuntimeError("precondition lost: saturated_mask != 0")
    if p.get("mode") != baseline.get("mode"):
        raise RuntimeError("precondition lost: mode changed")
    check_targets(p, baseline, expect_yaw)


def parse_args():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--execute", action="store_true", help="真正连接并只写 yaw 执行（默认仅打印计划）")
    ap.add_argument("--offsets", default=",".join(str(x) for x in DEFAULT_OFFSETS),
                    help="相对起始 yaw 的偏移，逗号分隔；绝对值须 <=48")
    ap.add_argument("--cycles", type=int, default=2, help="升序+降序各一轮为一循环，重复次数（默认2）")
    ap.add_argument("--dwell-s", type=float, default=6.0, help="每个测量点命令后采样秒数（默认6）")
    ap.add_argument("--bridge-dwell-s", type=float, default=2.6, help="仅过桥中间点的等待秒数（默认2.6）")
    ap.add_argument("--hold-ttl-ms", type=int, default=5000, help="overlay hold TTL，2000..15000（默认5000）")
    ap.add_argument("--max-age-ms", type=float, default=1800.0, help="结论样本所需的最大每轴反馈年龄（默认1800）")
    ap.add_argument("--out", default="", help="输出目录；默认 State/m0-static-error/<UTC时间>")
    ap.add_argument("--skip-coo-idle-check", action="store_true")
    ap.add_argument("--timeout", type=float, default=4.0)
    return ap.parse_args()


def main():
    args = parse_args()
    try:
        offsets = sorted(set(int(x) for x in args.offsets.split(",") if x.strip()))
    except ValueError as e:
        raise SystemExit("坏 offsets: " + str(e))
    if not offsets or 0 not in offsets:
        raise SystemExit("offsets 必须含 0（休息位基准）")
    if max(abs(x) for x in offsets) > 48:
        raise SystemExit("首版标定只允许 |offset| <= 48")
    if args.cycles < 1 or args.cycles > 6:
        raise SystemExit("cycles 1..6")
    if not (2000 <= args.hold_ttl_ms <= 15000):
        raise SystemExit("hold-ttl-ms 2000..15000")
    if not (0.5 <= args.dwell_s <= 15.0) or not (0.5 <= args.bridge_dwell_s <= 8.0):
        raise SystemExit("dwell 范围不合")
    asc = list(offsets)
    desc = list(reversed(offsets))

    # 计划：从基线的相对偏移 0 出发，相邻目标差若 >24°，先到中间整度点（不算测量点）。
    def build_plan(offs, cycles):
        out = []
        current = 0
        for cycle in range(1, cycles + 1):
            for seq in (asc, desc):
                for target in seq:
                    if target == current:
                        continue
                    d = target - current
                    while abs(d) > 24:
                        current += 24 if d > 0 else -24
                        out.append({"offset": current, "kind": "bridge", "cycle": cycle})
                        d = target - current
                    out.append({"offset": target, "kind": "measure", "cycle": cycle,
                                "approach": "ascending" if target > current else "descending"})
                    current = target
        return out

    plan = build_plan(offsets, args.cycles)
    print(f"plan moves={len(plan)} measure={sum(1 for x in plan if x['kind'] == 'measure')} "
          f"offsets={offsets} cycles={args.cycles} dwell={args.dwell_s}s "
          f"bridge_dwell={args.bridge_dwell_s}s")
    print("sequence:", " ".join(f"{x['offset']:+d}" + ("*" if x["kind"] == "measure" else "") for x in plan))
    if not args.execute:
        print("DRY-RUN：未连接设备、未发命令。加 --execute 才会执行。")
        return 0

    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
    outdir = Path(args.out) if args.out else Path(__file__).resolve().parent / "state" / "m0-static-error" / stamp
    outdir.mkdir(parents=True, exist_ok=True)
    frames_path = outdir / "frames.jsonl"
    events_path = outdir / "events.jsonl"
    meta = {"schema": META_SCHEMA, "started_at": now_iso(), "args": vars(args),
            "plan": plan, "status": "starting",
            "note": "真实测量；FK 为固件模型估计，不冒充实测外部真值"}
    write_json(outdir / "meta.json", meta)
    logf = open(outdir / "calibration.log", "a", encoding="utf-8")

    def say(msg):
        line = f"[{dt.datetime.now().strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        logf.write(line + "\n")
        logf.flush()

    def ev(kind, **kw):
        append_jsonl(events_path, {"ts": now_iso(), "kind": kind, **kw})

    c = RigArmClient(timeout=args.timeout)
    hold_on = False
    moved = False
    success = False
    baseline_mode = None
    base_yaw = None
    next_renew = 0.0
    try:
        tools = [t.get("name") for t in c.list_tools()]
        for need in ("self.arm.get_pose", "self.arm.solve", "self.arm.move_to", "self.arm.motion_hold"):
            if need not in tools:
                raise RuntimeError("固件缺工具 " + need)
        if not args.skip_coo_idle_check:
            idle, st = coo_is_idle()
            if not idle:
                raise RuntimeError("Coo 非空闲或状态不可读，拒绝开始: " + str(st))
        p0 = c.get_pose()
        if not pose_ok(p0):
            raise RuntimeError("前置失败：无新鲜 feedback / 标定中 / 反馈无效")
        if p0.get("calibrate_mode") != 0 or p0.get("idle_motion") is None:
            raise RuntimeError("前置失败：标定模式或 idle_motion 状态异常")
        teach = c.call_tool("self.arm.teach_status")
        if not (isinstance(teach, str) and teach.startswith("示教空闲")):
            raise RuntimeError("前置失败：示教非空闲 " + str(teach)[:80])
        ds = c.device_status()
        battery = ((ds or {}).get("battery") or {}).get("level") if isinstance(ds, dict) else None
        if isinstance(battery, (int, float)) and battery < 30:
            raise RuntimeError(f"电量 {battery}% < 30%，不启动物理标定")
        baseline = dict(p0["targets"])
        baseline_mode = p0.get("mode")
        baseline["mode"] = baseline_mode
        by = float(baseline["yaw"])
        if abs(by - round(by)) > 0.05:
            raise RuntimeError(f"起始 yaw={by} 非整数；请先把基线目标设成整数 yaw 后再来")
        base_yaw = int(round(by))
        if abs(base_yaw) + max(abs(x) for x in offsets) > 150:
            raise RuntimeError("计划 yaw 超出 ±150")
        for v in offsets:
            y = base_yaw + v
            sr = c.call_tool("self.arm.solve", {"yaw": y})
            if not isinstance(sr, dict) or sr.get("ok") is not True or sr.get("saturated_mask") != 0:
                raise RuntimeError(f"起始试算偏移 {v:+d} 不可达/饱和")
            if p0.get("mode") != sr.get("mode"):
                raise RuntimeError("solve 模式与当前模式不一致")
        meta.update({"baseline_targets": {k: baseline[k] for k in ("x", "y", "z", "roll", "pitch", "yaw")},
                     "baseline_mode": p0.get("mode"),
                     "baseline_idle_motion": p0.get("idle_motion"), "base_yaw": base_yaw,
                     "battery": battery, "tools": len(tools),
                     "firmware": (ds or {}).get("firmware_version") if isinstance(ds, dict) else None,
                     "baseline_feedback": p0.get("feedback")})
        write_json(outdir / "meta.json", meta)
        say(f"baseline={compact(baseline)} mode={p0.get('mode')} idle_motion={p0.get('idle_motion')} battery={battery}")

        def renew_hold(force=False):
            nonlocal hold_on, next_renew
            now = time.monotonic()
            if not hold_on or force or now >= next_renew:
                hr = c.call_tool("self.arm.motion_hold", {"active": 1, "ttl_ms": args.hold_ttl_ms})
                if not (isinstance(hr, dict) and hr.get("ok") is True and hr.get("held") is True):
                    raise RuntimeError("motion_hold 未生效: " + compact(hr))
                hold_on = True
                next_renew = now + max(0.5, args.hold_ttl_ms / 1000.0 - 1.2)

        def tail_summary(rows, expect_yaw, max_age):
            usable = [r for r in rows if r.get("all_age_ok") and r.get("yaw") is not None]
            tail_rows = [r for r in rows if r.get("tail")]
            ys = [r["yaw"] for r in rows if r.get("all_age_ok") and r.get("yaw") is not None]
            return {"expect_yaw": expect_yaw, "frames": len(rows), "all_age_ok": len(usable),
                    "min_rounds": max((r.get("rounds") or [0] * 5)[i] for r in rows for i in [0]) if rows else 0,
                    "yaw_last": (usable[-1]["yaw"] if usable else None),
                    "yaw_tail": ys[-5:] if ys else []}

        def sample(target, dwell, kind, cycle, approach):
            nonlocal moved
            t_cmd = time.monotonic()
            rows = []
            while time.monotonic() - t_cmd < dwell:
                renew_hold()
                p = c.get_pose()
                if not pose_ok(p):
                    raise RuntimeError("采集期间失去有效反馈/进入标定")
                if p.get("ik_ok") is not True:
                    raise RuntimeError("采集期间 ik_ok 不是 true")
                if p.get("mode") != baseline_mode:
                    raise RuntimeError("采集期间 mode 被改")
                check_targets(p, baseline, target)
                fb = p["feedback"]
                ages = fb.get("age_ms") or []
                all_age_ok = all(isinstance(a, (int, float)) and a <= args.max_age_ms for a in ages)
                seq = fb.get("seq") or []
                rounds = [seq[i] - pre_seq[i] for i in range(5)]
                row = {"schema": RECORD_SCHEMA, "ts": now_iso(), "t_ms": round((time.monotonic() - t_cmd) * 1000, 1),
                       "kind": kind, "cycle": cycle, "approach": approach, "target_yaw": target,
                       "target_offset": target - base_yaw, "seq": seq, "age_ms": ages, "pos": fb.get("pos"),
                       "angles_rad": p.get("angles"), "achieved": fb.get("achieved"),
                       "yaw": yaw_of(fb), "all_age_ok": all_age_ok, "rounds": rounds,
                       "ik_ok": p.get("ik_ok"), "idle_motion": p.get("idle_motion")}
                rows.append(row)
                append_jsonl(frames_path, row)
                time.sleep(0.12)
            # 尾部（末 dwell 采样）另落盘为汇总用
            return rows

        def move_to_yaw(target, pre):
            nonlocal moved
            # exact current other targets：只传 yaw，其它保持目标小数值
            me = c.get_pose()
            check_safety(me, baseline, pre)
            renew_hold(force=True)
            sr = c.call_tool("self.arm.solve", {"yaw": target})
            if not isinstance(sr, dict) or sr.get("ok") is not True or sr.get("saturated_mask") != 0:
                raise RuntimeError(f"solve 偏移 {target} 不可达/饱和")
            if sr.get("mode") != baseline_mode:
                raise RuntimeError("solve 模式不符")
            angles = sr.get("angles")
            if not (isinstance(angles, list) and len(angles) == 5 and all(isinstance(v, (int, float)) for v in angles)):
                raise RuntimeError("solve 无有效 angles")
            ev("solve", target_yaw=target, ok=sr.get("ok"), mode=sr.get("mode"),
               saturated_mask=sr.get("saturated_mask"), angles_rad=angles)
            moved = True
            r = c.call_tool("self.arm.move_to", {"yaw": target, "strict": True})
            if r is not True:
                raise RuntimeError(f"move_to yaw={target} 未返回 true: {compact(r)[:200]}")
            ev("move_to", target_yaw=target)
            return angles

        renew_hold(force=True)
        t_wait = time.monotonic()
        while time.monotonic() - t_wait < 1.8:   # 等 hold 淡出呼吸 + 反馈捕获
            renew_hold()
            time.sleep(0.12)
        p = c.get_pose()
        check_safety(p, baseline, base_yaw)
        say("hold active, baseline pre-read " + compact(p.get("feedback")))
        ev("hold_on", feedback=p.get("feedback"))

        # 初始 baseline 采样（目标 0、hold 生效、1.8s 稳定后；不移动）
        pre = c.get_pose(); pre_seq = list(pre["feedback"]["seq"])
        sample(base_yaw, 3.2, "baseline", 0, "hold")
        ev("baseline_done", target_yaw=base_yaw)

        current = base_yaw
        seq_idx = 0
        # compact plan with kinds
        measure_count = 0
        for step in plan:
            off, kind, cycle, approach = step["offset"], step["kind"], step["cycle"], step.get("approach")
            target = base_yaw + off
            if target == current:
                continue
            pre = c.get_pose()
            check_safety(pre, baseline, current)
            pre_seq = list(pre["feedback"]["seq"])
            move_to_yaw(target, current)
            if kind == "bridge":
                rows = sample(target, args.bridge_dwell_s, "bridge", cycle, approach)
                current = target
                continue
            measure_count += 1
            rows = sample(target, args.dwell_s, "measure", cycle, approach)
            # 标记 tail：仅报告用（原始帧已写）；最后约 1.5s 且 age_ok 的样本
            tail = [r for r in rows if r["all_age_ok"]][-5:]
            if tail:
                ev("trial_done", target_yaw=target, cycle=cycle, approach=approach,
                   yaw_median_tail=sorted(r["yaw"] for r in tail)[len(tail) // 2],
                   yaw_tail=[r["yaw"] for r in tail], tail_seq=[r["seq"] for r in tail])
                say(f"trial {measure_count} yaw {target:+d} ({approach}, c{cycle}) tail_yaw={[round(x,3) for x in [r['yaw'] for r in tail]]}")
            current = target

        # 正常完成：返回基线（只经已试算/已批准的 yaw 中间点；不跨 >24°）
        if current != base_yaw:
            renew_hold(force=True)
            d = base_yaw - current
            steps = []
            mid = current
            while abs(base_yaw - mid) > 24:
                mid = mid + (24 if d > 0 else -24)
                steps.append(mid)
            steps.append(base_yaw)
            for target in steps:
                pre = c.get_pose(); check_safety(pre, baseline, current)
                pre_seq = list(pre["feedback"]["seq"])
                move_to_yaw(target, current)
                sample(target, 3.4 if target == base_yaw else 2.6, "return" if target == base_yaw else "bridge", 0,
                       "ascending" if target > current else "descending")
                current = target
            ev("returned", target_yaw=base_yaw, feedback=c.get_pose().get("feedback"))
            say("returned to baseline yaw")
        success = True
    except Exception as e:  # noqa: BLE001
        import traceback
        say("ERROR: " + repr(e))
        tb = traceback.format_exc()
        logf.write(tb + "\n"); logf.flush()
        print(tb, file=sys.stderr)
    finally:
        try:
            if hold_on:
                hr = c.call_tool("self.arm.motion_hold", {"active": 0, "ttl_ms": args.hold_ttl_ms})
                say("hold release " + compact(hr))
        except Exception as e:  # noqa: BLE001
            say("hold release error (TTL will expire): " + repr(e))
        try:
            c.close()
        except Exception:
            pass
        meta["finished_at"] = now_iso()
        meta["status"] = "completed" if success else "aborted"
        write_json(outdir / "meta.json", meta)
        logf.close()
    print(f"OUTDIR={outdir}")
    print(f"STATUS={'completed' if success else 'aborted'}")
    return 0 if success else 2


if __name__ == "__main__":
    raise SystemExit(main())

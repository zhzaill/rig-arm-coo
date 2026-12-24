#!/usr/bin/env python3
"""离线分析 M0 静差谱（只读本地采集目录，不连设备）。"""
from __future__ import annotations

import argparse
import json
import math
import statistics
from collections import defaultdict
from pathlib import Path

KINDS = {"measure", "baseline", "bridge", "return"}


def pct(v, p):
    if not v:
        return None
    s = sorted(v)
    return s[int(round((len(s) - 1) * p))]


def median(v):
    v = [x for x in v if isinstance(x, (int, float))]
    return statistics.median(v) if v else None


def group_frames(rows):
    groups = []
    cur = []
    last = None
    for r in rows:
        key = (r.get("kind"), r.get("cycle"), r.get("approach"), r.get("target_yaw"))
        if key != last and cur:
            groups.append(cur)
            cur = []
        last = key
        cur.append(r)
    if cur:
        groups.append(cur)
    return groups


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-dir", required=True)
    ap.add_argument("--tail-floor-ms", type=float, default=4000.0)
    ap.add_argument("--tail-n", type=int, default=6)
    ap.add_argument("--min-rounds", type=int, default=2)
    ap.add_argument("--out-prefix", default="summary")
    args = ap.parse_args()
    d = Path(args.run_dir)
    frames = [json.loads(x) for x in (d / "frames.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
    events = [json.loads(x) for x in (d / "events.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    if meta.get("status") != "completed":
        print("WARN: meta.status =", meta.get("status"))

    predictions = {}
    for e in events:
        if e.get("kind") == "solve" and isinstance(e.get("angles_rad"), list):
            predictions[e.get("target_yaw")] = e["angles_rad"]

    groups = group_frames(frames)
    trials = []
    other = []
    rounds3_times = []
    intervals = [[] for _ in range(5)]
    for g in groups:
        r0 = g[0]
        if r0.get("kind") != "measure":
            other.append(g)
            continue
        # 同一轴 seq 前进之间的时间间隔（去掉跨命令段的第一个读数）
        lastseq = list(g[0]["seq"])
        lastt = [g[0]["t_ms"]] * 5
        for r in g[1:]:
            for i in range(5):
                if r["seq"][i] > lastseq[i]:
                    dt = r["t_ms"] - lastt[i]
                    if 0 < dt < 20000:
                        intervals[i].append(dt)
                    lastseq[i] = r["seq"][i]
                    lastt[i] = r["t_ms"]
        tail = [r for r in g if r["t_ms"] >= args.tail_floor_ms and min(r["rounds"]) >= args.min_rounds
                and r.get("yaw") is not None]
        tail = tail[-args.tail_n:]
        # 回退：至少要有新鲜 full-round 值；没有就用最后 3 个含 rounds>=1 的样本
        if not tail:
            tail = [r for r in g if min(r["rounds"]) >= 1 and r.get("yaw") is not None][-3:]
        if not tail:
            continue
        tgt = r0["target_yaw"]
        ys = [r["yaw"] for r in tail]
        y = statistics.median(ys)
        ang = []
        for i in range(5):
            vals = [r["angles_rad"][i] for r in tail if isinstance(r.get("angles_rad"), list) and len(r["angles_rad"]) == 5]
            ang.append(statistics.median(vals) * 180 / math.pi if vals else None)
        pred = predictions.get(tgt)
        preddeg = [x * 180 / math.pi for x in pred] if pred else None
        jerr = [ang[i] - preddeg[i] for i in range(5)] if preddeg and all(x is not None for x in ang) else None
        trials.append({
            "target_yaw": tgt, "offset": tgt - meta.get("base_yaw", 0),
            "cycle": r0.get("cycle"), "approach": r0.get("approach"),
            "yaw_deg": y, "error_deg": y - tgt,
            "tail_n": len(tail), "tail_spread_deg": max(ys) - min(ys),
            "tail_from_ms": tail[0]["t_ms"], "tail_to_ms": tail[-1]["t_ms"],
            "min_rounds": min(min(r["rounds"]) for r in tail),
            "max_age_ms_in_tail": max((max(a for a in r["age_ms"] if a is not None) for r in tail), default=None),
            "joints_deg": ang, "predicted_joints_deg": preddeg, "joint_error_deg": jerr,
            "frames": len(g),
        })
        rr = [r for r in g if min(r["rounds"]) >= 3]
        if rr:
            rounds3_times.append(rr[0]["t_ms"])

    errs = [t["error_deg"] for t in trials]
    if not errs:
        raise SystemExit("no measure trials found")
    mean_err = statistics.mean(errs)
    max_abs = max(abs(x) for x in errs)
    const_res = [x - mean_err for x in errs]
    # 按目标 / 方向统计
    by_target = {}
    for tgt in sorted(set(t["target_yaw"] for t in trials)):
        es = [t["error_deg"] for t in trials if t["target_yaw"] == tgt]
        asc = [t["error_deg"] for t in trials if t["target_yaw"] == tgt and t["approach"] == "ascending"]
        desc = [t["error_deg"] for t in trials if t["target_yaw"] == tgt and t["approach"] == "descending"]
        by_target[str(tgt)] = {
            "n": len(es), "mean_error_deg": statistics.mean(es), "min_error_deg": min(es),
            "max_error_deg": max(es), "ascending": asc, "descending": desc,
            "direction_diff_deg": (statistics.mean(asc) - statistics.mean(desc)) if asc and desc else None,
        }
    repeats = []
    for tgt in sorted(set(t["target_yaw"] for t in trials)):
        for ap in ("ascending", "descending"):
            v = [t["error_deg"] for t in trials if t["target_yaw"] == tgt and t["approach"] == ap]
            if len(v) > 1:
                repeats.append({"target_yaw": tgt, "approach": ap, "errors": v, "range_deg": max(v) - min(v)})
    all_int = [x for v in intervals for x in v]
    p95_int = pct(all_int, 0.95)
    p99_int = pct(all_int, 0.99)
    max_int = max(all_int) if all_int else None
    fb_max_age = 3500 if (max_int is not None and max_int <= 3200) else None
    step_deadline = 8000 if (rounds3_times and max(rounds3_times) <= 6000) else None
    suggested_tol = max(3.0, math.ceil((max_abs + 0.5) * 2) / 2)
    # 常数 trim 的收益
    const_rmse = math.sqrt(statistics.mean(x * x for x in const_res))
    raw_rmse = math.sqrt(statistics.mean(x * x for x in errs))
    constant_trim_worthwhile = (max(abs(x) for x in const_res) <= 0.8 * max_abs and
                                statistics.mean(abs(x) for x in const_res) <= 0.75 * statistics.mean(abs(x) for x in errs))
    summary = {
        "schema": "rig_arm_static_error_summary/v1",
        "source": str(d), "status": meta.get("status"),
        "completed": meta.get("status") == "completed",
        "baseline_targets": meta.get("baseline_targets"), "baseline_mode": meta.get("baseline_mode"),
        "idle_motion_setting": meta.get("baseline_idle_motion"),
        "n_trials": len(trials), "n_frames": len(frames),
        "error_deg": {"mean": mean_err, "stdev": statistics.stdev(errs), "min": min(errs), "max": max(errs),
                      "max_abs": max_abs, "rmse": raw_rmse, "mae": statistics.mean(abs(x) for x in errs)},
        "within_trial_tail_spread_deg": {"max": max(t["tail_spread_deg"] for t in trials),
                                         "median": statistics.median(t["tail_spread_deg"] for t in trials)},
        "repeatability_range_deg": {"max": max(r["range_deg"] for r in repeats), "median": statistics.median(r["range_deg"] for r in repeats),
                                    "by_target_approach": repeats},
        "by_target": by_target,
        "per_joint_error_deg": {
            "mean": [statistics.mean(e[i] for e in [t["joint_error_deg"] for t in trials if t["joint_error_deg"]]) for i in range(5)],
            "min": [min(t["joint_error_deg"][i] for t in trials if t["joint_error_deg"]) for i in range(5)],
            "max": [max(t["joint_error_deg"][i] for t in trials if t["joint_error_deg"]) for i in range(5)],
        },
        "feedback_timing_ms": {"interval_median": median(all_int), "interval_p95": p95_int, "interval_p99": p99_int,
                                "interval_max": max_int, "time_to_3_full_rounds_p95": pct(rounds3_times, 0.95),
                                "time_to_3_full_rounds_max": max(rounds3_times) if rounds3_times else None},
        "constant_bias_trim": {"bias_deg": mean_err, "residual_rmse_deg": const_rmse,
                               "residual_max_abs_deg": max(abs(x) for x in const_res),
                               "worthwhile_for_m0": constant_trim_worthwhile},
        "recommended": {"compensate": False if not constant_trim_worthwhile else "constant_trim_candidate",
                         "yaw_reach_tol_deg_candidate": suggested_tol,
                         "feedback_max_age_ms_candidate": fb_max_age,
                         "step_deadline_ms_candidate": step_deadline,
                         "note": "candidate 由本次安全起始位姿/范围实测最大误差与刷新间隔得出，需结合体感/复测再固化；不是安全限位"},
        "conclusion": ("不采用常数静差补偿：误差随目标/方向/历史变化，重复同方向跨循环最大差约 %.2f°；保留实测容差带并如实报告实际 yaw。"
                       % max(r["range_deg"] for r in repeats)),
        "trials": trials,
    }
    outj = d / (args.out_prefix + ".json")
    outj.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")

    lines = []
    lines.append("# M0 静差谱分析报告\n")
    lines.append(f"- 数据目录：`{d}`；状态：{meta.get('status')}；帧 {len(frames)}；测量点 {len(trials)}。")
    lines.append(f"- 起始目标：`{json.dumps(meta.get('baseline_targets'), ensure_ascii=False)}`；mode={meta.get('baseline_mode')}；采样期间 overlay hold 生效，idle_motion 原设置 {meta.get('baseline_idle_motion')} 未被修改。")
    lines.append(f"- 口径：`actual yaw` 来自新鲜反馈经固件 FK 的估计；`error = actual yaw − target yaw`，单位度。\n")
    lines.append("## 汇总结论\n")
    lines.append(f"- 有效测量点 {len(trials)} 个：误差均值 {mean_err:+.3f}°，标准差 {statistics.stdev(errs):.3f}°，范围 [{min(errs):+.3f}°, {max(errs):+.3f}°]，最大绝对 {max_abs:.3f}°，RMSE {raw_rmse:.3f}°。")
    lines.append(f"- 同点试内尾窗峰峰：最大 {max(t['tail_spread_deg'] for t in trials):.3f}°，中位 {statistics.median(t['tail_spread_deg'] for t in trials):.3f}°。")
    lines.append(f"- 同一目标/方向的跨循环重复差：最大 {max(r['range_deg'] for r in repeats):.3f}°，中位 {statistics.median(r['range_deg'] for r in repeats):.3f}°。")
    lines.append(f"- 常数 trim（均值 {mean_err:+.3f}°）残差 RMSE {const_rmse:.3f}°、最大绝对 {max(abs(x) for x in const_res):.3f}°；是否值得：**{constant_trim_worthwhile}**。")
    lines.append(f"- 建议（候选，非安全限位）：不写静差补偿；`YAW_REACH_TOL ≈ {suggested_tol:.1f}°`；反馈 `max-age ≈ {fb_max_age}` ms；单步稳定等待上限候选 ≈ {step_deadline} ms。")
    lines.append(f"- 反馈刷新间隔：中位 {median(all_int):.1f} ms，P95 {p95_int:.1f} ms，P99 {p99_int:.1f} ms，max {max_int:.1f} ms；看到每轴第 3 个新样本（min rounds≥3）的时刻 P95 {pct(rounds3_times, .95):.0f} ms、max {max(rounds3_times):.0f} ms。\n")
    lines.append("## 逐点结果\n")
    lines.append("| 目标 yaw | 循环 | 接近方向 | 稳态 actual yaw | 误差 | 尾窗峰峰 | 尾窗 n | 最小新轮数 |")
    lines.append("|---:|---:|---|---:|---:|---:|---:|---:|")
    for t in trials:
        lines.append(f"| {t['target_yaw']:+d} | {t['cycle']} | {t['approach']} | {t['yaw_deg']:.3f} | {t['error_deg']:+.3f} | {t['tail_spread_deg']:.3f} | {t['tail_n']} | {t['min_rounds']} |")
    lines.append("\n## 按目标/方向\n")
    lines.append("| 目标 | n | 均值误差 | min | max | 升序(各循环) | 降序(各循环) | 升-降 |")
    lines.append("|---:|---:|---:|---:|---:|---|---|---:|")
    for k, v in by_target.items():
        dd = "—" if v["direction_diff_deg"] is None else f"{v['direction_diff_deg']:+.3f}°"
        lines.append(f"| {int(k):+d} | {v['n']} | {v['mean_error_deg']:+.3f}° | {v['min_error_deg']:+.3f}° | {v['max_error_deg']:+.3f}° | {[round(x,3) for x in v['ascending']]} | {[round(x,3) for x in v['descending']]} | {dd} |")
    lines.append("\n## 逐关节误差（实际反馈 − IK 预测，度；负号与设备角度约定一致）\n")
    lines.append("| 关节 | 均值 | min | max |")
    lines.append("|---|---:|---:|---:|")
    for i in range(5):
        lines.append(f"| q{i} | {summary['per_joint_error_deg']['mean'][i]:+.3f} | {summary['per_joint_error_deg']['min'][i]:+.3f} | {summary['per_joint_error_deg']['max'][i]:+.3f} |")
    lines.append("\n## 结论与边界\n")
    lines.append("- 静差并非单一常数：误差随目标、接近方向、跨循环历史变化；q0 静差范围约 −2.0°…+1.15°，还有 q1/q2 的静态跟随差，末端 yaw 是综合结果。做常数偏置补偿收益小且会把误差推到另一侧；建议 M0 不写补偿。")
    lines.append("- 本次数据在 overlay hold + idle_motion 原设置（开着）下采集；hold 有效时呼吸/互动偏置淡出。不能把未 hold 的呼吸幅值当作静差。")
    lines.append("- 仅覆盖本起始位姿（x=3.5,y=-1,z=20,pitch=−17.1887,yaw=0）、yaw 相对 −48…+48、空载/环境不明、单次两循环；不外推到载荷/其它姿态/全部 ±150°。`actual yaw` 是固件 FK 模型估计，不是外部光学真值。")
    lines.append("- 推荐数值为本次实测后的候选，待 World 新判定/真机验收再固化；不是安全限位或补偿参数。")
    outm = d / (args.out_prefix + ".md")
    outm.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"summary={outj}")
    print(f"report={outm}")
    print(f"overall mean={mean_err:+.3f} sd={statistics.stdev(errs):.3f} maxabs={max_abs:.3f} repeat_max={max(r['range_deg'] for r in repeats):.3f}")
    print(f"tol_candidate={suggested_tol} fb_max_age_candidate={fb_max_age} step_deadline_candidate={step_deadline}")


if __name__ == "__main__":
    main()

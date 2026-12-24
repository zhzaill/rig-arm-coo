"""RIG-Arm 小型控制窗（Tkinter，置顶）——只做目标输入/预览/下发，不显示 3D 与图表。

与 viewer.py 分进程：控制窗写 preview.json（预览目标），viewer.py 读取后画橙色虚影；
下发 move_to 后删除 preview.json，虚影回到设备 get_pose.targets（蓝色）。

单位与设备一致：x,y,z = cm（绝对值），yaw,pitch,roll = 度。固件只接受整数。
2026-12-21：支持 IK 模式（默认 position_first）、strict 下发、get_pose.ik 诊断显示；
            solve/move_to 的参数与返回见 device/coo_firmware/PORT-NOTES.md §8.10。
"""

from __future__ import annotations

import json
import math
import os
import sys
import threading
import time
import tkinter as tk
from tkinter import messagebox

from mcp_client import DEFAULT_URL, McpError, RigArmClient
from rig_arm_ik import RigArmIK, fk_chain

HERE = os.path.dirname(os.path.abspath(__file__))
PREVIEW_JSON = os.path.join(HERE, "preview.json")
AXES = ("x", "y", "z", "yaw", "pitch", "roll")
MODES = ("position_first", "orientation_first", "balanced", "legacy")
DEFAULT_MODE = "position_first"
# 固件 tools/list 的 inputSchema 未给 min/max 时的回退（与固件 ValidateArmInputs 一致）
DEFAULT_LIMITS = {
    "x": (-8, 8), "y": (-5, 5), "z": (15, 23),
    "yaw": (-150, 150), "pitch": (-60, 60), "roll": (-60, 60),
}
# move_to 写入内部目标后的限幅（arm_board.cc kArmAxes 的 lo/hi，单位 cm/度）
EFFECTIVE_LIMITS = {
    "x": (-8, 8), "y": (-5, 5), "z": (15, 23),
    "yaw": (-150, 150), "pitch": (-60, 60), "roll": (-60, 60),
}
DEFAULT_TARGET = {"x": 0, "y": 0, "z": 20, "yaw": 0, "pitch": 0, "roll": 0}


class Panel:
    def __init__(self, root: tk.Tk, url: str, timeout: float):
        self.root = root
        self.url = url
        self.timeout = timeout
        self.client = RigArmClient(url, timeout=timeout)
        self.poller = RigArmClient(url, timeout=timeout)
        self.limits = dict(DEFAULT_LIMITS)
        self.pose = None
        self.online = False
        self.pose_err = ""
        self.schema_note = ""
        self._stop = False

        root.title("RIG-Arm 控制 · rig_arm_3d")
        root.attributes("-topmost", True)
        root.resizable(False, False)

        frm = tk.Frame(root, padx=8, pady=6)
        frm.pack(fill="both", expand=True)

        self.vars = {}
        for i, axis in enumerate(AXES):
            tk.Label(frm, text=axis, width=6, anchor="e").grid(row=i, column=0, padx=(0, 4), pady=1)
            var = tk.StringVar(value=str(DEFAULT_TARGET[axis]))
            ent = tk.Entry(frm, textvariable=var, width=8, justify="right")
            ent.grid(row=i, column=1, pady=1, sticky="w")
            self.vars[axis] = var

        # IK 模式 + strict
        opt = tk.Frame(frm)
        opt.grid(row=6, column=0, columnspan=4, pady=(4, 2), sticky="we")
        tk.Label(opt, text="IK 模式", width=7, anchor="e").pack(side="left")
        self.mode_var = tk.StringVar(value=DEFAULT_MODE)
        self.mode_menu = tk.OptionMenu(opt, self.mode_var, *MODES)
        self.mode_menu.config(width=15)
        self.mode_menu.pack(side="left", padx=(0, 6))
        self.strict_var = tk.BooleanVar(value=False)
        tk.Checkbutton(opt, text="strict 拒绝不可达/顶限位", variable=self.strict_var).pack(side="left")

        btns = tk.Frame(frm)
        btns.grid(row=7, column=0, columnspan=4, pady=(4, 2), sticky="we")
        tk.Button(btns, text="归位 0", width=7, command=self.on_home).pack(side="left", padx=1)
        tk.Button(btns, text="预览(本地IK)", width=12, command=self.on_preview).pack(side="left", padx=1)
        tk.Button(btns, text="下发 move_to", width=11, command=self.on_move).pack(side="left", padx=1)
        tk.Button(btns, text="清除预览", width=8, command=self.on_clear_preview).pack(side="left", padx=1)

        btns2 = tk.Frame(frm)
        btns2.grid(row=8, column=0, columnspan=4, pady=(0, 2), sticky="we")
        tk.Button(btns2, text="设备 solve", width=9, command=self.on_device_solve).pack(side="left", padx=1)
        tk.Button(btns2, text="读位姿", width=7, command=self.on_read_pose).pack(side="left", padx=1)
        tk.Button(btns2, text="idle 开", width=7, command=lambda: self.on_idle(1)).pack(side="left", padx=1)
        tk.Button(btns2, text="idle 关", width=7, command=lambda: self.on_idle(0)).pack(side="left", padx=1)
        tk.Button(btns2, text="设备状态", width=8, command=self.on_device_status).pack(side="left", padx=1)

        tk.Label(
            frm, text="输入 cm/度（整数）；范围 x±8 y±5 z15–23 yaw±150 pitch/roll±60", anchor="w",
            justify="left", font=("Consolas", 8), fg="#666",
        ).grid(row=9, column=0, columnspan=4, sticky="w", pady=(2, 0))
        self.lamp = tk.Label(frm, text="○ 连接中…", anchor="w", font=("Consolas", 10, "bold"))
        self.lamp.grid(row=10, column=0, columnspan=4, sticky="w", pady=(4, 0))
        self.info = tk.Label(frm, text="", anchor="w", justify="left", font=("Consolas", 9))
        self.info.grid(row=11, column=0, columnspan=4, sticky="w")
        self.info2 = tk.Label(frm, text="", anchor="w", justify="left", font=("Consolas", 9))
        self.info2.grid(row=12, column=0, columnspan=4, sticky="w")
        self.msg = tk.Label(frm, text="就绪", anchor="w", justify="left", font=("Consolas", 9), fg="#555", wraplength=380)
        self.msg.grid(row=13, column=0, columnspan=4, sticky="w", pady=(2, 0))

        self._load_schema()
        root.protocol("WM_DELETE_WINDOW", self.on_close)
        threading.Thread(target=self._poll_loop, daemon=True).start()
        self.root.after(200, self._refresh)

    # ------------------------------------------------------------ 工具表
    def _load_schema(self):
        try:
            tools = self.client.list_tools()
            names = [t["name"] for t in tools]
            for t in tools:
                if t["name"] in ("self.arm.move_to", "self.arm.solve"):
                    props = (t.get("inputSchema") or {}).get("properties", {})
                    for axis in AXES:
                        p = props.get(axis)
                        if p and "minimum" in p and "maximum" in p:
                            self.limits[axis] = (int(p["minimum"]), int(p["maximum"]))
            missing = [n for n in ("self.arm.get_pose", "self.arm.solve", "self.arm.move_to") if n not in names]
            if missing:
                self.schema_note = "缺少工具: " + ", ".join(missing)
                print("[panel] 设备工具表缺少：%s（可能尚未刷机）" % ", ".join(missing))
            else:
                print("[panel] 工具就绪（%d 个）；输入范围 %s" % (len(names), self.limits))
        except Exception as exc:  # noqa: BLE001
            self.schema_note = "tools/list 失败: %s" % str(exc)[:80]
            print("[panel] tools/list 失败：%s" % exc)
        self._update_msg(self.schema_note or "工具就绪")

    # ------------------------------------------------------------ 轮询
    def _poll_loop(self):
        while not self._stop:
            try:
                pose = self.poller.get_pose()
                self.pose = pose if isinstance(pose, dict) else None
                self.online = True
                self.pose_err = ""
            except Exception as exc:  # noqa: BLE001
                self.online = False
                self.pose_err = str(exc)[:120]
            time.sleep(1.0)

    def _refresh(self):
        if self._stop:
            return
        if self.online and self.pose:
            self.lamp.config(text="● 在线", fg="#0a8a2a")
            t = self.pose.get("targets") or {}
            angles = self.pose.get("angles")
            if angles:
                deg = [math.degrees(a) for a in angles]
                q = [deg[0], deg[1], -deg[2], deg[3], -deg[4]]
                q = [math.radians(v) for v in q]
                _o, _a, p, _R = fk_chain(q)
                fb_txt = "fb=[%s]°\nEE(反馈)=%.1f,%.1f,%.1fcm" % (
                    " ".join("%6.1f" % v for v in deg), p[0] * 100, p[1] * 100, p[2] * 100)
            else:
                fb_txt = "fb=(无效/标定中)"
            ik = self.pose.get("ik") or {}
            mode_txt = self.pose.get("mode") or ik.get("mode") or "-"
            if ik:
                ik_txt = "\nik[%s] ok=%s pe=%.1fmm oe=%.2f° sat=%s %s" % (
                    mode_txt, self.pose.get("ik_ok"),
                    float(ik.get("pos_err_m", 0)) * 1000, math.degrees(float(ik.get("ori_err_rad", 0))),
                    ik.get("saturated") or [], ik.get("reachable") or "-")
            else:
                ik_txt = "\nik=(旧固件无 ik 字段) mode=%s" % mode_txt
            self.info.config(
                text="目标=(%.0f,%.0f,%.0f)cm yaw=%.0f pitch=%.0f roll=%.0f°\nik_ok=%s  calib=%s  idle=%s  fb_valid=%s"
                % (t.get("x", 0), t.get("y", 0), t.get("z", 0), t.get("yaw", 0), t.get("pitch", 0), t.get("roll", 0),
                   self.pose.get("ik_ok"), self.pose.get("calibrate_mode"), self.pose.get("idle_motion"), self.pose.get("fb_valid"))
                + ik_txt
            )
            self.info2.config(text=fb_txt)
        else:
            self.lamp.config(text="○ 离线", fg="#b00020")
            self.info.config(text="get_pose 不可用")
            self.info2.config(text=self.pose_err)
        self.root.after(250, self._refresh)

    # ------------------------------------------------------------ 输入
    def _read_inputs(self):
        vals = {}
        for axis in AXES:
            raw = self.vars[axis].get().strip()
            try:
                v = int(raw)
            except ValueError:
                raise ValueError("%s 必须是整数（固件只接受整数）：%r" % (axis, raw))
            lo, hi = self.limits[axis]
            if v < lo or v > hi:
                raise ValueError("%s=%d 超出固件允许范围 [%d, %d]" % (axis, v, lo, hi))
            vals[axis] = v
        return vals

    def _mode(self):
        m = self.mode_var.get().strip()
        return m if m in MODES else DEFAULT_MODE

    def _update_msg(self, text):
        self.msg.config(text=text)
        self.root.update_idletasks()

    def _log(self, text):
        print("[%s] %s" % (time.strftime("%H:%M:%S"), text), flush=True)
        self._update_msg(text[:180])

    # ------------------------------------------------------------ 动作
    def on_home(self):
        for axis in AXES:
            self.vars[axis].set(str(DEFAULT_TARGET[axis]))
        self._log("已填入 0 0 20 0 0 0（范围 x±8 y±5 z15–23 yaw±150 pitch/roll±60）")

    def on_preview(self):
        try:
            vals = self._read_inputs()
        except ValueError as exc:
            messagebox.showerror("输入错误", str(exc))
            return
        eff = self._effective(vals)
        mode = self._mode()
        # 本地 CLIK（rig_arm_ik.py，与固件 ik.cc 同算法、同模式）预览；viewer 读 preview.json 画橙色虚影
        solver = RigArmIK()
        res = solver.solve_ex(
            eff["x"] / 100.0, eff["y"] / 100.0, eff["z"] / 100.0,
            math.radians(eff["roll"]), math.radians(eff["pitch"]), math.radians(eff["yaw"]),
            mode=mode, cold=True,
        )
        res_json = {
            "ok": res["ok"], "mode": mode, "angles": [float(v) for v in res["angles_rad"]],
            "pos_err_m": res["pos_err_m"], "ori_err_rad": res["ori_err_rad"],
            "pos_err_xyz_m": [float(v) for v in res["pos_err_xyz_m"]],
            "achieved": res["achieved"], "saturated": res["saturated"],
            "reachable": res["reachable"], "reason": res["reason"],
        }
        self._write_preview(eff, res_json)
        self._log("本地IK[%s] 目标%s(生效%s) ok=%s pe=%.1fmm oe=%.2f° sat=%s %s" % (
            mode, vals, eff, res["ok"], res["pos_err_m"] * 1000, math.degrees(res["ori_err_rad"]),
            res["saturated"], res["reachable"]))

    def on_device_solve(self):
        """设备 self.arm.solve（只读）：传完整 6 轴 + 当前选择的 mode。"""
        try:
            vals = self._read_inputs()
        except ValueError as exc:
            messagebox.showerror("输入错误", str(exc))
            return
        mode = self._mode()
        args = dict(vals)
        args["mode"] = mode
        try:
            res = self.client.call_tool("self.arm.solve", args)
        except Exception as exc:  # noqa: BLE001
            self._log("设备 solve 失败：%s" % str(exc)[:140])
            return
        if isinstance(res, dict):
            ang = res.get("angles") or []
            deg = " ".join("%.1f" % math.degrees(a) for a in ang)
            self._log("设备solve[%s] ok=%s pe=%.1fmm oe=%.2f° sat=%s %s angles=[%s]°" % (
                res.get("mode", mode), res.get("ok"), 1000 * float(res.get("pos_err_m", 0)),
                math.degrees(float(res.get("ori_err_rad", 0))), res.get("saturated") or [],
                res.get("reachable", "-"), deg))
            if res.get("reason"):
                print("           reason=%s achieved=%s" % (res.get("reason"), res.get("achieved")))
        else:
            self._log("设备 solve 返回：%s" % str(res)[:140])

    def _effective(self, vals):
        return {k: max(EFFECTIVE_LIMITS[k][0], min(EFFECTIVE_LIMITS[k][1], vals[k])) for k in AXES}

    def on_move(self):
        try:
            vals = self._read_inputs()
        except ValueError as exc:
            messagebox.showerror("输入错误", str(exc))
            return
        eff = self._effective(vals)
        mode = self._mode()
        strict = bool(self.strict_var.get())
        # 下发前本地预测（与固件同算法/同模式；冷启动以消除历史依赖）
        solver = RigArmIK()
        pred = solver.solve_ex(
            eff["x"] / 100.0, eff["y"] / 100.0, eff["z"] / 100.0,
            math.radians(eff["roll"]), math.radians(eff["pitch"]), math.radians(eff["yaw"]),
            mode=mode, cold=True,
        )
        self._log("预测[%s] pe=%.1fmm oe=%.2f° sat=%s %s strict=%s" % (
            mode, pred["pos_err_m"] * 1000, math.degrees(pred["ori_err_rad"]),
            pred["saturated"], pred["reachable"], strict))
        if strict and (not pred["ok"] or pred["saturated"]):
            self._log("strict 拒绝下发（本地预测不达标/顶限位）：%s" % pred["reason"])
            return
        try:
            res = self.client.call_tool("self.arm.move_to", dict(vals, mode=mode, strict=strict))
        except Exception as exc:  # noqa: BLE001
            self._log("move_to 失败：%s" % str(exc)[:140])
            return
        self._clear_preview_file()
        self._log("move_to[%s] %s（生效目标 %s）→ %s" % (mode, vals, eff, res))

    def on_clear_preview(self):
        self._clear_preview_file()
        self._log("已清除预览（虚影回到设备目标）")

    def on_read_pose(self):
        try:
            pose = self.client.get_pose()
            self._log("get_pose: %s" % json.dumps(pose, ensure_ascii=False)[:300])
        except Exception as exc:  # noqa: BLE001
            self._log("get_pose 失败：%s" % str(exc)[:140])

    def on_idle(self, enable: int):
        try:
            res = self.client.call_tool("self.arm.idle_motion", {"enable": int(enable)})
            self._log("idle_motion(%d) → %s" % (enable, res))
        except Exception as exc:  # noqa: BLE001
            self._log("idle_motion 失败：%s" % str(exc)[:140])

    def on_device_status(self):
        try:
            st = self.client.device_status()
            txt = json.dumps(st, ensure_ascii=False)
            self._log("device_status: %s" % txt[:160])
        except Exception as exc:  # noqa: BLE001
            self._log("device_status 失败：%s" % str(exc)[:140])

    def _write_preview(self, vals, solve_res):
        obj = {"targets": vals, "mode": solve_res.get("mode"), "source": "control_panel",
               "solve": solve_res, "ts": time.time()}
        tmp = PREVIEW_JSON + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
        os.replace(tmp, PREVIEW_JSON)

    def _clear_preview_file(self):
        try:
            os.remove(PREVIEW_JSON)
        except FileNotFoundError:
            pass

    def on_close(self):
        self._stop = True
        self.client.close()
        self.poller.close()
        self.root.destroy()


def main(argv=None):
    url = DEFAULT_URL
    timeout = 3.0
    args = sys.argv[1:] if argv is None else argv
    if "--url" in args:
        url = args[args.index("--url") + 1]
    root = tk.Tk()
    Panel(root, url, timeout)
    root.mainloop()
    return 0


if __name__ == "__main__":
    sys.exit(main())

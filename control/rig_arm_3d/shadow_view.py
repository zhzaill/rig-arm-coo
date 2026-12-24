#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""shadow.py 的原生 3D 回放与离屏快照。

只负责把已经算好的 shadow 报告画出来：实体臂 = 该样本的反馈 angles（MJCF FK）；
青色轨迹 = screen_center 世界坐标历史；橙色箭头 = screen_center site +x 代理。
不读设备、不写目标、不下发任何控制。
"""
import bisect
import math
import os
import struct
import time
import zlib

import mujoco
import mujoco.viewer
import numpy as np

TRAIL_RGBA = np.array([0.10, 0.85, 1.00, 0.92], dtype=np.float32)
GAZE_RGBA = np.array([1.00, 0.55, 0.10, 0.95], dtype=np.float32)
TRAIL_RADIUS = 0.0009
MARKER_RADIUS = 0.0022
GAZE_LENGTH = 0.060
MAX_TRAIL = 300
PLAY_PERIOD = 1.0 / 60.0


def _unit_dir(yaw_deg, pitch_deg):
    yaw = math.radians(float(yaw_deg))
    pitch = math.radians(float(pitch_deg))
    cp = math.cos(pitch)
    return np.array([cp * math.cos(yaw), cp * math.sin(yaw), math.sin(pitch)], dtype=float)


def _basis_along(direction):
    z = np.asarray(direction, dtype=float)
    n = float(np.linalg.norm(z))
    if n < 1e-12:
        raise ValueError("zero direction")
    z = z / n
    ref = np.array([0.0, 0.0, 1.0]) if abs(z[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    x = ref - z * float(np.dot(ref, z))
    x = x / float(np.linalg.norm(x))
    y = np.cross(z, x)
    return np.column_stack([x, y, z])


def _sphere(scn, pos, radius, rgba):
    if scn.ngeom >= scn.maxgeom:
        return False
    g = scn.geoms[scn.ngeom]
    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_SPHERE, np.array([radius, 0.0, 0.0]), pos,
                        np.eye(3).flatten(), np.asarray(rgba, dtype=np.float32))
    scn.ngeom += 1
    return True


def _capsule(scn, p0, p1, radius, rgba):
    p0 = np.asarray(p0, dtype=float)
    p1 = np.asarray(p1, dtype=float)
    v = p1 - p0
    length = float(np.linalg.norm(v))
    if length < 1e-9 or scn.ngeom >= scn.maxgeom:
        return False
    g = scn.geoms[scn.ngeom]
    mat = _basis_along(v).flatten()
    mujoco.mjv_initGeom(g, mujoco.mjtGeom.mjGEOM_CAPSULE, np.array([radius, length * 0.5, 0.0]),
                        (p0 + p1) * 0.5, mat, np.asarray(rgba, dtype=np.float32))
    scn.ngeom += 1
    return True


def _arrowhead(scn, tip, direction, length, radius, rgba):
    """两条向后斜的短线组成箭头（MuJoCo 没有 mjGEOM_CONE）。"""
    z = np.asarray(direction, dtype=float)
    z = z / float(np.linalg.norm(z))
    basis = _basis_along(z)
    for side in (1.0, -1.0):
        back = -z * math.cos(math.radians(28.0)) + basis[:, 0] * side * math.sin(math.radians(28.0))
        if not _capsule(scn, tip, tip + back * length, radius, rgba):
            break


def draw_shadow(scn, rows, upto, max_trail=MAX_TRAIL, reset=True):
    """在 MjvScene 里画：青色屏幕中心轨迹 + 当前点 + 橙色视线代理箭头。

    reset=True 用于 viewer.user_scn（每帧清空自己的叠加层）；
    reset=False 用于离屏 Renderer.scene（保留 update_scene 已画好的实体臂）。
    """
    if reset:
        scn.ngeom = 0
    if not rows:
        return
    upto = max(0, min(int(upto), len(rows) - 1))
    start = max(0, upto - int(max_trail))
    for i in range(start + 1, upto + 1):
        a = np.asarray(rows[i - 1]["face_mm"], dtype=float) / 1000.0
        b = np.asarray(rows[i]["face_mm"], dtype=float) / 1000.0
        if not _capsule(scn, a, b, TRAIL_RADIUS, TRAIL_RGBA):
            break
    row = rows[upto]
    face = np.asarray(row["face_mm"], dtype=float) / 1000.0
    _sphere(scn, face, MARKER_RADIUS, TRAIL_RGBA)
    d = _unit_dir(row["dir_yaw_deg"], row["dir_pitch_deg"])
    tip = face + d * GAZE_LENGTH
    if _capsule(scn, face, tip, 0.0009, GAZE_RGBA):
        _arrowhead(scn, tip, d, 0.012, 0.0008, GAZE_RGBA)


def _source_label(source):
    return {
        "demo": "DEMO (simulated samples)",
        "replay": "REPLAY (file)",
        "live": "LIVE CAPTURE REPLAY (recorded, not real-time)",
    }.get(source, str(source))


def overlay_lines(rows, idx, source="demo", state="PLAY", speed=1.0):
    row = rows[idx]
    margins = " ".join("%s=%+.1f" % (name, float(v)) for name, v in zip(("J1", "J2", "J3", "J4", "J5"), row["margins_deg"]))
    lines = [
        "RIG-Arm MJCF shadow | %s | %s | frame %d/%d | %.2fx" % (
            _source_label(source), state, idx + 1, len(rows), speed),
        "t=%5.2fs | unchanged=%5.2fs (host-side approx; native per-axis feedback age unknown)" % (
            row["t"], row["age_s"]),
        "screen_center=(%7.2f, %7.2f, %7.2f) mm" % tuple(row["face_mm"]),
        "gaze proxy: yaw=%+6.2f deg  pitch=%+6.2f deg  (screen_center +x; not a calibrated optical axis)" % (
            row["dir_yaw_deg"], row["dir_pitch_deg"]),
        "min margin=%5.2f deg at %s | margins: %s" % (
            row["min_margin_deg"], row["min_margin_joint"], margins),
        "Read-only shadow; no commands are sent. Close this window to exit.",
    ]
    return lines


def _camera_from_rows(rows):
    pts = np.asarray([r["face_mm"] for r in rows], dtype=float) / 1000.0
    center = pts.mean(axis=0)
    center[2] = min(float(center[2]) - 0.035, 0.16)
    span = float(np.linalg.norm(pts.max(axis=0) - pts.min(axis=0)))
    distance = max(0.50, min(0.95, 0.50 + span * 1.2))
    return center, distance, 145.0, -18.0


def _apply_camera(cam, rows):
    center, distance, azimuth, elevation = _camera_from_rows(rows)
    cam.lookat[:] = center
    cam.distance = distance
    cam.azimuth = azimuth
    cam.elevation = elevation


def _brighten_headlight(model):
    """MJCF 没有显式灯光；提亮 MuJoCo 头灯，避免离屏/原生窗口里几乎全黑。"""
    model.vis.headlight.ambient[:] = [0.35, 0.35, 0.35]
    model.vis.headlight.diffuse[:] = [0.75, 0.75, 0.75]
    model.vis.headlight.specular[:] = [0.35, 0.35, 0.35]


def _set_overlay(viewer, rows, idx, source, state, speed):
    left = "\n".join(overlay_lines(rows, idx, source, state, speed))
    right = "cyan: screen_center trail\norange: face +x proxy"
    try:
        viewer.set_texts([
            (mujoco.mjtFontScale.mjFONTSCALE_100, mujoco.mjtGridPos.mjGRID_TOPLEFT, left, None),
            (mujoco.mjtFontScale.mjFONTSCALE_100, mujoco.mjtGridPos.mjGRID_TOPRIGHT, right, None),
        ])
    except Exception:
        pass


def play(model, data, samples, rows, source="demo", loop=False, speed=1.0):
    """打开 MuJoCo 原生窗口回放。samples 与 rows 一一对应（rows 为 shadow.run 的结果）。"""
    if not rows or len(rows) != len(samples):
        raise ValueError("rows and samples must be non-empty and have the same length")
    times = [float(r["t"]) for r in rows]
    last_t = times[-1]
    t_start = time.monotonic()
    idx = -1
    state = "PLAY"
    print("viewer: MuJoCo native window | %s | %d samples | %.2fx%s" % (
        _source_label(source), len(rows), speed, " | loop" if loop else ""))
    _brighten_headlight(model)
    with mujoco.viewer.launch_passive(model, data, show_left_ui=False, show_right_ui=False) as viewer:
        print("viewer opened: MuJoCo native window; close it to exit", flush=True)
        _apply_camera(viewer.cam, rows)
        while viewer.is_running():
            elapsed = (time.monotonic() - t_start) * speed
            if loop and last_t > 0.0:
                elapsed = elapsed % last_t
                state = "PLAY"
            elif elapsed >= last_t:
                elapsed = last_t
                state = "END"
            new_idx = max(0, bisect.bisect_right(times, elapsed + 1e-9) - 1)
            if new_idx != idx:
                idx = new_idx
                data.qpos[:5] = shadow_qpos_from_sample(samples[idx]["angles"])
                mujoco.mj_forward(model, data)
                draw_shadow(viewer.user_scn, rows, idx)
                _set_overlay(viewer, rows, idx, source, state, speed)
            viewer.sync()
            time.sleep(PLAY_PERIOD)
    print("viewer closed")


def shadow_qpos_from_sample(angles):
    # 延迟导入，避免 shadow_view 被单独 import 时形成循环。
    import shadow

    return shadow.qpos_from_d(angles)


def encode_png(rgb):
    """RGB8 → PNG bytes（标准库 zlib/struct，无第三方图像依赖）。"""
    rgb = np.asarray(rgb, dtype=np.uint8)
    if rgb.ndim != 3 or rgb.shape[2] not in (3, 4):
        raise ValueError("expected HxWx3/4 RGB image")
    if rgb.shape[2] == 4:
        rgb = rgb[:, :, :3]
    height, width, _ = rgb.shape
    raw = b"".join(b"\x00" + rgb[y].tobytes() for y in range(height))

    def chunk(tag, payload):
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)

    blob = (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))
    return blob


def _write_png(path, rgb):
    """最小标准库 PNG 写出（RGB8，无第三方图像依赖）。"""
    blob = encode_png(rgb)
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "wb") as f:
        f.write(blob)


class ShadowRenderer:
    """Persistent offscreen renderer for a report's frames (web workbench)."""

    def __init__(self, model, data, rows, width=960, height=600):
        if not rows:
            raise ValueError("rows must be non-empty")
        self.model = model
        self.data = data
        self.rows = rows
        self.width = int(width)
        self.height = int(height)
        self.model.vis.global_.offwidth = max(int(self.model.vis.global_.offwidth), self.width)
        self.model.vis.global_.offheight = max(int(self.model.vis.global_.offheight), self.height)
        _brighten_headlight(self.model)
        self.renderer = mujoco.Renderer(self.model, height=self.height, width=self.width, max_geom=10000)
        self.cam = mujoco.MjvCamera()
        _apply_camera(self.cam, rows)

    def frame(self, index):
        index = int(index)
        if index < 0 or index >= len(self.rows):
            raise IndexError("frame index out of range")
        row = self.rows[index]
        if "qpos_mj" in row:
            self.data.qpos[:5] = np.asarray(row["qpos_mj"], dtype=float)
        else:
            import shadow
            self.data.qpos[:5] = shadow.qpos_from_d(np.radians(row["d_deg"]))
        mujoco.mj_forward(self.model, self.data)
        self.renderer.update_scene(self.data, camera=self.cam)
        draw_shadow(self.renderer.scene, self.rows, index, reset=False)
        return self.renderer.render()

    def close(self):
        self.renderer.close()


def render_snapshot(model, data, samples, rows, path, source="demo", width=1280, height=800):
    """离屏渲染最后一帧（完整轨迹 + 当前姿态），不打开窗口。"""
    if not rows or len(rows) != len(samples):
        raise ValueError("rows and samples must be non-empty and have the same length")
    renderer = ShadowRenderer(model, data, rows, width=width, height=height)
    try:
        rgb = renderer.frame(len(rows) - 1)
        _write_png(path, rgb)
    finally:
        renderer.close()
    return path

"""RIG-Arm CLIK（Python 移植，与固件 main/boards/arm/ik.cc 同算法）

用途：
  - 离线 FK/IK 预览（不驱动设备），以及校验 MuJoCo 模型的关节映射。
  - 与固件同构：R+p 递推 FK、解析雅可比、6x6 Cholesky DLS、
    热启动 + 几何 seed 冷启动。

约定（与 ik.cc 一致）：
  - 内部 q（弧度）的 5 个关节轴依次为：+z, +y, +y, +z, -y。
  - 输入目标 x,y,z（米），roll,pitch,yaw（弧度），R = Rz(yaw) Ry(pitch) Rx(roll)。
  - 返回的 angles 是固件 arm_angle[] 约定（度）：
      [q0, q1, -q2, q3, -q4] * 180/pi
    与设备 self.arm.get_pose / self.arm.solve 返回的弧度同一约定（×pi/180）。

2026-12-21 IK 改进（与固件 ik.cc 同步；详见 device/coo_firmware/IK-IMPROVEMENT.md）：
  - 模式预设：legacy（旧加权 DLS，保持旧行为）、orientation_first（默认，姿态优先）、
    balanced（按特征长度 L=0.20 m 归一化的 65/35 平衡）、position_first（位置优先）。
    非 legacy 模式：wp = w/L、wo = 1-w；自适应 λ（0.05/0.02/0.01，按 max(wp*pe, wo*oe) 分档）；
    步长限幅 0.15 rad；热启动 60 次 / 冷启动 80 次；步长收敛判据 1e-4 rad；逐迭代 active-set 关节限位。
  - q_prev 总是更新为最新解（legacy 仍只在 ok 时更新）。
  - solve_ex() 返回完整诊断（残差向量、饱和关节、可达类、迭代数、achieved）；
    solve() 保持旧 5 元组返回（默认 legacy + 传入 w）。
"""

from __future__ import annotations

import math

import numpy as np

N = 5
H0 = 0.053
L1 = 0.090
L2 = 0.090
EE = np.array([0.035, -0.01, 0.025], dtype=float)

DEFAULT_LAM = 0.05
MAX_ITER_WARM = 60
MAX_ITER_COLD = 80
POS_TOL = 1e-4
ORI_TOL = 5e-3
OK_POS = 0.02

# 新模式（非 legacy）常量：与 ik.cc 同名常量一一对应
L_SCALE = 0.20
NEW_LAM = 0.02
MAX_STEP = 0.15
STEP_TOL = 1e-4
POS_TOL_OK = 0.005
ORI_TOL_OK = 0.05
BAL_POS_OK = 0.015
BAL_ORI_OK = 0.10
SAT_EPS = 1e-6
SAT_DQ_EPS = 1e-5
COLD_FALLBACK_POS = 0.035
COLD_FALLBACK_ORI = 0.05

MODE_NAMES = ("legacy", "orientation_first", "balanced", "position_first")
# 各模式的位置权重 w（legacy 用调用方传入的 w；其余为预设）
MODE_W = {
    "legacy": 0.65,
    "orientation_first": 0.05,
    "balanced": 0.65,
    "position_first": 0.98,
}

LIM = np.array(
    [
        [-2.62, 2.62],
        [-1.57, 1.57],
        [-0.50, 2.50],
        [-1.50, 1.50],
        [-1.20, 1.30],
    ],
    dtype=float,
)


def _rot_z(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]])


def _rot_y(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]])


def rpy_to_rot(roll: float, pitch: float, yaw: float) -> np.ndarray:
    """R = Rz(yaw) @ Ry(pitch) @ Rx(roll)，与 ik.cc rpyToRot 一致。"""
    cr, sr = math.cos(roll), math.sin(roll)
    cp, sp = math.cos(pitch), math.sin(pitch)
    cy, sy = math.cos(yaw), math.sin(yaw)
    rx = np.array([[1.0, 0.0, 0.0], [0.0, cr, -sr], [0.0, sr, cr]])
    ry = np.array([[cp, 0.0, sp], [0.0, 1.0, 0.0], [-sp, 0.0, cp]])
    rz = np.array([[cy, -sy, 0.0], [sy, cy, 0.0], [0.0, 0.0, 1.0]])
    return rz @ ry @ rx


def rot_to_rpy(R: np.ndarray) -> np.ndarray:
    """R = Rz(yaw) Ry(pitch) Rx(roll) → [roll, pitch, yaw]（与 ik.cc rotToRpy 一致）。"""
    pitch = math.asin(max(-1.0, min(1.0, -float(R[2, 0]))))
    if abs(math.cos(pitch)) > 1e-6:
        roll = math.atan2(float(R[2, 1]), float(R[2, 2]))
        yaw = math.atan2(float(R[1, 0]), float(R[0, 0]))
    else:
        roll = math.atan2(-float(R[1, 2]), float(R[1, 1]))
        yaw = 0.0
    return np.array([roll, pitch, yaw])


def clamp_q(q: np.ndarray) -> np.ndarray:
    return np.clip(q, LIM[:, 0], LIM[:, 1])


def fk_chain(q: np.ndarray):
    """单次遍历输出 origins[5], axes[5], p_ee, R_ee（与 ik.cc fkChain 一致）。"""
    q = np.asarray(q, dtype=float)
    origins = np.zeros((N, 3))
    axes = np.zeros((N, 3))
    R = np.eye(3)
    p = np.array([0.0, 0.0, H0])

    origins[0] = p
    axes[0] = R[:, 2]
    R = R @ _rot_z(q[0])

    origins[1] = p
    axes[1] = R[:, 1]
    R = R @ _rot_y(q[1])
    p = p + R[:, 2] * L1

    origins[2] = p
    axes[2] = R[:, 1]
    R = R @ _rot_y(q[2])
    p = p + R[:, 2] * L2

    origins[3] = p
    axes[3] = R[:, 2]
    R = R @ _rot_z(q[3])

    origins[4] = p
    axes[4] = -R[:, 1]
    R = R @ _rot_y(-q[4])
    p = p + R @ EE

    return origins, axes, p, R


def fk(q: np.ndarray):
    """返回 (p_ee[3], R_ee[3,3])。"""
    _, _, p, R = fk_chain(q)
    return p, R


def orientation_error(R_des: np.ndarray, R_cur: np.ndarray) -> np.ndarray:
    E = R_des @ R_cur.T
    return 0.5 * np.array([E[2, 1] - E[1, 2], E[0, 2] - E[2, 0], E[1, 0] - E[0, 1]])


def geodesic_error(R_des: np.ndarray, R_cur: np.ndarray):
    """返回 (测地角 θ[rad], 旋转向量 θ·axis[rad])；与 ik.cc geodesicError 一致。"""
    E = R_des @ R_cur.T
    c = max(-1.0, min(1.0, (float(np.trace(E)) - 1.0) * 0.5))
    th = math.acos(c)
    v = np.array([E[2, 1] - E[1, 2], E[0, 2] - E[2, 0], E[1, 0] - E[0, 1]])
    if th < 1e-6:
        return th, 0.5 * v
    s = math.sin(th)
    if abs(s) < 1e-9:
        return th, 0.5 * v
    return th, (th / (2.0 * s)) * v


def jacobian(origins: np.ndarray, axes: np.ndarray, p_ee: np.ndarray) -> np.ndarray:
    J = np.zeros((6, N))
    for i in range(N):
        r = p_ee - origins[i]
        J[:3, i] = np.cross(axes[i], r)
        J[3:, i] = axes[i]
    return J


def dls_step(J: np.ndarray, e: np.ndarray, w_pos: float, w_ori: float, lam: float) -> np.ndarray:
    """dq = J^T W (W J J^T W + lam^2 I)^-1 W e（旧版无冻结；与 ik.cc dlsStep 等价）。"""
    W = np.diag([w_pos] * 3 + [w_ori] * 3)
    Jw = W @ J
    ew = W @ e
    A = Jw @ Jw.T + (lam * lam) * np.eye(6)
    try:
        v = np.linalg.solve(A, ew)
    except np.linalg.LinAlgError:
        return np.zeros(N)
    return Jw.T @ v


def dls_step_masked(J: np.ndarray, e: np.ndarray, wp: float, wo: float, lam: float, frozen=None) -> np.ndarray:
    """与 ik.cc dlsStepMasked 一致：冻结关节的列置 0（dq 分量为 0），其余同加权 DLS。"""
    w = np.array([wp, wp, wp, wo, wo, wo])
    Jw = w[:, None] * J
    if frozen:
        Jw[:, list(frozen)] = 0.0
    ew = w * e
    A = Jw @ Jw.T + (lam * lam) * np.eye(6)
    try:
        v = np.linalg.solve(A, ew)
    except np.linalg.LinAlgError:
        return np.zeros(N)
    return Jw.T @ v


def geometric_seed(x: float, y: float, z: float, elbow: float) -> np.ndarray:
    q0 = math.atan2(y, x)
    rho = math.hypot(x, y)
    dz = z - H0 - EE[2]
    d2 = rho * rho + dz * dz
    d = math.sqrt(d2)
    r_max = L1 + L2
    r_min = abs(L1 - L2)
    if d > r_max:
        s = r_max / max(d, 1e-12)
        rho *= s
        dz *= s
        d2 = rho * rho + dz * dz
    elif d < r_min and d > 1e-9:
        s = r_min / d
        rho *= s
        dz *= s
        d2 = rho * rho + dz * dz
    cos2 = (d2 - L1 * L1 - L2 * L2) / (2.0 * L1 * L2)
    cos2 = max(-1.0, min(1.0, cos2))
    s2 = math.sqrt(max(0.0, 1.0 - cos2 * cos2)) * elbow
    q2 = math.atan2(s2, cos2)
    q1 = math.atan2(rho, dz + H0) - math.atan2(L2 * s2, L1 + L2 * cos2)
    q = np.array([q0, q1, q2, 0.0, 0.0])
    return clamp_q(q)


# ----------------------------------------------------------------------------
# 旧算法（legacy 模式，与 2026-12-21 之前固件 ik.cc 完全一致）
# ----------------------------------------------------------------------------
def _clik_iterate(q_init, p_des, R_des, max_iter, w_pos, w_ori, lam, pos_goal):
    q = clamp_q(np.asarray(q_init, dtype=float))
    pe = oe = 1e9
    for k in range(max_iter):
        origins, axes, p, R = fk_chain(q)
        e_pos = p_des - p
        e_rot = orientation_error(R_des, R)
        pe = float(np.linalg.norm(e_pos))
        oe = float(np.linalg.norm(e_rot))
        if k > 2 and pe < pos_goal and oe < ORI_TOL:
            break
        if pe < POS_TOL and oe < ORI_TOL:
            break
        J = jacobian(origins, axes, p)
        e = np.concatenate([e_pos, e_rot])
        q = clamp_q(q + dls_step(J, e, w_pos, w_ori, lam))
    return q, pe, oe


def _cold_start_legacy(q_prev, x, y, z, p_des, R_des, w_pos, w_ori, lam):
    seeds = []
    if q_prev is not None:
        seeds.append(q_prev)
    seeds.append(geometric_seed(x, y, z, 1.0))
    seeds.append(geometric_seed(x, y, z, -1.0))
    seeds.append(clamp_q(np.zeros(N)))
    best = None
    best_cost = 1e9
    for seed in seeds:
        qb, pe, oe = _clik_iterate(seed, p_des, R_des, MAX_ITER_COLD, w_pos, w_ori, lam, POS_TOL)
        cost = w_pos * pe + w_ori * oe
        if cost < best_cost:
            best_cost = cost
            best = (qb, pe, oe)
    return best


# ----------------------------------------------------------------------------
# 新算法（orientation_first / balanced / position_first；与 ik.cc iterateNew 一致）
# ----------------------------------------------------------------------------
def adaptive_lambda(wp: float, wo: float, pe: float, oe: float) -> float:
    """按加权误差自适应阻尼（与 ik.cc adaptiveLambda 一致）：大误差大阻尼、接近收敛小阻尼。"""
    r = max(wp * pe, wo * oe)
    if r > 0.03:
        return 0.05
    if r > 0.01:
        return 0.02
    return 0.01


def _iterate_new(q_init, p_des, R_des, wp, wo, max_iter):
    q = clamp_q(np.asarray(q_init, dtype=float)).copy()
    converged = False
    iters = 0
    for k in range(max_iter):
        iters = k + 1
        origins, axes, p, R = fk_chain(q)
        e_pos = p_des - p
        e_rot = orientation_error(R_des, R)
        pe = float(np.linalg.norm(e_pos))
        oe = float(np.linalg.norm(e_rot))
        if pe < POS_TOL and oe < ORI_TOL:
            converged = True
            break
        J = jacobian(origins, axes, p)
        e = np.concatenate([e_pos, e_rot])
        lam = adaptive_lambda(wp, wo, pe, oe)
        dq = dls_step_masked(J, e, wp, wo, lam)
        frozen = [
            i
            for i in range(N)
            if (q[i] <= LIM[i, 0] + SAT_EPS and dq[i] < 0.0)
            or (q[i] >= LIM[i, 1] - SAT_EPS and dq[i] > 0.0)
        ]
        if frozen:
            dq = dls_step_masked(J, e, wp, wo, lam, frozen)
        m = float(np.max(np.abs(dq)))
        if m > MAX_STEP:
            dq = dq * (MAX_STEP / m)
            m = MAX_STEP
        q = clamp_q(q + dq)
        if k > 2 and m < STEP_TOL:
            converged = True
            break
    return q, iters, converged


def _cold_new(x, y, z, p_des, R_des, wp, wo, cold_iters):
    seeds = [geometric_seed(x, y, z, 1.0), geometric_seed(x, y, z, -1.0), clamp_q(np.zeros(N))]
    best = None
    for seed in seeds:
        qb, itb, cb = _iterate_new(seed, p_des, R_des, wp, wo, cold_iters)
        _, _, pb, Rb = fk_chain(qb)
        peb = float(np.linalg.norm(p_des - pb))
        oeb = float(np.linalg.norm(orientation_error(R_des, Rb)))
        cost = (wp * peb) ** 2 + (wo * oeb) ** 2
        if best is None or cost < best[0]:
            best = (cost, qb, peb, oeb, itb, cb)
    return best


def _wrap_deg(a):
    a = (a + 180.0) % 360.0 - 180.0
    return a


def _finalize(q, p_des, R_des, wp, wo, lam_sat, mode):
    origins, axes, p, R = fk_chain(q)
    e_pos = p_des - p
    e_rot = orientation_error(R_des, R)
    pe = float(np.linalg.norm(e_pos))
    oe_geo, oe_axis = geodesic_error(R_des, R)
    rpy_ach = rot_to_rpy(R)
    rpy_des = rot_to_rpy(R_des)
    ori_rpy_deg = np.array([_wrap_deg(math.degrees(rpy_ach[i] - rpy_des[i])) for i in range(3)])
    J = jacobian(origins, axes, p)
    e = np.concatenate([e_pos, e_rot])
    dq_full = dls_step_masked(J, e, wp, wo, lam_sat)
    sat_mask = 0
    for i in range(N):
        if (q[i] <= LIM[i, 0] + SAT_EPS and dq_full[i] < -SAT_DQ_EPS) or (
            q[i] >= LIM[i, 1] - SAT_EPS and dq_full[i] > SAT_DQ_EPS
        ):
            sat_mask |= 1 << i
    return {
        "pe": pe,
        "oe_geo": oe_geo,
        "oe_axis": oe_axis,
        "e_pos": e_pos,
        "achieved_p": p,
        "achieved_R": R,
        "achieved_rpy": rpy_ach,
        "ori_err_rpy_deg": ori_rpy_deg,
        "saturated_mask": sat_mask,
    }


def _classify(mode, ok, converged, pe, oe_geo, sat_mask, e_pos, yaw, pitch, roll):
    if pe <= 0.002 and oe_geo <= 0.005:
        reach = "reachable_6d"
    elif sat_mask:
        reach = "joint_limit"
    elif pe <= 0.002:
        reach = "position_reachable"
    elif oe_geo <= 0.005:
        reach = "orientation_reachable"
    elif converged:
        reach = "approximate"
    else:
        reach = "unreachable"

    sat_names = ",".join("q%d" % i for i in range(N) if sat_mask & (1 << i))
    y_off = (
        abs(yaw) < 0.02
        and abs(pitch) < 0.02
        and abs(roll) < 0.02
        and abs(e_pos[1]) > 0.9 * max(float(np.linalg.norm(e_pos)), 1e-9)
        and float(np.linalg.norm(e_pos)) > 0.005
    )
    if reach == "reachable_6d":
        reason = "ok"
    elif reach == "joint_limit":
        reason = "joint_limit(%s)" % sat_names
    elif reach == "position_reachable":
        reason = "position_reachable: orientation relaxed"
    elif reach == "orientation_reachable":
        reason = "orientation_reachable: position residual"
    elif reach == "approximate":
        reason = "approximate: residual split by weights"
    else:
        reason = "not_converged: residual exceeds thresholds"
    if y_off and reach in ("position_reachable", "orientation_reachable"):
        reason += "; y_offset(EE_Y=-0.010m)"
    return reach, reason


class RigArmIK:
    """带热启动的求解器（对应固件 RigArmIK 结构体）。"""

    def __init__(self, lam: float = DEFAULT_LAM):
        self.lam = lam if lam > 0 else DEFAULT_LAM
        self.q_prev = None

    def reset(self):
        self.q_prev = None

    # ------------------------------------------------------------ 新接口
    def solve_ex(
        self,
        x,
        y,
        z,
        roll,
        pitch,
        yaw,
        mode="orientation_first",
        w_pct=None,
        cold=False,
        max_iter=0,
        cold_fallback=True,
    ):
        """完整求解：输入 m / rad；返回 dict（字段与固件 self.arm.solve 返回对应）。

        mode: legacy / orientation_first / balanced / position_first
        w_pct: None=用模式预设；0..100 覆盖位置权重 w
        cold: True=忽略 q_prev（确定性冷启动，用于对拍）
        max_iter: <=0 → 热启动 60 / 冷启动 80
        cold_fallback: 热启动结果差（pe>35mm 或 oe>0.05rad）时多 seed 冷启动
        """
        if mode not in MODE_NAMES:
            raise ValueError("unknown mode: %r (expected one of %s)" % (mode, MODE_NAMES))
        legacy = mode == "legacy"
        w = MODE_W[mode]
        if w_pct is not None:
            w = max(0.0, min(1.0, float(w_pct) / 100.0))
        if legacy:
            wp, wo = w, 1.0 - w
        else:
            wp, wo = w / L_SCALE, 1.0 - w

        p_des = np.array([x, y, z], dtype=float)
        R_des = rpy_to_rot(roll, pitch, yaw)
        q_prev = None if cold else self.q_prev

        if legacy:
            if q_prev is not None:
                mi = max_iter if max_iter > 0 else 40
                q, pe, oe = _clik_iterate(q_prev, p_des, R_des, mi, wp, wo, self.lam, OK_POS)
            else:
                q = None
                pe = oe = 1e9
            need_cold = q is None or pe > 0.05
            if need_cold:
                q, pe, oe = _cold_start_legacy(
                    q_prev if q_prev is not None else None,
                    x, y, z, p_des, R_des, wp, wo, self.lam,
                )
            _, _, p, R = fk_chain(q)
            pe = float(np.linalg.norm(p_des - p))
            oe = float(np.linalg.norm(orientation_error(R_des, R)))
            ok = pe < OK_POS
            if ok:
                self.q_prev = q.copy()
            iters = 0
            converged = bool(pe < POS_TOL and oe < ORI_TOL)
            used_cold = q_prev is None or need_cold
            fin = _finalize(q, p_des, R_des, wp, wo, self.lam, mode)
        else:
            warm_iters = max_iter if max_iter > 0 else (MAX_ITER_WARM if q_prev is not None else MAX_ITER_COLD)
            cold_iters = max_iter if max_iter > 0 else MAX_ITER_COLD
            used_cold = False
            iters = 0
            converged = False
            q = None
            if q_prev is not None:
                q, iters, converged = _iterate_new(q_prev, p_des, R_des, wp, wo, warm_iters)
                _, _, p, R = fk_chain(q)
                pe = float(np.linalg.norm(p_des - p))
                oe = float(np.linalg.norm(orientation_error(R_des, R)))
                if cold_fallback and (pe > COLD_FALLBACK_POS or oe > COLD_FALLBACK_ORI):
                    cb = _cold_new(x, y, z, p_des, R_des, wp, wo, cold_iters)
                    if cb[0] < (wp * pe) ** 2 + (wo * oe) ** 2:
                        _, q, pe, oe, iters, converged = cb
                        used_cold = True
            else:
                _, q, pe, oe, iters, converged = _cold_new(x, y, z, p_des, R_des, wp, wo, cold_iters)
                used_cold = True

            fin = _finalize(q, p_des, R_des, wp, wo, NEW_LAM, mode)
            pe = fin["pe"]
            oe_geo = fin["oe_geo"]
            if mode == "orientation_first":
                ok = oe_geo <= ORI_TOL_OK
            elif mode == "position_first":
                ok = pe <= POS_TOL_OK
            else:
                ok = pe <= BAL_POS_OK and oe_geo <= BAL_ORI_OK
            self.q_prev = q.copy()

        reach, reason = _classify(
            mode, ok, converged, fin["pe"], fin["oe_geo"], fin["saturated_mask"],
            fin["e_pos"], yaw, pitch, roll,
        )
        angles_deg = np.array([q[0], q[1], -q[2], q[3], -q[4]]) * 180.0 / math.pi
        achieved = {
            "x": float(fin["achieved_p"][0] * 100.0),
            "y": float(fin["achieved_p"][1] * 100.0),
            "z": float(fin["achieved_p"][2] * 100.0),
            "roll": math.degrees(float(fin["achieved_rpy"][0])),
            "pitch": math.degrees(float(fin["achieved_rpy"][1])),
            "yaw": math.degrees(float(fin["achieved_rpy"][2])),
        }
        return {
            "ok": bool(ok),
            "converged": bool(converged),
            "mode": mode,
            "w": float(w),
            "w_pct": -1.0 if w_pct is None else float(w_pct),
            "wp": float(wp),
            "wo": float(wo),
            "iters": int(iters),
            "used_cold": bool(used_cold),
            "q": q,
            "angles_deg": angles_deg,
            "angles_rad": np.deg2rad(angles_deg),
            "pos_err_m": float(fin["pe"]),
            "ori_err_rad": float(fin["oe_geo"]),
            "pos_err_xyz_m": fin["e_pos"],
            "ori_err_axis_rad": fin["oe_axis"],
            "ori_err_rpy_deg": fin["ori_err_rpy_deg"],
            "achieved_p": fin["achieved_p"],
            "achieved_rpy": fin["achieved_rpy"],
            "achieved": achieved,
            "saturated_mask": int(fin["saturated_mask"]),
            "saturated": ["q%d" % i for i in range(N) if fin["saturated_mask"] & (1 << i)],
            "reachable": reach,
            "reason": reason,
        }

    # ------------------------------------------------------------ 旧接口（兼容）
    def solve(self, x, y, z, roll, pitch, yaw, w=0.65, mode="legacy", cold=False, max_iter=0):
        """旧签名：返回 (ok, angles_deg, q_internal, pos_err_m, ori_err_rad)。

        默认 mode="legacy" 且使用传入的 w（与旧固件同行为）；
        传 mode="orientation_first"/"balanced"/"position_first" 时按模式预设（w 忽略）。
        """
        w_pct = None if mode != "legacy" else float(w) * 100.0
        res = self.solve_ex(x, y, z, roll, pitch, yaw, mode=mode, w_pct=w_pct, cold=cold, max_iter=max_iter)
        return res["ok"], res["angles_deg"], res["q"], res["pos_err_m"], res["ori_err_rad"]


def solve_angles_rad(x, y, z, roll, pitch, yaw, w=0.65, lam=DEFAULT_LAM, mode="legacy", cold=False):
    """便捷函数：输入 m/rad，返回 (ok, angles_rad[5] 设备约定, pos_err, ori_err)。"""
    ik = RigArmIK(lam)
    ok, deg, _q, pe, oe = ik.solve(x, y, z, roll, pitch, yaw, w, mode=mode, cold=cold)
    return ok, np.deg2rad(deg), pe, oe


if __name__ == "__main__":
    ik = RigArmIK()
    r = ik.solve_ex(0.035, -0.01, 0.20, 0.0, -0.3, 0.0, mode="orientation_first")
    print("stand target ok=%s pe=%.5f oe=%.5f mode=%s reach=%s" % (
        r["ok"], r["pos_err_m"], r["ori_err_rad"], r["mode"], r["reachable"]))
    print("angles_deg", np.round(r["angles_deg"], 2))
    print("angles_rad", np.round(r["angles_rad"], 4))

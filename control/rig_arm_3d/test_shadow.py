#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Regression tests for the RIG-Arm MJCF shadow core (no device access)."""
import contextlib
import io
import json
import math
import os
import tempfile
import unittest

import numpy as np

import shadow


class ShadowCoreTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model, cls.data, cls.sid = shadow.load_model(shadow.DEFAULT_XML)

    def run_quiet(self, samples, out_path=None):
        with contextlib.redirect_stdout(io.StringIO()):
            return shadow.run(samples, self.model, self.data, self.sid, out_path=out_path)

    def test_demo_report_keeps_solver_contract_and_metrics(self):
        rep = self.run_quiet(shadow.demo_samples())
        self.assertEqual(rep["schema"], "rig_arm_shadow/v1")
        self.assertEqual(len(rep["samples"]), 35)
        s = rep["summary"]
        self.assertEqual(s["n"], 35)
        self.assertEqual(s["duration_s"], 6.8)
        self.assertAlmostEqual(s["max_horizontal_displacement_mm"], 5.249, delta=0.002)
        self.assertAlmostEqual(s["min_margin_deg"], 14.058, delta=0.002)
        self.assertEqual(s["min_margin_at"], "J5")
        self.assertAlmostEqual(s["max_feedback_age_s"], 1.0, delta=1e-9)
        self.assertAlmostEqual(s["max_unchanged_s"], 1.0, delta=1e-9)
        self.assertEqual(s["repeated_reads"], 10)
        self.assertEqual(s["feedback_age_status"], "unavailable_no_per_axis_sample_metadata")
        self.assertIn("host_time_since_last_observed_angle_change", s["age_s_semantics"])
        self.assertIn("近似", s["note"])

    def test_demo_ramp_matches_review_effect_contract(self):
        rows = self.run_quiet(shadow.demo_samples())["samples"]
        initial = rows[0]
        self.assertEqual(initial["t"], 0.0)
        self.assertEqual(initial["d_deg"][0], 0.0)
        for step in range(1, 9):
            row = rows[step]
            self.assertEqual(row["t"], round(step * 0.2, 3))
            self.assertEqual(row["d_deg"][0], round(step * 2.5, 3))
            self.assertEqual(row["d_deg"][1:], initial["d_deg"][1:])
        # The chord is computed from the rounded report fields, as the solver does.
        x0, y0 = initial["face_mm"][:2]
        r = math.hypot(x0, y0)
        for step in range(1, 9):
            row = rows[step]
            expected = 2 * r * math.sin(math.radians(step * 2.5) / 2)
            observed = math.hypot(row["face_mm"][0] - x0, row["face_mm"][1] - y0)
            self.assertAlmostEqual(observed, expected, delta=0.002)

    def test_mapping_and_rest_geometry(self):
        np.testing.assert_allclose(shadow.qpos_from_d(np.zeros(5)), [math.pi, 0, 0, 0, 0])
        d = np.radians([0, -60.64, -102.54, -0.29, -59.77])
        pos, direction = shadow.forward(self.model, self.data, self.sid, d)
        np.testing.assert_allclose(pos * 1000, [7.381, -13.188, 197.031], atol=0.002)
        self.assertAlmostEqual(float(np.linalg.norm(direction)), 1.0, places=6)
        self.assertAlmostEqual(shadow.dir_angles(direction)[1], 17.870, delta=0.01)

    def test_margins_use_firmware_soft_limits(self):
        d_deg, margins, tight = shadow.margins_deg(np.zeros(5))
        np.testing.assert_allclose(d_deg, np.zeros(5), atol=1e-12)
        np.testing.assert_allclose(margins, [147.949, 88.477, 26.953, 83.496, 66.797], atol=0.002)
        self.assertEqual(tight, 2)
        # J5 high soft limit is 66.797°; 70° is over it, so the margin is negative.
        _, over, tight = shadow.margins_deg(np.radians([0, 0, 0, 0, 70]))
        self.assertLess(over[4], 0.0)
        self.assertEqual(tight, 4)

    def test_age_is_host_side_unchanged_time_not_native_feedback_age(self):
        base = [0.0, 0.0, 0.0, 0.0, 0.0]
        moved = [0.1, 0.0, 0.0, 0.0, 0.0]
        samples = [
            {"t": 0.0, "angles": base},
            {"t": 0.5, "angles": base},
            {"t": 1.0, "angles": base},
            {"t": 1.5, "angles": moved},
            {"t": 2.0, "angles": moved},
        ]
        rep = self.run_quiet(samples)
        self.assertEqual([r["age_s"] for r in rep["samples"]], [0.0, 0.5, 1.0, 0.0, 0.5])
        self.assertEqual(rep["summary"]["repeated_reads"], 3)
        self.assertEqual(rep["summary"]["feedback_age_status"], "unavailable_no_per_axis_sample_metadata")

    def test_validation_rejects_bad_samples(self):
        cases = [
            ([0.0, 0.0, 0.0], "exactly 5"),
            ([0.0, float("nan"), 0.0, 0.0, 0.0], "non-finite"),
        ]
        for angles, needle in cases:
            with self.assertRaises(ValueError) as cm:
                self.run_quiet([{"t": 0.0, "angles": angles}])
            self.assertIn(needle, str(cm.exception))
        with self.assertRaises(ValueError) as cm:
            self.run_quiet([{"t": 1.0, "angles": [0.0] * 5}, {"t": 0.5, "angles": [0.0] * 5}])
        self.assertIn("non-decreasing", str(cm.exception))
        with self.assertRaises(ValueError):
            self.run_quiet([{"t": 0.0, "angles": None}])

    def test_load_samples_aliases_and_null_rows(self):
        with tempfile.TemporaryDirectory(dir=os.path.dirname(os.path.abspath(__file__))) as td:
            path = os.path.join(td, "rec.json")
            payload = {"samples": [
                {"t": 0.0, "d_rad": [0.0] * 5},
                {"t": 0.2, "angles": None},
                {"t": 0.4, "d": [0.1, 0.0, 0.0, 0.0, 0.0]},
            ]}
            with open(path, "w", encoding="utf-8") as f:
                json.dump(payload, f)
            loaded = shadow.load_samples(path)
            self.assertEqual([s["t"] for s in loaded], [0.0, 0.4])
            rep = self.run_quiet(loaded)
            self.assertEqual(rep["summary"]["n"], 2)

    def test_report_round_trip_has_no_bom(self):
        with tempfile.TemporaryDirectory(dir=os.path.dirname(os.path.abspath(__file__))) as td:
            path = os.path.join(td, "report.json")
            rep = self.run_quiet(shadow.demo_samples(), out_path=path)
            with open(path, "rb") as f:
                raw = f.read()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"))
            loaded = json.loads(raw.decode("utf-8"))
            self.assertEqual(loaded["summary"]["n"], rep["summary"]["n"])
            self.assertEqual(loaded["samples"][8]["d_deg"][0], 20.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)

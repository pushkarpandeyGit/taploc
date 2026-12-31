"""
TapLoc Day 2 — 3-3-3 SOS & Random Debris Knock Scenario Generator
==================================================================
Generates a realistic 6.5-second multi-event 12-bit ADC1 capture combining:
  - Heavy falling debris burst (loud impact + sub-150 ms bounces -> ignored)
  - Human-jittered 3-3-3 SOS sequence (unequal force, +/- timing jitter, spot drift)
  - Trailing 2-tap isolated bump (incomplete sequence -> ignored)

Outputs:
  - sos_events.csv        (ground-truth tap timestamps, coordinates, labels)
  - sos_scenario.csv      (162,500-sample 4-ch 12-bit [0..4095] ADC capture)
  - sos_timeline_plots.png
"""

import csv
import math
import os
import sys
import numpy as np
import matplotlib.pyplot as plt

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DAY1_DIR = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "day1_plate_simulator"))
sys.path.insert(0, DAY1_DIR)

from plate_sim import (
    ADC_SLOT_LAG_US,
    FS_CH_HZ,
    SENSORS_CM,
    TS_US,
    wall_mirrors,
    wave_from_source,
)

DURATION_S = 6.5
N_SAMPLES = int(FS_CH_HZ * DURATION_S)

# Skip reflections off walls a corner sensor sits directly on
WALL_SKIP_BY_SENSOR = [(0, 2), (1, 2), (0, 3), (1, 3)]


def build_scenario(seed: int = 2027):
    """Creates ground-truth event list containing debris decoys and a 3-3-3 SOS."""
    rng = np.random.default_rng(seed)
    events = []

    # 1) Decoy A: Heavy falling debris impact + 2 quick bounces (<150 ms -> bounce dead-time)
    events.append((0.350, 74.0, 78.0, 3400.0, "debris_hit"))
    events.append((0.425, 74.8, 77.2, 1350.0, "debris_bounce1"))
    events.append((0.490, 74.2, 77.8, 700.0,  "debris_bounce2"))

    # 2) True Human 3-3-3 SOS near (32, 42) cm with timing jitter & tap force variation
    t = 1.150
    for grp in range(3):
        for tap in range(3):
            kx = 32.0 + float(rng.uniform(-1.4, 1.4))
            ky = 42.0 + float(rng.uniform(-1.4, 1.4))
            amp = 2200.0 * float(rng.uniform(0.55, 1.25))
            events.append((round(t, 4), round(kx, 2), round(ky, 2), round(amp, 1), f"sos_g{grp+1}_t{tap+1}"))
            if tap < 2:
                t += float(rng.uniform(0.190, 0.285))
        if grp < 2:
            t += float(rng.uniform(0.820, 1.080))

    # 3) Decoy B: Two isolated knocks safely after the SOS pattern ends
    t_decoy_b = round(t + 0.850, 4)
    events.append((t_decoy_b, 60.0, 22.0, 2400.0, "isolated_1"))
    events.append((round(t_decoy_b + 0.280, 4), 60.8, 22.4, 1850.0, "isolated_2"))
    return events


def synthesize_timeline(events, seed: int = 2027):
    """Synthesizes 4-channel 12-bit ADC1 streams for all scheduled events."""
    rng = np.random.default_rng(seed + 1)
    adc = np.zeros((4, N_SAMPLES), dtype=np.uint16)
    win_samples = int(0.055 * FS_CH_HZ)  # 55 ms window per tap burst

    for ch in range(4):
        sx, sy = SENSORS_CM[ch]
        lag_s = (ch * ADC_SLOT_LAG_US) * 1e-6
        t_all = np.arange(N_SAMPLES, dtype=np.float64) * (TS_US * 1e-6) + lag_s

        # Continuous background: 50 Hz mains hum + Gaussian noise
        wave = 22.0 * np.sin(2.0 * np.pi * 50.0 * t_all + 0.7 * ch) + rng.normal(0.0, 8.5, size=N_SAMPLES)
        skip = WALL_SKIP_BY_SENSOR[ch]

        for t0_s, kx, ky, amp, _ in events:
            i0 = max(0, int((t0_s - 0.001) * FS_CH_HZ))
            i1 = min(N_SAMPLES, i0 + win_samples)
            t_seg = t_all[i0:i1]

            d_direct = math.hypot(kx - sx, ky - sy)
            seg_wave = wave_from_source(t_seg, t0_s, d_direct, amp, dispersion=True)

            mirrors = wall_mirrors(kx, ky)
            for w_idx, (mx, my) in enumerate(mirrors):
                if w_idx in skip:
                    continue
                d_refl = math.hypot(mx - sx, my - sy)
                seg_wave += -0.35 * wave_from_source(t_seg, t0_s, d_refl, amp, dispersion=True)

            wave[i0:i1] += seg_wave

        adc[ch] = np.clip(np.rint(2048.0 + wave), 0, 4095).astype(np.uint16)

    return adc


def main():
    events = build_scenario()
    adc = synthesize_timeline(events)

    ev_path = os.path.join(SCRIPT_DIR, "sos_events.csv")
    with open(ev_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["event_id", "time_s", "x_cm", "y_cm", "amp_scale", "label"])
        for idx, (ts, kx, ky, amp, lbl) in enumerate(events):
            w.writerow([idx, f"{ts:.4f}", f"{kx:.2f}", f"{ky:.2f}", f"{amp:.1f}", lbl])

    csv_path = os.path.join(SCRIPT_DIR, "sos_scenario.csv")
    idx_col = np.arange(N_SAMPLES, dtype=np.uint32)
    t_us_col = np.round(idx_col * TS_US, 1)
    table = np.column_stack((idx_col, t_us_col, adc[0], adc[1], adc[2], adc[3]))
    np.savetxt(
        csv_path,
        table,
        delimiter=",",
        fmt=["%d", "%.1f", "%d", "%d", "%d", "%d"],
        header="sample_idx,t_ch0_us,ch0_adc,ch1_adc,ch2_adc,ch3_adc",
        comments="",
    )

    print("=== TapLoc Day 2 — SOS & Debris Generator ===")
    print(f"Total Events: {len(events)} (3 debris + 9 human SOS + 2 isolated)")
    for idx, (ts, kx, ky, amp, lbl) in enumerate(events):
        print(f"  [{idx:02d}] t={ts:6.4f} s | ({kx:5.2f}, {ky:5.2f}) cm | amp={amp:6.1f} | {lbl}")
    print(f"Saved {ev_path}")
    print(f"Saved {csv_path} ({N_SAMPLES} rows)")

    # Plot full timeline + zoomed Group 1 burst
    t_s = np.arange(N_SAMPLES) / FS_CH_HZ
    centered0 = adc[0].astype(np.float64) - 2048.0

    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(13, 7))
    fig.suptitle(f"TapLoc Day 2 — {DURATION_S:.1f}s Synthetic SOS (3-3-3) & Debris Capture (CH0)", fontsize=12, fontweight="bold")

    ax1.plot(t_s, centered0, color="#1f77b4", linewidth=0.7)
    ax1.axvspan(events[0][0] - 0.05, events[2][0] + 0.08, color="#ef4444", alpha=0.14, label="Debris + fast bounces (Ignored)")
    ax1.axvspan(events[3][0] - 0.05, events[11][0] + 0.08, color="#22c55e", alpha=0.14, label="Human-jittered 3-3-3 SOS (Alert)")
    ax1.axvspan(events[12][0] - 0.05, events[13][0] + 0.08, color="#f59e0b", alpha=0.14, label="2 isolated knocks (Ignored)")
    ax1.set_title(f"Full {DURATION_S:.1f} s Timeline (Centered ADC Counts = raw - 2048)")
    ax1.set_xlabel("Time (s)")
    ax1.set_ylabel("CH0 Delta ADC")
    ax1.legend(loc="upper right", fontsize=8)
    ax1.grid(alpha=0.3)

    m = (t_s >= 1.12) & (t_s <= 1.72)
    ax2.plot(t_s[m], adc[0, m], color="#1f77b4", linewidth=1.0, label="CH0 Raw 12-bit [0..4095]")
    ax2.plot(t_s[m], adc[3, m] - 320.0, color="#ec4899", linewidth=0.9, alpha=0.85, label="CH3 (shifted -320 for clarity)")
    ax2.axhline(2048, color="#64748b", linestyle=":", linewidth=0.9)
    ax2.set_title("Zoomed SOS Group 1 (3 Human Taps with Jittered Spacing & Force)")
    ax2.set_xlabel("Time (s)")
    ax2.set_ylabel("ADC Counts")
    ax2.legend(loc="upper right", fontsize=8)
    ax2.grid(alpha=0.3)

    plt.tight_layout()
    png_path = os.path.join(SCRIPT_DIR, "sos_timeline_plots.png")
    plt.savefig(png_path, dpi=150)
    print(f"Saved plot -> {png_path}")


if __name__ == "__main__":
    main()

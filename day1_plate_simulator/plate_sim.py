"""
TapLoc Day 1 — 2D Plate Wave Simulator
======================================
Virtual 100 cm x 100 cm wooden plate + 4 corner piezo transducers + ESP32 ADC1.

Models 6 physical and hardware effects:
  1. Direct wave flight time (d / v_f)
  2. 2D circular spreading loss (1 / sqrt(d)) + wood absorption (exp(-alpha * d))
  3. Flexural plate dispersion: higher frequencies travel faster (v ~ sqrt(f))
  4. 4-wall image-source reflections
  5. Sequential SAR ADC MUX scan offset (+0, +10, +20, +30 us across CH0..CH3)
  6. 50 Hz mains hum + noise + 1.65 V (2048) bias -> 12-bit uint16 [0..4095]

Outputs:
  - knock_sample_20_15.csv  (raw 12-bit ADC integers for C DSP validation)
  - plate_sim_plots.png     (4-channel stacked traces + 3D surface wave mesh)
"""

import csv
import math
import os
import numpy as np
import matplotlib.pyplot as plt


# ==============================================================================
# 1. PLATE & HARDWARE CONSTANTS
# ==============================================================================
PLATE_SIZE_CM = 100.0      # 100 cm x 100 cm (1 m x 1 m) wood plate
FS_CH_HZ = 25000.0         # 25 kHz per channel (4 ch = 100 kHz total DMA)
TS_US = 1e6 / FS_CH_HZ     # 40.0 us per loop across all 4 channels
ADC_SLOT_LAG_US = 10.0     # MUX step: CH0=+0, CH1=+10, CH2=+20, CH3=+30 us

V_CENTER_CM_S = 40000.0    # 400 m/s nominal flexural speed at F_REF_HZ
F_REF_HZ = 350.0           # Center frequency for v(f) = V0 * sqrt(f / F_REF)
ALPHA_DAMP_CM = 0.012      # Wood attenuation per cm
D_REF_CM = 25.0            # Distance where initial knock reference amplitude applies

SENSORS_CM = np.array([
    [0.0,   0.0],    # CH0 (S0): Bottom-Left
    [100.0, 0.0],    # CH1 (S1): Bottom-Right
    [0.0,   100.0],  # CH2 (S2): Top-Left
    [100.0, 100.0],  # CH3 (S3): Top-Right
])

# 4 First-Order Wall Mirror Coordinates (Image-Source Reflections!)
def wall_mirrors(x: float, y: float):
    """Return mirror positions across left, right, bottom, and top edges."""
    return [
        (-x, y),                         # Left edge (x = 0)
        (2.0 * PLATE_SIZE_CM - x, y),    # Right edge (x = 100)
        (x, -y),                         # Bottom edge (y = 0)
        (x, 2.0 * PLATE_SIZE_CM - y),    # Top edge (y = 100)
    ]


# Multi-frequency bundle simulating a realistic dispersed finger tap
MODAL_FREQS_HZ = [260.0, 440.0, 660.0, 920.0]
MODAL_WEIGHTS  = [0.25,  0.40,  0.22,  0.13]


def wave_from_source(t_arr: np.ndarray, t0_s: float, dist_cm: float, amp_scale: float,
                     dispersion: bool = True) -> np.ndarray:
    """Evaluates a damped, dispersive multi-frequency knock burst at distance dist_cm."""
    dist_safe = max(dist_cm, 5.0)
    spread = math.sqrt(D_REF_CM / dist_safe)
    damp = math.exp(-ALPHA_DAMP_CM * max(0.0, dist_safe - D_REF_CM))
    total_amp = amp_scale * spread * damp

    sig = np.zeros_like(t_arr, dtype=np.float64)
    for f_hz, w in zip(MODAL_FREQS_HZ, MODAL_WEIGHTS):
        v_f = V_CENTER_CM_S * (math.sqrt(f_hz / F_REF_HZ) if dispersion else 1.0)
        arrival_s = t0_s + (dist_cm / v_f)
        tau = t_arr - arrival_s
        # Sharp attack (0.15 ms) + wood decay (6 ms)
        mask = tau >= 0.0
        burst = np.zeros_like(t_arr)
        tau_m = tau[mask]
        rise = 1.0 - np.exp(-tau_m / 0.00015)
        burst[mask] = (
            total_amp * w * rise * np.exp(-tau_m / 0.0060) * np.sin(2.0 * np.pi * f_hz * tau_m)
        )
        sig += burst
    return sig


def simulate_knock(
    knock_xy=(20.0, 15.0),
    knock_time_s=0.050,
    duration_s=0.080,
    amplitude=1100.0,
    enable_dispersion=True,
    enable_echoes=True,
    enable_scan_lag=True,
    enable_noise=True,
    seed=7,
):
    """
    Simulates 4 corner piezo channels -> real biased 12-bit ADC integers [0..4095].
    Returns a dict with metadata, clean floats, and uint16 ADC arrays.
    """
    rng = np.random.default_rng(seed)
    n_samples = int(FS_CH_HZ * duration_s)
    n_idx = np.arange(n_samples, dtype=np.float64)

    kx, ky = float(knock_xy[0]), float(knock_xy[1])
    mirrors = wall_mirrors(kx, ky)

    adc_uint16 = np.zeros((4, n_samples), dtype=np.uint16)
    centered_float = np.zeros((4, n_samples), dtype=np.float64)
    direct_dists = []
    direct_arrival_ms = []

    for ch in range(4):
        sx, sy = SENSORS_CM[ch]
        lag_us = (ch * ADC_SLOT_LAG_US) if enable_scan_lag else 0.0
        t_ch_s = (n_idx * TS_US + lag_us) * 1e-6

        d_direct = math.hypot(kx - sx, ky - sy)
        direct_dists.append(d_direct)
        direct_arrival_ms.append((knock_time_s + d_direct / V_CENTER_CM_S) * 1000.0)

        # 1. Direct flexural dispersed wave
        wave = wave_from_source(t_ch_s, knock_time_s, d_direct, amplitude, dispersion=enable_dispersion)

        # 2. First-order 4-wall reflections (edges absorb ~65% -> 0.35 bounce)
        if enable_echoes:
            for mx, my in mirrors:
                d_refl = math.hypot(mx - sx, my - sy)
                wave += -0.35 * wave_from_source(
                    t_ch_s, knock_time_s, d_refl, amplitude, dispersion=enable_dispersion
                )

        # 3. 50 Hz room hum + white electronic noise
        if enable_noise:
            hum = 22.0 * np.sin(2.0 * np.pi * 50.0 * t_ch_s + 0.7 * ch)
            hiss = rng.normal(0.0, 9.0, size=n_samples)
            wave = wave + hum + hiss

        centered_float[ch] = wave
        # 4. Bias around 2048 (1.65 V) and quantize to real ESP32 12-bit [0..4095]
        adc_val = np.rint(2048.0 + wave)
        adc_uint16[ch] = np.clip(adc_val, 0, 4095).astype(np.uint16)

    return {
        "knock_xy": (kx, ky),
        "knock_time_s": knock_time_s,
        "t_ms": (n_idx * TS_US) / 1000.0,
        "adc_uint16": adc_uint16,
        "centered_float": centered_float,
        "direct_dists": direct_dists,
        "direct_arrival_ms": direct_arrival_ms,
    }


def compute_plate_3d_frame(knock_xy, dt_since_knock_s: float, grid_n: int = 75):
    """Computes instant 3D physical wave height Z(x, y) across the whole plate."""
    gx = np.linspace(0.0, PLATE_SIZE_CM, grid_n)
    gy = np.linspace(0.0, PLATE_SIZE_CM, grid_n)
    X, Y = np.meshgrid(gx, gy)
    kx, ky = knock_xy

    def ring_field(src_x, src_y, gain):
        R = np.maximum(np.hypot(X - src_x, Y - src_y), 3.0)
        z = np.zeros_like(R)
        for f_hz, w in zip(MODAL_FREQS_HZ, MODAL_WEIGHTS):
            v_f = V_CENTER_CM_S * math.sqrt(f_hz / F_REF_HZ)
            tau = dt_since_knock_s - (R / v_f)
            m = tau >= 0.0
            amp = gain * w * np.sqrt(D_REF_CM / R[m]) * np.exp(-ALPHA_DAMP_CM * np.maximum(0.0, R[m] - D_REF_CM))
            rise = 1.0 - np.exp(-tau[m] / 0.00015)
            z[m] += amp * rise * np.exp(-tau[m] / 0.0060) * np.sin(2.0 * np.pi * f_hz * tau[m])
        return z

    Z = ring_field(kx, ky, 1.0)
    for mx, my in wall_mirrors(kx, ky):
        Z += ring_field(mx, my, -0.35)
    return X, Y, Z


def main():
    out_dir = os.path.dirname(os.path.abspath(__file__))
    sim = simulate_knock(
        knock_xy=(20.0, 15.0),
        knock_time_s=0.050,
        duration_s=0.080,
        amplitude=2600.0,
        enable_dispersion=True,
        enable_echoes=True,
        enable_scan_lag=True,
        enable_noise=True,
        seed=7,
    )

    adc = sim["adc_uint16"]
    t_ms = sim["t_ms"]
    dists = sim["direct_dists"]
    arr_ms = sim["direct_arrival_ms"]

    print("=== TapLoc Day 1 — 2D Plate Wave Simulator ===")
    print(f"Plate: 100x100 cm wood | Fs: {FS_CH_HZ:.0f} Hz/ch | Scan Lag: {ADC_SLOT_LAG_US:.0f} us/ch")
    print(f"True Knock: {sim['knock_xy']} cm @ t = {sim['knock_time_s']*1000:.2f} ms")
    for ch in range(4):
        swing = int(np.max(adc[ch])) - int(np.min(adc[ch]))
        print(
            f"  CH{ch} (S{ch}): dist={dists[ch]:6.2f} cm | arrival={arr_ms[ch]:6.3f} ms | "
            f"ADC range=[{int(adc[ch].min()):4d}..{int(adc[ch].max()):4d}] (pp={swing:4d})"
        )

    csv_path = os.path.join(out_dir, "knock_sample_20_15.csv")
    with open(csv_path, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["sample_idx", "t_ch0_us", "ch0_adc", "ch1_adc", "ch2_adc", "ch3_adc"])
        for n in range(adc.shape[1]):
            writer.writerow([n, round(n * TS_US, 1), int(adc[0, n]), int(adc[1, n]), int(adc[2, n]), int(adc[3, n])])
    print(f"Saved CSV dataset -> {csv_path} ({adc.shape[1]} rows)")

    fig = plt.figure(figsize=(14, 7))
    fig.suptitle(
        "TapLoc Day 1 — 2D Plate Wave Simulator | "
        "Knock @ (20, 15) cm | Dispersion + 4-Wall Echoes + ADC Scan Lag",
        fontsize=12,
        fontweight="bold",
    )

    zoom = (t_ms >= 48.0) & (t_ms <= 62.0)
    colors = ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728"]

    for ch in range(4):
        ax = fig.add_subplot(4, 2, 2 * ch + 1)
        ax.plot(t_ms[zoom], adc[ch, zoom], color=colors[ch], linewidth=1.2)
        ax.axhline(2048, color="#888888", linestyle=":", linewidth=0.9)
        ax.axvline(arr_ms[ch], color="black", linestyle="--", linewidth=1.2)
        pp = int(adc[ch].max()) - int(adc[ch].min())
        ax.set_ylabel(f"CH{ch}\n({dists[ch]:.1f}cm)", fontsize=9, fontweight="bold")
        ax.set_ylim(1400, 2700)
        ax.grid(alpha=0.3)
        ax.text(
            0.015, 0.80,
            f"Arr: {arr_ms[ch]:.2f} ms | Peak-Peak: {pp} counts | Scan +{ch*10} us",
            transform=ax.transAxes, fontsize=8, bbox=dict(facecolor="white", alpha=0.75, edgecolor="none"),
        )
        if ch == 0:
            ax.set_title("12-Bit ADC1 Channels (0..4095 @ 2048 Midpoint)", fontsize=10)
        if ch < 3:
            ax.set_xticklabels([])
        else:
            ax.set_xlabel("Time (ms)")

    # Right 3D Surface Wave Mesh at dt = +2.2 ms after knock (multiple rings + echoes!)
    ax3d = fig.add_subplot(1, 2, 2, projection="3d")
    X, Y, Z = compute_plate_3d_frame(sim["knock_xy"], dt_since_knock_s=0.0022, grid_n=85)
    surf = ax3d.plot_surface(X, Y, Z, cmap="coolwarm", edgecolor="none", alpha=0.92, antialiased=True)
    ax3d.scatter(
        SENSORS_CM[:, 0], SENSORS_CM[:, 1], np.zeros(4),
        c="gold", s=70, edgecolors="black", depthshade=False, label="4 Corner Piezos",
    )
    ax3d.set_title("3D Bending Wave Snapshot (t = +2.2 ms after tap)", fontsize=10)
    ax3d.set_xlabel("Plate X (cm)")
    ax3d.set_ylabel("Plate Y (cm)")
    ax3d.set_zlabel("Flex Z (rel.)")
    ax3d.set_zlim(-0.50, 0.50)
    ax3d.view_init(elev=32, azim=-48)
    fig.colorbar(surf, ax=ax3d, shrink=0.55, pad=0.08, label="Plate Flex")

    plt.tight_layout()
    png_path = os.path.join(out_dir, "plate_sim_plots.png")
    plt.savefig(png_path, dpi=150)
    print(f"Saved visual plot -> {png_path}")


if __name__ == "__main__":
    main()

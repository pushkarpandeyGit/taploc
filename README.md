# TapLoc

Wireless acoustic knock localizer and 3-3-3 SOS sentinel for planar surfaces (`100 x 100 cm` plate, 4 corner piezo transducers, ESP32-S3/ESP32 firmware & physics testbench).

## Repository Layout

- `day1_plate_simulator/` — 2D flexural plate wave simulator (`plate_sim.py`), 12-bit `ADC1` sample capture (`knock_sample_20_15.csv`), and standalone interactive 3D WebGL/Three.js hardware bench simulator (`web_sim/dist/taploc_3d_sim.html`).
- `day2_sos_generator/` — *(Next)* Multi-event `3-3-3` human SOS knock burst and random debris generator for FSM validation.

## Quick Start

### 1. Python Plate Simulator
Requires Python 3.10+ with `numpy` and `matplotlib`:

```bash
cd day1_plate_simulator
python plate_sim.py
```

### 2. Interactive 3D Web Bench
Open `day1_plate_simulator/web_sim/dist/taploc_3d_sim.html` directly in any browser (works offline via `file://`, zero external CDN dependencies), or rebuild from source:

```bash
cd day1_plate_simulator/web_sim
npm install
npm test
npm run build
```

Append `?renderer=2d` to test the Canvas 2D fallback or `?selftest=1` to view built-in DSP/localization verification checks.

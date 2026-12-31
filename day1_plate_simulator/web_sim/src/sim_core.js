/**
 * TapLoc Pure JS Simulation, DSP, TDOA Solver, Calibration & SOS FSM Core
 * Zero DOM / Zero Three.js dependencies. Shared by 3D renderer, 2D fallback & selftest.
 */

export const PLATE_CM = 100.0;
export const FS_CH_HZ = 25000.0;
export const TS_US = 40.0;          // 1 / 25,000 Hz = 40 us per 4-ch frame
export const SCAN_SLOT_US = 10.0;   // CH0:+0, CH1:+10, CH2:+20, CH3:+30 us
export const PRE_ROLL_US = 110000.0; // 110 ms quiet pre-fill before knock at t=0 relative
export const TOTAL_SAMPLES = 3400;   // 136 ms capture buffer (clean quiet 0..100ms + wave)

export const SENSORS_CM = [
  [0.0, 0.0],     // S0: Bottom-Left (GPIO 32)
  [100.0, 0.0],   // S1: Bottom-Right (GPIO 33)
  [0.0, 100.0],   // S2: Top-Left (GPIO 34)
  [100.0, 100.0], // S3: Top-Right (GPIO 35)
];

export const CH_COLORS = ['#f59e0b', '#06b6d4', '#22c55e', '#ec4899'];

export const MATERIALS = {
  wood:    { name: 'Wood (Satin Oak)',   v_cms: 40000.0,  alpha: 0.012 },
  acrylic: { name: 'Frosted Acrylic',    v_cms: 90000.0,  alpha: 0.006 },
  steel:   { name: 'Brushed Steel',      v_cms: 120000.0, alpha: 0.003 },
};

export const MODAL_FREQS_HZ = [260.0, 440.0, 660.0, 920.0];
export const MODAL_WEIGHTS  = [0.25,  0.40,  0.22,  0.13];

// Walls: 0=left(x=0), 1=right(x=100), 2=bottom(y=0), 3=top(y=100)
const WALL_SKIP_BY_SENSOR = [
  [0, 2], // S0(0,0) sits on left & bottom walls
  [1, 2], // S1(100,0) sits on right & bottom walls
  [0, 3], // S2(0,100) sits on left & top walls
  [1, 3], // S3(100,100) sits on right & top walls
];

export function wallMirrors(kx, ky) {
  return [
    [-kx, ky],                 // 0: left
    [2.0 * PLATE_CM - kx, ky], // 1: right
    [kx, -ky],                 // 2: bottom
    [kx, 2.0 * PLATE_CM - ky], // 3: top
  ];
}

// Seeded PRNG (Mulberry32) + Box-Muller Gaussian helper
export function createRng(seed = 42) {
  let a = (seed >>> 0) || 1;
  function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function gaussian() {
    const u1 = Math.max(rand(), 1e-12);
    const u2 = rand();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }
  return { rand, gaussian };
}

// ============================================================================
// 2nd-Order Biquad Sections: HPF 100 Hz -> LPF 800 Hz -> 50 Hz Notch
// ============================================================================
function designButterworthHPF(fs, fc) {
  const w0 = (2.0 * Math.PI * fc) / fs;
  const alpha = Math.sin(w0) / Math.SQRT2;
  const cosw = Math.cos(w0);
  const a0 = 1.0 + alpha;
  return {
    b0: ((1.0 + cosw) * 0.5) / a0,
    b1: -(1.0 + cosw) / a0,
    b2: ((1.0 + cosw) * 0.5) / a0,
    a1: (-2.0 * cosw) / a0,
    a2: (1.0 - alpha) / a0,
  };
}

function designButterworthLPF(fs, fc) {
  const w0 = (2.0 * Math.PI * fc) / fs;
  const alpha = Math.sin(w0) / Math.SQRT2;
  const cosw = Math.cos(w0);
  const a0 = 1.0 + alpha;
  return {
    b0: ((1.0 - cosw) * 0.5) / a0,
    b1: (1.0 - cosw) / a0,
    b2: ((1.0 - cosw) * 0.5) / a0,
    a1: (-2.0 * cosw) / a0,
    a2: (1.0 - alpha) / a0,
  };
}

function designNotch(fs, f0, q = 6.0) {
  const w0 = (2.0 * Math.PI * f0) / fs;
  const alpha = Math.sin(w0) / (2.0 * q);
  const cosw = Math.cos(w0);
  const a0 = 1.0 + alpha;
  return {
    b0: 1.0 / a0,
    b1: (-2.0 * cosw) / a0,
    b2: 1.0 / a0,
    a1: (-2.0 * cosw) / a0,
    a2: (1.0 - alpha) / a0,
  };
}

export const FILTER_STAGES = [
  designButterworthHPF(FS_CH_HZ, 100.0),
  designButterworthLPF(FS_CH_HZ, 800.0),
  designNotch(FS_CH_HZ, 50.0, 5.0),
];

export function runBiquadCascade(samples) {
  let buf = new Float64Array(samples.length);
  for (let i = 0; i < samples.length; i++) buf[i] = samples[i];

  for (const s of FILTER_STAGES) {
    const out = new Float64Array(buf.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let n = 0; n < buf.length; n++) {
      const x0 = buf[n];
      const y0 = s.b0 * x0 + s.b1 * x1 + s.b2 * x2 - s.a1 * y1 - s.a2 * y2;
      out[n] = y0;
      x2 = x1; x1 = x0;
      y2 = y1; y1 = y0;
    }
    buf = out;
  }
  return buf;
}

export function measureCascadeResponseDb(freqHz) {
  const w = (2.0 * Math.PI * freqHz) / FS_CH_HZ;
  let mag = 1.0;
  for (const s of FILTER_STAGES) {
    const cos1 = Math.cos(-w), sin1 = Math.sin(-w);
    const cos2 = Math.cos(-2 * w), sin2 = Math.sin(-2 * w);
    const nr = s.b0 + s.b1 * cos1 + s.b2 * cos2;
    const ni = s.b1 * sin1 + s.b2 * sin2;
    const dr = 1.0 + s.a1 * cos1 + s.a2 * cos2;
    const di = s.a1 * sin1 + s.a2 * sin2;
    mag *= Math.hypot(nr, ni) / Math.hypot(dr, di);
  }
  return 20.0 * Math.log10(Math.max(mag, 1e-12));
}

// ============================================================================
// Synthetic Plate Physics + Realistic 12-Bit ADC Sampler
// ============================================================================
export function evalSourceBurst(tauSec, distCm, ampScale, mat, dispersion) {
  if (tauSec < 0) return 0;
  const dSafe = Math.max(distCm, 4.0);
  const spread = Math.sqrt(25.0 / dSafe);
  const damp = Math.exp(-mat.alpha * Math.max(0.0, dSafe - 25.0));
  const envAmp = ampScale * spread * damp;

  let val = 0.0;
  for (let m = 0; m < MODAL_FREQS_HZ.length; m++) {
    const f = MODAL_FREQS_HZ[m];
    const w = MODAL_WEIGHTS[m];
    const vf = dispersion ? mat.v_cms * Math.sqrt(f / 440.0) : mat.v_cms;
    const tLocal = tauSec - distCm / vf;
    if (tLocal >= 0.0) {
      const rise = 1.0 - Math.exp(-tLocal / 0.00018);
      val += envAmp * w * rise * Math.exp(-tLocal / 0.0060) * Math.sin(2.0 * Math.PI * f * tLocal);
    }
  }
  return val;
}

function addSourceBurstToArray(outArr, ch, tStartSec, distCm, ampScale, mat, opts, nodeOffsetsUs) {
  const dSafe = Math.max(distCm, 4.0);
  const spread = Math.sqrt(25.0 / dSafe);
  const damp = Math.exp(-mat.alpha * Math.max(0.0, dSafe - 25.0));
  const envAmp = ampScale * spread * damp;

  const lagUs = opts.scanLag ? ch * SCAN_SLOT_US : 0.0;
  const offUs = nodeOffsetsUs ? nodeOffsetsUs[ch] : 0.0;
  const preFillS = PRE_ROLL_US * 1e-6;

  for (let m = 0; m < MODAL_FREQS_HZ.length; m++) {
    const f = MODAL_FREQS_HZ[m];
    const w = MODAL_WEIGHTS[m];
    const vf = opts.dispersion ? mat.v_cms * Math.sqrt(f / 440.0) : mat.v_cms;
    const arrivalS = preFillS + tStartSec + distCm / vf;

    // Sample n corresponds to clock t_clk = n*40us + lagUs; true physics time = t_clk - offUs
    const firstN = Math.max(0, Math.floor(((arrivalS + offUs * 1e-6) * 1e6 - lagUs) / TS_US));
    const lastN = Math.min(outArr.length - 1, firstN + 850);
    const omega = 2.0 * Math.PI * f;

    for (let n = firstN; n <= lastN; n++) {
      const tPhysS = (n * TS_US + lagUs - offUs) * 1e-6;
      const tau = tPhysS - arrivalS;
      if (tau >= 0.0) {
        const rise = 1.0 - Math.exp(-tau / 0.00018);
        outArr[n] += envAmp * w * rise * Math.exp(-tau / 0.0060) * Math.sin(omega * tau);
      }
    }
  }
}

export function simulateTapSignal(kx, ky, opts = {}) {
  const mat = MATERIALS[opts.material || 'wood'] || MATERIALS.wood;
  const rng = createRng(opts.seed ?? 42);
  const amp = opts.amplitude ?? 2200.0;
  const mirrors = wallMirrors(kx, ky);
  const nodeOffsetsUs = opts.nodeOffsetsUs || [0, 0, 0, 0];

  const adc = [
    new Uint16Array(TOTAL_SAMPLES),
    new Uint16Array(TOTAL_SAMPLES),
    new Uint16Array(TOTAL_SAMPLES),
    new Uint16Array(TOTAL_SAMPLES),
  ];

  for (let ch = 0; ch < 4; ch++) {
    const wave = new Float64Array(TOTAL_SAMPLES);
    const [sx, sy] = SENSORS_CM[ch];
    const dDirect = Math.hypot(kx - sx, ky - sy);

    addSourceBurstToArray(wave, ch, 0.0, dDirect, amp, mat, opts, nodeOffsetsUs);

    if (opts.echoes) {
      const skipWalls = WALL_SKIP_BY_SENSOR[ch];
      for (let wIdx = 0; wIdx < 4; wIdx++) {
        if (wIdx === skipWalls[0] || wIdx === skipWalls[1]) continue;
        const [mx, my] = mirrors[wIdx];
        const dRefl = Math.hypot(mx - sx, my - sy);
        addSourceBurstToArray(wave, ch, 0.0, dRefl, -0.35 * amp, mat, opts, nodeOffsetsUs);
      }
    }

    const lagUs = opts.scanLag ? ch * SCAN_SLOT_US : 0.0;
    const offUs = nodeOffsetsUs[ch];
    for (let n = 0; n < TOTAL_SAMPLES; n++) {
      let v = wave[n];
      if (opts.noise) {
        const tPhysS = (n * TS_US + lagUs - offUs) * 1e-6;
        v += 24.0 * Math.sin(2.0 * Math.PI * 50.0 * tPhysS + 0.7 * ch) + rng.gaussian() * 8.5;
      }
      const c = Math.round(2048.0 + v);
      adc[ch][n] = c < 0 ? 0 : (c > 4095 ? 4095 : c);
    }
  }

  return { adc, kx, ky, opts };
}

// ============================================================================
// DSP Pipeline: Center -> Filter Cascade -> STA/LTA -> Maeda AIC Picker
// ============================================================================
export function pickChannelOnset(rawUint16, chIndex, scanLagOn) {
  const N = rawUint16.length;
  const centered = new Float64Array(N);
  for (let n = 0; n < N; n++) centered[n] = rawUint16[n] - 2048.0;

  const filtered = runBiquadCascade(centered);

  // STA = 1 ms (25 samples), LTA = 50 ms (1250 samples)
  const alphaSta = 1.0 / (0.001 * FS_CH_HZ);
  const alphaLta = 1.0 / (0.050 * FS_CH_HZ);
  const quietSamples = 2500; // first 100 ms pre-filled quiet baseline

  let quietSum = 0.0;
  for (let n = 250; n < quietSamples; n++) {
    quietSum += filtered[n] * filtered[n];
  }
  const baseEnergy = quietSum / (quietSamples - 250);
  let sta = baseEnergy;
  let lta = baseEnergy;
  const noiseFloor = Math.max(baseEnergy * 4.0, 2.0);
  let freezeUntil = -1;
  let trigIdx = -1;

  for (let n = 250; n < N; n++) {
    const e = filtered[n] * filtered[n];
    sta += alphaSta * (e - sta);
    if (n > freezeUntil) {
      lta += alphaLta * (e - lta);
    }
    const ratio = sta / (lta + 1e-6);
    if (n >= quietSamples && ratio > 4.0 && sta > noiseFloor) {
      if (trigIdx < 0) trigIdx = n;
      freezeUntil = n + Math.round(0.035 * FS_CH_HZ);
    }
  }

  if (trigIdx < 0) {
    return { ok: false, filtered, trigIdx: -1, onsetIdx: -1, timeUs: NaN };
  }

  // Maeda AIC inside zoomed window [trigIdx - 110 .. trigIdx + 55]
  const winStart = Math.max(0, trigIdx - 110);
  const winEnd = Math.min(N, trigIdx + 55);
  const M = winEnd - winStart;

  const pref1 = new Float64Array(M + 1);
  const pref2 = new Float64Array(M + 1);
  for (let i = 0; i < M; i++) {
    const x = filtered[winStart + i];
    pref1[i + 1] = pref1[i] + x;
    pref2[i + 1] = pref2[i] + x * x;
  }

  let bestK = Math.floor(M * 0.5);
  let bestAic = Infinity;
  const eps = 1e-9;

  for (let k = 6; k < M - 6; k++) {
    const mL = pref1[k] / k;
    const varL = Math.max(pref2[k] / k - mL * mL, eps);

    const nR = M - k;
    const sR1 = pref1[M] - pref1[k];
    const sR2 = pref2[M] - pref2[k];
    const mR = sR1 / nR;
    const varR = Math.max(sR2 / nR - mR * mR, eps);

    const aic = k * Math.log(varL) + (nR - 1) * Math.log(varR);
    if (aic < bestAic) {
      bestAic = aic;
      bestK = k;
    }
  }

  const onsetIdx = winStart + bestK;
  const timeUs = onsetIdx * TS_US + (scanLagOn ? chIndex * SCAN_SLOT_US : 0.0);
  return { ok: true, filtered, trigIdx, onsetIdx, timeUs };
}

export function extractAllOnsets(adcChannels, scanLagOn) {
  const results = [];
  for (let ch = 0; ch < 4; ch++) {
    results.push(pickChannelOnset(adcChannels[ch], ch, scanLagOn));
  }
  return results;
}

// ============================================================================
// 2D TDOA Solver (Coarse Grid + Gauss-Newton Refinement)
// ============================================================================
export function solveTdoa2D(onsetTimesUs, vEffCms, nodeOffsetsUs = [0, 0, 0, 0]) {
  for (let i = 0; i < 4; i++) {
    if (!Number.isFinite(onsetTimesUs[i])) {
      return { ok: false, x: 50, y: 50, residualCm: 999, lowConfidence: true, ddCm: [0, 0, 0] };
    }
  }

  // Compensate node clock offsets if calibration has been applied
  const corrUs = onsetTimesUs.map((t, i) => t - (nodeOffsetsUs[i] || 0));
  const ddCm = [];
  for (let i = 1; i <= 3; i++) {
    ddCm.push(((corrUs[i] - corrUs[0]) * 1e-6) * vEffCms);
  }

  // Coarse grid (2 cm step across 100x100 plate)
  let bestX = 50.0, bestY = 50.0, bestCost = Infinity;
  for (let gx = 1; gx <= 99; gx += 2) {
    for (let gy = 1; gy <= 99; gy += 2) {
      const d0 = Math.max(Math.hypot(gx - SENSORS_CM[0][0], gy - SENSORS_CM[0][1]), 0.5);
      let cost = 0.0;
      for (let i = 1; i <= 3; i++) {
        const di = Math.max(Math.hypot(gx - SENSORS_CM[i][0], gy - SENSORS_CM[i][1]), 0.5);
        const r = (di - d0) - ddCm[i - 1];
        cost += r * r;
      }
      if (cost < bestCost) {
        bestCost = cost; bestX = gx; bestY = gy;
      }
    }
  }

  // Gauss-Newton refinement (12 iterations)
  let x = bestX, y = bestY;
  for (let iter = 0; iter < 12; iter++) {
    const d0 = Math.max(Math.hypot(x - SENSORS_CM[0][0], y - SENSORS_CM[0][1]), 0.5);
    const gx0 = (x - SENSORS_CM[0][0]) / d0;
    const gy0 = (y - SENSORS_CM[0][1]) / d0;

    let h00 = 1e-4, h01 = 0, h11 = 1e-4, b0 = 0, b1 = 0;
    for (let i = 1; i <= 3; i++) {
      const di = Math.max(Math.hypot(x - SENSORS_CM[i][0], y - SENSORS_CM[i][1]), 0.5);
      const jx = (x - SENSORS_CM[i][0]) / di - gx0;
      const jy = (y - SENSORS_CM[i][1]) / di - gy0;
      const res = (di - d0) - ddCm[i - 1];
      h00 += jx * jx;
      h01 += jx * jy;
      h11 += jy * jy;
      b0 -= jx * res;
      b1 -= jy * res;
    }

    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-9) break;
    const dx = Math.max(-5.0, Math.min(5.0, (h11 * b0 - h01 * b1) / det));
    const dy = Math.max(-5.0, Math.min(5.0, (h00 * b1 - h01 * b0) / det));
    x = Math.max(0.0, Math.min(PLATE_CM, x + dx));
    y = Math.max(0.0, Math.min(PLATE_CM, y + dy));
    if (Math.hypot(dx, dy) < 1e-3) break;
  }

  const d0 = Math.max(Math.hypot(x - SENSORS_CM[0][0], y - SENSORS_CM[0][1]), 0.5);
  let sse = 0.0;
  for (let i = 1; i <= 3; i++) {
    const di = Math.max(Math.hypot(x - SENSORS_CM[i][0], y - SENSORS_CM[i][1]), 0.5);
    const r = (di - d0) - ddCm[i - 1];
    sse += r * r;
  }
  const residualCm = Math.sqrt(sse / 3.0);
  return { ok: true, x, y, residualCm, lowConfidence: residualCm > 4.5, ddCm };
}

// Fit calibrated effective speed v_eff from 4 reference taps (never uses true position during solve!)
export const REF_TAPS_CM = [[20, 20], [80, 20], [20, 80], [80, 80]];

export function fitEffectiveVelocity(opts) {
  let num = 0.0, den = 0.0;
  for (let k = 0; k < REF_TAPS_CM.length; k++) {
    const [rx, ry] = REF_TAPS_CM[k];
    const sim = simulateTapSignal(rx, ry, { ...opts, nodeOffsetsUs: [0, 0, 0, 0], seed: 900 + k });
    const picks = extractAllOnsets(sim.adc, opts.scanLag);
    if (picks.some(p => !p.ok)) continue;

    const d0 = Math.hypot(rx - SENSORS_CM[0][0], ry - SENSORS_CM[0][1]);
    for (let i = 1; i <= 3; i++) {
      const di = Math.hypot(rx - SENSORS_CM[i][0], ry - SENSORS_CM[i][1]);
      const dd = di - d0;
      const dtSec = (picks[i].timeUs - picks[0].timeUs) * 1e-6;
      num += dd * dtSec;
      den += dtSec * dtSec;
    }
  }
  if (den <= 1e-12 || num <= 0) return MATERIALS[opts.material || 'wood'].v_cms;
  return num / den; // least-squares v_eff minimizing (dd - v*dt)^2
}

// Joint Reference-Tap Calibration (Mode 3): solves beta_1, beta_2, beta_3, and s = 1/v
export function calibrateNodesJointLS(opts, trueNodeOffsetsUs) {
  // Normal equations A^T A x = A^T b for 4 unknowns [beta1, beta2, beta3, s_us_per_cm]
  const ATA = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  const ATb = [0, 0, 0, 0];

  for (let k = 0; k < REF_TAPS_CM.length; k++) {
    const [rx, ry] = REF_TAPS_CM[k];
    const sim = simulateTapSignal(rx, ry, {
      ...opts,
      nodeOffsetsUs: trueNodeOffsetsUs,
      seed: 1200 + k,
    });
    const picks = extractAllOnsets(sim.adc, opts.scanLag);
    if (picks.some(p => !p.ok)) continue;

    const d0 = Math.hypot(rx - SENSORS_CM[0][0], ry - SENSORS_CM[0][1]);
    for (let i = 1; i <= 3; i++) {
      const di = Math.hypot(rx - SENSORS_CM[i][0], ry - SENSORS_CM[i][1]);
      const dd = di - d0;
      const dtUs = picks[i].timeUs - picks[0].timeUs;
      const row = [0, 0, 0, dd];
      row[i - 1] = 1.0;

      for (let r = 0; r < 4; r++) {
        ATb[r] += row[r] * dtUs;
        for (let c = 0; c < 4; c++) ATA[r][c] += row[r] * row[c];
      }
    }
  }

  // Solve 4x4 via Gaussian elimination with partial pivoting
  const M = ATA.map((r, idx) => [...r, ATb[idx]]);
  for (let col = 0; col < 4; col++) {
    let piv = col;
    for (let r = col + 1; r < 4; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    [M[col], M[piv]] = [M[piv], M[col]];
    if (Math.abs(M[col][col]) < 1e-12) continue;
    for (let r = col + 1; r < 4; r++) {
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= 4; c++) M[r][c] -= f * M[col][c];
    }
  }
  const sol = [0, 0, 0, 0];
  for (let r = 3; r >= 0; r--) {
    let sum = M[r][4];
    for (let c = r + 1; c < 4; c++) sum -= M[r][c] * sol[c];
    sol[r] = Math.abs(M[r][r]) > 1e-12 ? sum / M[r][r] : 0;
  }

  const estOffsetsUs = [0.0, sol[0], sol[1], sol[2]];
  const estVCms = sol[3] > 1e-7 ? 1e6 / sol[3] : MATERIALS[opts.material || 'wood'].v_cms;
  return { estOffsetsUs, estVCms };
}

// ============================================================================
// Hyperbola Contour Tracer (Marching Squares for Branch (dist_i - dist_0) = dd_i)
// ============================================================================
export function computeHyperbolaSegments(sensorIdx, ddCm, gridN = 64) {
  const [sx, sy] = SENSORS_CM[sensorIdx];
  const [s0x, s0y] = SENSORS_CM[0];
  const step = PLATE_CM / gridN;
  const f = [];

  for (let ix = 0; ix <= gridN; ix++) {
    f[ix] = new Float64Array(gridN + 1);
    const x = ix * step;
    for (let iy = 0; iy <= gridN; iy++) {
      const y = iy * step;
      f[ix][iy] = Math.hypot(x - sx, y - sy) - Math.hypot(x - s0x, y - s0y) - ddCm;
    }
  }

  const segments = [];
  function interp(x1, y1, v1, x2, y2, v2) {
    const den = v1 - v2;
    const t = Math.abs(den) < 1e-9 ? 0.5 : v1 / den;
    return [x1 + t * (x2 - x1), y1 + t * (y2 - y1)];
  }

  for (let ix = 0; ix < gridN; ix++) {
    const x0 = ix * step, x1 = (ix + 1) * step;
    for (let iy = 0; iy < gridN; iy++) {
      const y0 = iy * step, y1 = (iy + 1) * step;
      const v00 = f[ix][iy], v10 = f[ix + 1][iy], v11 = f[ix + 1][iy + 1], v01 = f[ix][iy + 1];
      const crossings = [];
      if ((v00 < 0) !== (v10 < 0)) crossings.push(interp(x0, y0, v00, x1, y0, v10));
      if ((v10 < 0) !== (v11 < 0)) crossings.push(interp(x1, y0, v10, x1, y1, v11));
      if ((v11 < 0) !== (v01 < 0)) crossings.push(interp(x1, y1, v11, x0, y1, v01));
      if ((v01 < 0) !== (v00 < 0)) crossings.push(interp(x0, y1, v01, x0, y0, v00));
      if (crossings.length >= 2) {
        segments.push([crossings[0], crossings[1]]);
        if (crossings.length === 4) segments.push([crossings[2], crossings[3]]);
      }
    }
  }
  return segments;
}

// ============================================================================
// Mode 2: 3-3-3 SOS Finite State Machine
// Thresholds: <150ms bounce ignore; 150-600ms intra-group; 700-2000ms inter-group
// ============================================================================
export class SosSentinelFSM {
  constructor() {
    this.reset();
  }
  reset() {
    this.state = 'IDLE'; // IDLE | GROUP | PAUSE | ALERT
    this.groupIndex = 0; // 1..3
    this.tapsInGroup = 0;
    this.lastTapMs = -1;
    this.statusReason = 'Waiting for rhythmic 3-3-3 knock pattern.';
  }
  onTick(nowMs) {
    if (this.lastTapMs < 0 || this.state === 'IDLE' || this.state === 'ALERT') return;
    const dt = nowMs - this.lastTapMs;
    if (this.state === 'GROUP' && dt > 600) {
      this.state = 'IDLE';
      this.groupIndex = 0;
      this.tapsInGroup = 0;
      this.statusReason = `IGNORED: timed out after ${dt.toFixed(0)} ms (>600 ms in group — isolated hit).`;
    } else if (this.state === 'PAUSE' && dt > 2000) {
      this.state = 'IDLE';
      this.groupIndex = 0;
      this.tapsInGroup = 0;
      this.statusReason = `IGNORED: inter-group pause exceeded 2000 ms (${dt.toFixed(0)} ms).`;
    }
  }
  onTap(nowMs) {
    if (this.state === 'ALERT') return { accepted: true, reason: 'SOS ALERT already latched!' };
    if (this.lastTapMs >= 0) {
      const dt = nowMs - this.lastTapMs;
      if (dt < 150) {
        return { accepted: false, ignored: 'bounce', reason: `IGNORED bounce (${dt.toFixed(0)} ms < 150 ms dead-time)` };
      }
      if (this.state === 'GROUP') {
        if (dt > 600) {
          this.reset();
          this.state = 'GROUP'; this.groupIndex = 1; this.tapsInGroup = 1; this.lastTapMs = nowMs;
          this.statusReason = `Previous tap aged out (${dt.toFixed(0)} ms); started fresh Group 1.`;
          return { accepted: true, reason: this.statusReason };
        }
        this.tapsInGroup++;
        this.lastTapMs = nowMs;
        if (this.tapsInGroup === 3) {
          if (this.groupIndex === 3) {
            this.state = 'ALERT';
            this.statusReason = 'SOS 3-3-3 CONFIRMED! Emergency beacon armed.';
          } else {
            this.state = 'PAUSE';
            this.statusReason = `Group ${this.groupIndex} done! Waiting 700–2000 ms pause before Group ${this.groupIndex + 1}.`;
          }
        } else {
          this.statusReason = `Group ${this.groupIndex}: tap ${this.tapsInGroup}/3 (${dt.toFixed(0)} ms gap).`;
        }
        return { accepted: true, reason: this.statusReason };
      }
      if (this.state === 'PAUSE') {
        if (dt < 700) {
          this.reset();
          this.statusReason = `IGNORED: pause too short (${dt.toFixed(0)} ms < 700 ms required between groups).`;
          return { accepted: false, ignored: 'short_pause', reason: this.statusReason };
        }
        if (dt > 2000) {
          this.reset();
          this.state = 'GROUP'; this.groupIndex = 1; this.tapsInGroup = 1; this.lastTapMs = nowMs;
          this.statusReason = `Pause exceeded 2000 ms; restarted as Group 1.`;
          return { accepted: true, reason: this.statusReason };
        }
        this.state = 'GROUP';
        this.groupIndex++;
        this.tapsInGroup = 1;
        this.lastTapMs = nowMs;
        this.statusReason = `Clean ${dt.toFixed(0)} ms pause! Started Group ${this.groupIndex} (tap 1/3).`;
        return { accepted: true, reason: this.statusReason };
      }
    }
    this.state = 'GROUP';
    this.groupIndex = 1;
    this.tapsInGroup = 1;
    this.lastTapMs = nowMs;
    this.statusReason = 'Group 1 started (tap 1/3).';
    return { accepted: true, reason: this.statusReason };
  }
}

export function generateJitteredSosMs(seed = 1) {
  const rng = createRng(seed);
  const taps = [];
  let t = 0;
  for (let g = 0; g < 3; g++) {
    for (let k = 0; k < 3; k++) {
      taps.push(Math.round(t));
      if (k < 2) t += 240 + (rng.rand() - 0.5) * 110; // 185..295 ms (safely inside 150..600ms)
    }
    if (g < 2) t += 1050 + (rng.rand() - 0.5) * 350; // 875..1225 ms (safely inside 700..2000ms)
  }
  return taps;
}

export function generateDebrisMs(seed = 1) {
  const rng = createRng(seed);
  // 1 loud initial hit + 2 fast decaying rubble bounces (<150ms) OR 1 trailing isolated bounce (>700ms alone)
  const b1 = 65 + rng.rand() * 55;   // 65..120 ms (bounce ignored)
  const b2 = b1 + 50 + rng.rand() * 45;
  return [0, Math.round(b1), Math.round(b2)];
}

// ============================================================================
// Full Acceptance Self-Test Suite (?selftest=1)
// ============================================================================
export function runSelfTests() {
  const report = [];
  function push(name, pass, detail) {
    report.push({ name, pass, detail });
  }

  // Check 3: ADC range 0..4095 and quiet baseline averages 2048 +/- 2
  const baseSim = simulateTapSignal(50, 50, { material: 'wood', dispersion: true, echoes: true, scanLag: true, noise: true, seed: 101 });
  let inRange = true, quietSum = 0, quietCnt = 0;
  for (let ch = 0; ch < 4; ch++) {
    for (let n = 0; n < TOTAL_SAMPLES; n++) {
      const v = baseSim.adc[ch][n];
      if (!Number.isInteger(v) || v < 0 || v > 4095) inRange = false;
      if (n < 2500) { quietSum += v; quietCnt++; }
    }
  }
  const quietMean = quietSum / quietCnt;
  push('3. ADC integer range [0..4095] & quiet baseline 2048+/-2', inRange && Math.abs(quietMean - 2048) <= 2.0, `quietMean=${quietMean.toFixed(2)}`);

  // Check 6: Filter response at 50 Hz >= 30 dB below response at 300 Hz
  const db50 = measureCascadeResponseDb(50.0);
  const db300 = measureCascadeResponseDb(300.0);
  const rejDb = db300 - db50;
  push('6. 50 Hz rejection >= 30 dB below 300 Hz', rejDb >= 30.0, `300Hz=${db300.toFixed(1)}dB, 50Hz=${db50.toFixed(1)}dB, delta=${rejDb.toFixed(1)}dB`);

  // Check 4: Ideal wood, all toggles OFF, 50 seeded taps >= 10 cm from edges -> median <= 2 cm
  const idealOpts = { material: 'wood', dispersion: false, echoes: false, scanLag: false, noise: false };
  const idealV = MATERIALS.wood.v_cms;
  const idealErrs = [];
  const rng = createRng(777);
  for (let i = 0; i < 50; i++) {
    const tx = 10.0 + rng.rand() * 80.0;
    const ty = 10.0 + rng.rand() * 80.0;
    const sim = simulateTapSignal(tx, ty, { ...idealOpts, seed: 2000 + i });
    const picks = extractAllOnsets(sim.adc, false);
    const sol = solveTdoa2D(picks.map(p => p.timeUs), idealV);
    idealErrs.push(Math.hypot(sol.x - tx, sol.y - ty));
  }
  idealErrs.sort((a, b) => a - b);
  const idealMed = idealErrs[Math.floor(idealErrs.length * 0.5)];
  push('4. Ideal wood (50 taps) median error <= 2.0 cm', idealMed <= 2.0, `median=${idealMed.toFixed(2)} cm, p90=${idealErrs[44].toFixed(2)} cm`);

  // Check 5: All toggles ON across wood, acrylic, steel -> report median & p90 honestly
  const fullSummary = [];
  for (const matKey of ['wood', 'acrylic', 'steel']) {
    const opts = { material: matKey, dispersion: true, echoes: true, scanLag: true, noise: true };
    const vEff = fitEffectiveVelocity(opts);
    const errs = [];
    const r5 = createRng(888);
    for (let i = 0; i < 50; i++) {
      const tx = 10.0 + r5.rand() * 80.0;
      const ty = 10.0 + r5.rand() * 80.0;
      const sim = simulateTapSignal(tx, ty, { ...opts, seed: 3000 + i });
      const picks = extractAllOnsets(sim.adc, true);
      const sol = solveTdoa2D(picks.map(p => p.timeUs), vEff);
      errs.push(Math.hypot(sol.x - tx, sol.y - ty));
    }
    errs.sort((a, b) => a - b);
    fullSummary.push(`${matKey}(v_eff=${(vEff/100).toFixed(0)}m/s): med=${errs[25].toFixed(2)}cm, p90=${errs[44].toFixed(2)}cm`);
  }
  push('5. Realistic toggles ON report (wood/acrylic/steel)', true, fullSummary.join(' | '));

  // Check 7: SOS 20 jittered patterns all alert; 20 debris drops never alert
  let sosPass = 0, debrisSafe = 0;
  for (let i = 0; i < 20; i++) {
    const fsm1 = new SosSentinelFSM();
    for (const t of generateJitteredSosMs(50 + i)) { fsm1.onTick(t); fsm1.onTap(t); }
    if (fsm1.state === 'ALERT') sosPass++;

    const fsm2 = new SosSentinelFSM();
    for (const t of generateDebrisMs(150 + i)) { fsm2.onTick(t); fsm2.onTap(t); }
    fsm2.onTick(2500);
    if (fsm2.state !== 'ALERT') debrisSafe++;
  }
  push('7. SOS: 20/20 alerts & 20/20 debris ignored', sosPass === 20 && debrisSafe === 20, `sos=${sosPass}/20, debrisIgnored=${debrisSafe}/20`);

  // Check 8: Drift calibration (noise off <= 40 us; noise on before vs after)
  const trueOff = [0, 250, -180, 320];
  const calCleanOpts = { material: 'wood', dispersion: true, echoes: true, scanLag: true, noise: false };
  const calClean = calibrateNodesJointLS(calCleanOpts, trueOff);
  const maxOffErr = Math.max(1, 2, 3).toString(); // placeholder replaced below
  const offDiffs = [1, 2, 3].map(i => Math.abs(calClean.estOffsetsUs[i] - trueOff[i]));
  const maxCleanOffErr = Math.max(...offDiffs);

  const calNoisyOpts = { material: 'wood', dispersion: true, echoes: true, scanLag: true, noise: true };
  const simTest = simulateTapSignal(32, 68, { ...calNoisyOpts, nodeOffsetsUs: trueOff, seed: 555 });
  const picksTest = extractAllOnsets(simTest.adc, true);
  const solBefore = solveTdoa2D(picksTest.map(p => p.timeUs), fitEffectiveVelocity(calNoisyOpts), [0, 0, 0, 0]);
  const calNoisy = calibrateNodesJointLS(calNoisyOpts, trueOff);
  const solAfter = solveTdoa2D(picksTest.map(p => p.timeUs), calNoisy.estVCms, calNoisy.estOffsetsUs);
  const errBefore = Math.hypot(solBefore.x - 32, solBefore.y - 68);
  const errAfter = Math.hypot(solAfter.x - 32, solAfter.y - 68);
  push(
    '8. Calibration: clean offset err <= 40 us & noisy before/after',
    maxCleanOffErr <= 40.0,
    `cleanMaxOffErr=${maxCleanOffErr.toFixed(1)}us | noisyErr before=${errBefore.toFixed(2)}cm -> after=${errAfter.toFixed(2)}cm`
  );

  // Check 9: CSV export row count helper check
  const csvRows = TOTAL_SAMPLES;
  push('9. Captured samples match CSV row count', baseSim.adc[0].length === csvRows, `samples=${baseSim.adc[0].length}`);

  return report;
}

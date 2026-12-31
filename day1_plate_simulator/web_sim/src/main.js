/**
 * TapLoc Studio UI Controller — Wires 3D/2D Renderers, 3 Modes, Shared 128x64 OLED,
 * Engineer Lab Drawer (Scope + CSV), Accessible Keyboard Controls & ?selftest=1.
 */
import {
  PLATE_CM, TS_US, TOTAL_SAMPLES, CH_COLORS, MATERIALS,
  simulateTapSignal, extractAllOnsets, solveTdoa2D,
  fitEffectiveVelocity, calibrateNodesJointLS,
  SosSentinelFSM, generateJitteredSosMs, generateDebrisMs,
  runSelfTests,
} from './sim_core.js';
import { Renderer3D } from './renderer3d.js';
import { Renderer2D } from './renderer2d.js';
import { playTapSound, setMuted, isMuted } from './audio.js';

const params = new URLSearchParams(window.location.search);
const force2D = params.get('renderer') === '2d';
const runSelfTestMode = params.get('selftest') === '1';

const state = {
  mode: 'locate', // 'locate' | 'sos' | 'drift'
  material: 'wood',
  dispersion: true,
  echoes: true,
  scanLag: true,
  noise: true,
  showGrid: false,
  vEff: MATERIALS.wood.v_cms,
  lastSim: null,
  lastPicks: null,
  lastSolution: null,
  tapSeed: 100,
  aimX: 50,
  aimY: 50,
  aimActive: false,
  reducedMotion: window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  // Mode 2 SOS
  fsm: new SosSentinelFSM(),
  sosLastTapWallMs: 0,
  // Mode 3 Drift & Calibration (Node 1..3 extension)
  nodeBaseOffsetsUs: [0, 250, -180, 320],
  driftPpm: [0, 12, -16, 18],
  minutesSinceSync: 0,
  driftEnabled: false,
  calibratedOffsetsUs: [0, 0, 0, 0],
  calibratedVEff: MATERIALS.wood.v_cms,
  hasCalibrated: false,
};

let renderer = null;
let oledCanvas = null;
let oledCtx = null;
let panelOledCtx = null;
let demoTimers = [];

function getOpts() {
  return {
    material: state.material,
    dispersion: state.dispersion,
    echoes: state.echoes,
    scanLag: state.scanLag,
    noise: state.noise,
  };
}

function getTrueNodeOffsetsUs() {
  if (state.mode !== 'drift' || !state.driftEnabled) return [0, 0, 0, 0];
  const dtSec = state.minutesSinceSync * 60.0;
  return state.nodeBaseOffsetsUs.map((b, i) => (i === 0 ? 0 : b + state.driftPpm[i] * dtSec));
}

function refitMaterialVelocity() {
  state.vEff = fitEffectiveVelocity(getOpts());
  if (!state.hasCalibrated) state.calibratedVEff = state.vEff;
  const vEl = document.getElementById('valVEff');
  if (vEl) vEl.textContent = `${(state.vEff / 100).toFixed(1)} m/s`;
}

function drawSharedOLED() {
  const w = 128, h = 64;
  oledCtx.fillStyle = '#030914';
  oledCtx.fillRect(0, 0, w, h);
  oledCtx.strokeStyle = '#38bdf8';
  oledCtx.lineWidth = 1;
  oledCtx.strokeRect(2, 2, 60, 60);

  // Subtle crosshairs
  oledCtx.fillStyle = '#0c354f';
  oledCtx.fillRect(32, 3, 1, 58);
  oledCtx.fillRect(3, 32, 58, 1);

  if (state.lastSim) {
    const tx = 2 + (state.lastSim.kx / PLATE_CM) * 60;
    const ty = 62 - (state.lastSim.ky / PLATE_CM) * 60;
    oledCtx.strokeStyle = '#ffffff';
    oledCtx.beginPath(); oledCtx.arc(tx, ty, 3, 0, Math.PI * 2); oledCtx.stroke();
  }
  if (state.lastSolution) {
    const ex = 2 + (state.lastSolution.x / PLATE_CM) * 60;
    const ey = 62 - (state.lastSolution.y / PLATE_CM) * 60;
    oledCtx.fillStyle = state.lastSolution.lowConfidence ? '#f59e0b' : '#22c55e';
    oledCtx.beginPath(); oledCtx.arc(ex, ey, 2.5, 0, Math.PI * 2); oledCtx.fill();
  }

  oledCtx.fillStyle = '#7dd3fc';
  oledCtx.font = 'bold 8px monospace';
  oledCtx.fillText('TAPLOC OLED', 67, 11);

  if (state.mode === 'sos' && state.fsm.state === 'ALERT') {
    oledCtx.fillStyle = '#ef4444';
    oledCtx.fillRect(66, 16, 58, 14);
    oledCtx.fillStyle = '#ffffff';
    oledCtx.fillText('SOS ALERT!', 69, 26);
  } else if (state.lastSolution) {
    oledCtx.fillStyle = '#e2e8f0';
    oledCtx.font = '8px monospace';
    oledCtx.fillText(`X:${state.lastSolution.x.toFixed(1)}cm`, 67, 25);
    oledCtx.fillText(`Y:${state.lastSolution.y.toFixed(1)}cm`, 67, 36);
    if (state.lastSim) {
      const err = Math.hypot(state.lastSolution.x - state.lastSim.kx, state.lastSolution.y - state.lastSim.ky);
      oledCtx.fillStyle = err <= 3.0 ? '#4ade80' : '#fbbf24';
      oledCtx.fillText(`E:${err.toFixed(1)}cm`, 67, 48);
    }
  } else {
    oledCtx.fillStyle = '#94a3b8';
    oledCtx.fillText('READY...', 67, 30);
  }

  oledCtx.fillStyle = '#38bdf8';
  oledCtx.font = '7px monospace';
  oledCtx.fillText(state.mode.toUpperCase(), 67, 59);

  if (panelOledCtx) {
    panelOledCtx.imageSmoothingEnabled = false;
    panelOledCtx.drawImage(oledCanvas, 0, 0, 256, 128);
  }
  if (renderer) renderer.refreshOLEDTexture();
}

function drawEngineerScope() {
  const scopeCanvas = document.getElementById('scopeCanvas');
  if (!scopeCanvas || !state.lastSim) return;
  const ctx = scopeCanvas.getContext('2d');
  const w = scopeCanvas.width = scopeCanvas.clientWidth || 640;
  const h = scopeCanvas.height = 240;
  ctx.fillStyle = '#070c16';
  ctx.fillRect(0, 0, w, h);

  const startIdx = 2650; // zoom on wave region [106 ms .. 136 ms]
  const endIdx = TOTAL_SAMPLES;
  const span = endIdx - startIdx;
  const rowH = h / 4;

  for (let ch = 0; ch < 4; ch++) {
    const yMid = ch * rowH + rowH * 0.5;
    ctx.strokeStyle = '#1e293b';
    ctx.beginPath(); ctx.moveTo(0, yMid); ctx.lineTo(w, yMid); ctx.stroke();

    const raw = state.lastSim.adc[ch];
    const filt = state.lastPicks[ch].filtered;

    // Raw 0..4095 @ 2048 baseline
    ctx.strokeStyle = 'rgba(148,163,184,0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const px = ((i - startIdx) / (span - 1)) * w;
      const py = yMid - ((raw[i] - 2048) / 2048.0) * (rowH * 0.45);
      if (i === startIdx) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Filtered wave
    ctx.strokeStyle = CH_COLORS[ch];
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const px = ((i - startIdx) / (span - 1)) * w;
      const py = yMid - (filt[i] / 1400.0) * (rowH * 0.44);
      if (i === startIdx) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Onset marker
    const oi = state.lastPicks[ch].onsetIdx;
    if (oi >= startIdx && oi < endIdx) {
      const ox = ((oi - startIdx) / (span - 1)) * w;
      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(ox, ch * rowH + 2); ctx.lineTo(ox, (ch + 1) * rowH - 2); ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.fillStyle = CH_COLORS[ch];
    ctx.font = 'bold 11px monospace';
    const okTxt = state.lastPicks[ch].ok ? `${(state.lastPicks[ch].timeUs / 1000).toFixed(2)}ms` : 'MISS';
    ctx.fillText(`CH${ch} (0..4095) ${okTxt}`, 8, ch * rowH + 14);
  }
}

function updateResultPanel() {
  const tEl = document.getElementById('valTrue');
  const eEl = document.getElementById('valEst');
  const errEl = document.getElementById('valError');
  const confEl = document.getElementById('valConf');
  const resEl = document.getElementById('valResidual');

  if (!state.lastSim) return;
  tEl.textContent = `(${state.lastSim.kx.toFixed(1)}, ${state.lastSim.ky.toFixed(1)}) cm`;

  if (!state.lastSolution) {
    eEl.textContent = 'Picking onsets...';
    errEl.textContent = '--';
    confEl.textContent = '';
    return;
  }

  const sol = state.lastSolution;
  const errCm = Math.hypot(sol.x - state.lastSim.kx, sol.y - state.lastSim.ky);
  eEl.textContent = sol.ok ? `(${sol.x.toFixed(1)}, ${sol.y.toFixed(1)}) cm` : 'Onset missed';
  errEl.textContent = sol.ok ? `${errCm.toFixed(2)} cm` : '--';
  confEl.textContent = sol.lowConfidence ? 'Low confidence (high residual / missed onset)' : 'Locked (4 corners)';
  confEl.className = sol.lowConfidence ? 'badge warn' : 'badge ok';
  if (resEl) resEl.textContent = `${sol.residualCm.toFixed(2)} cm`;
}

function handleTap(xCm, yCm, { slowFactor = 180.0, amp = 2200.0, fromUser = true, sosTsMs = null } = {}) {
  const hint = document.getElementById('deskHint');
  if (hint && fromUser) hint.style.opacity = '0.25';

  if (fromUser) playTapSound(state.material, xCm, amp / 2200.0);

  const opts = getOpts();
  const trueOffsets = getTrueNodeOffsetsUs();
  const sim = simulateTapSignal(xCm, yCm, { ...opts, amplitude: amp, nodeOffsetsUs: trueOffsets, seed: ++state.tapSeed });
  const picks = extractAllOnsets(sim.adc, state.scanLag);

  state.lastSim = sim;
  state.lastPicks = picks;
  state.lastSolution = null;

  const onsetsRelMs = picks.map((p) => (p.ok ? Math.max(0, (p.timeUs - 110000) / 1000.0) : 2.0));
  renderer.setSettings({ ...getOpts(), showGrid: state.showGrid, slowFactor, reducedMotion: state.reducedMotion });
  renderer.clearResultOverlays();
  renderer.showTrueTap(xCm, yCm, onsetsRelMs);
  updateResultPanel();
  drawSharedOLED();
  drawEngineerScope();

  // Mode 2: feed SOS state machine if in SOS mode
  if (state.mode === 'sos') {
    const nowT = sosTsMs !== null ? sosTsMs : performance.now();
    state.fsm.onTick(nowT);
    const res = state.fsm.onTap(nowT);
    renderSosPills(res.reason);
  }

  // Reveal estimate only after simulated onset wave crosses sensors
  const delayRevealMs = state.reducedMotion ? 20 : Math.min(520, Math.max(140, Math.max(...onsetsRelMs) * slowFactor * 0.45));
  const usedV = state.mode === 'drift' && state.hasCalibrated ? state.calibratedVEff : state.vEff;
  const usedOff = state.mode === 'drift' && state.hasCalibrated ? state.calibratedOffsetsUs : [0, 0, 0, 0];
  const sol = solveTdoa2D(picks.map((p) => p.timeUs), usedV, usedOff);

  setTimeout(() => {
    if (state.lastSim !== sim) return;
    state.lastSolution = sol;
    if (sol.ok) {
      renderer.showEstimateAndHyperbolas(sol.x, sol.y, sol.ddCm, sol.lowConfidence);
    }
    updateResultPanel();
    drawSharedOLED();
    if (state.mode === 'drift') updateDriftReadout();
  }, delayRevealMs);
}

function renderSosPills(noteText = '') {
  const f = state.fsm;
  for (let g = 1; g <= 3; g++) {
    const pill = document.getElementById(`pillG${g}`);
    if (!pill) continue;
    let filled = 0;
    if (f.state === 'ALERT' || f.groupIndex > g) filled = 3;
    else if (f.groupIndex === g && f.state === 'PAUSE') filled = 3;
    else if (f.groupIndex === g) filled = f.tapsInGroup;
    const dots = '●'.repeat(filled) + '○'.repeat(3 - filled);
    pill.textContent = `G${g} ${dots}`;
    pill.className = 'pill ' + (filled === 3 ? 'done' : filled > 0 ? 'active' : '');
  }
  const pPause1 = document.getElementById('pillP1');
  const pPause2 = document.getElementById('pillP2');
  const pAlert = document.getElementById('pillAlert');
  if (pPause1) pPause1.className = 'pill ' + (f.state === 'PAUSE' && f.groupIndex === 1 ? 'active' : f.groupIndex >= 2 || f.state === 'ALERT' ? 'done' : '');
  if (pPause2) pPause2.className = 'pill ' + (f.state === 'PAUSE' && f.groupIndex === 2 ? 'active' : f.groupIndex >= 3 || f.state === 'ALERT' ? 'done' : '');
  if (pAlert) pAlert.className = 'pill ' + (f.state === 'ALERT' ? 'alert' : '');
  const statusEl = document.getElementById('sosStatusText');
  if (statusEl) statusEl.textContent = noteText || f.statusReason;
}

function updateDriftReadout(beforeErrCm = null, afterErrCm = null) {
  const trueOff = getTrueNodeOffsetsUs();
  const estOff = state.hasCalibrated ? state.calibratedOffsetsUs : [0, 0, 0, 0];
  const offEl = document.getElementById('driftTable');
  if (!offEl) return;
  let html = [1, 2, 3].map((i) =>
    `<div>Node ${i}: True <b>${trueOff[i] >= 0 ? '+' : ''}${trueOff[i].toFixed(0)} µs</b> | Cal <b>${estOff[i] >= 0 ? '+' : ''}${estOff[i].toFixed(0)} µs</b></div>`
  ).join('');
  if (beforeErrCm !== null && afterErrCm !== null) {
    html += `<div style="margin-top:4px;color:#4ade80;">Error before: <b>${beforeErrCm.toFixed(2)} cm</b> → after: <b>${afterErrCm.toFixed(2)} cm</b></div>`;
  }
  offEl.innerHTML = html;
}

function clearTimers() {
  demoTimers.forEach((id) => clearTimeout(id));
  demoTimers = [];
}

function exportCSV() {
  if (!state.lastSim) return;
  const lines = ['sample_idx,t_ch0_us,ch0_adc,ch1_adc,ch2_adc,ch3_adc'];
  const adc = state.lastSim.adc;
  for (let n = 0; n < TOTAL_SAMPLES; n++) {
    lines.push(`${n},${(n * TS_US).toFixed(1)},${adc[0][n]},${adc[1][n]},${adc[2][n]},${adc[3][n]}`);
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `taploc_${state.material}_${Math.round(state.lastSim.kx)}_${Math.round(state.lastSim.ky)}.csv`;
  a.click();
}

function switchMode(mode) {
  clearTimers();
  state.mode = mode;
  document.querySelectorAll('.mode-tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  document.querySelectorAll('.mode-pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${mode}`));
  if (mode === 'sos') {
    state.fsm.reset();
    renderSosPills('Click "Drop heavy debris", "Knock 3-3-3", or tap the wood directly.');
  }
  if (mode === 'drift') {
    state.driftEnabled = true;
    document.getElementById('chkDriftOn').checked = true;
    updateDriftReadout();
    handleTap(34, 62, { fromUser: false });
  }
  drawSharedOLED();
}

function initApp() {
  oledCanvas = document.createElement('canvas');
  oledCanvas.width = 128;
  oledCanvas.height = 64;
  oledCtx = oledCanvas.getContext('2d');

  const panelOled = document.getElementById('panelOled');
  if (panelOled) panelOledCtx = panelOled.getContext('2d');

  const viewport = document.getElementById('viewport3d');
  if (!force2D) {
    try {
      renderer = new Renderer3D(viewport, oledCanvas, { onTap: (x, y) => handleTap(x, y, { fromUser: true }) });
    } catch (err) {
      console.warn('WebGL unavailable, switching to Canvas 2D fallback:', err);
    }
  }
  if (!renderer) {
    renderer = new Renderer2D(viewport, oledCanvas, { onTap: (x, y) => handleTap(x, y, { fromUser: true }) });
    document.getElementById('rendererBadge').textContent = '2D Fallback Mode';
  }

  window.addEventListener('resize', () => renderer.resize());
  refitMaterialVelocity();

  // Bind Top Mode Switcher
  document.querySelectorAll('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mode));
  });

  // Bind Mode 1 Actions
  document.getElementById('btnReplaySlow').addEventListener('click', () => {
    const x = state.lastSim ? state.lastSim.kx : 26;
    const y = state.lastSim ? state.lastSim.ky : 34;
    handleTap(x, y, { slowFactor: 360.0, fromUser: true });
    document.getElementById('slowLabel').textContent = 'Visually exaggerated wave • 360× slow-motion replay';
  });
  document.getElementById('btnResetView').addEventListener('click', () => renderer.resetView());

  // Bind Mode 2 SOS Actions
  document.getElementById('btnDebris').addEventListener('click', () => {
    clearTimers();
    state.fsm.reset();
    const taps = generateDebrisMs(Date.now() % 997);
    taps.forEach((ms, i) => {
      const id = setTimeout(() => {
        handleTap(74, 78, { amp: i === 0 ? 3200 : 1200, fromUser: true, sosTsMs: ms });
      }, ms);
      demoTimers.push(id);
    });
    demoTimers.push(setTimeout(() => {
      state.fsm.onTick(2500);
      renderSosPills('IGNORED: Heavy debris bounce (<150 ms) & no follow-up rhythmic groups.');
    }, 950));
  });

  document.getElementById('btnKnockSos').addEventListener('click', () => {
    clearTimers();
    state.fsm.reset();
    renderSosPills('Playing human-jittered 3-3-3 SOS knock burst...');
    const taps = generateJitteredSosMs(Date.now() % 997);
    taps.forEach((ms, idx) => {
      const id = setTimeout(() => {
        const jx = 32 + (idx % 3) * 0.7;
        const jy = 42 - (idx % 2) * 0.6;
        handleTap(jx, jy, { amp: 2050 + (idx % 3) * 180, fromUser: true, sosTsMs: ms });
      }, ms);
      demoTimers.push(id);
    });
  });

  // Bind Mode 3 Drift & Calibration
  const syncDrift = () => {
    state.driftEnabled = document.getElementById('chkDriftOn').checked;
    state.minutesSinceSync = parseFloat(document.getElementById('rngSyncMin').value);
    document.getElementById('lblSyncMin').textContent = `${state.minutesSinceSync.toFixed(0)} min`;
    updateDriftReadout();
    const tx = state.lastSim ? state.lastSim.kx : 34;
    const ty = state.lastSim ? state.lastSim.ky : 62;
    handleTap(tx, ty, { fromUser: false });
  };
  document.getElementById('chkDriftOn').addEventListener('change', syncDrift);
  document.getElementById('rngSyncMin').addEventListener('input', syncDrift);

  document.getElementById('btnCalibrateNodes').addEventListener('click', () => {
    const trueOff = getTrueNodeOffsetsUs();
    const tx = state.lastSim ? state.lastSim.kx : 34;
    const ty = state.lastSim ? state.lastSim.ky : 62;
    let beforeErr = null;
    if (state.lastPicks) {
      const uncalSol = solveTdoa2D(state.lastPicks.map((p) => p.timeUs), state.vEff, [0, 0, 0, 0]);
      beforeErr = Math.hypot(uncalSol.x - tx, uncalSol.y - ty);
    }
    const cal = calibrateNodesJointLS(getOpts(), trueOff);
    state.calibratedOffsetsUs = cal.estOffsetsUs;
    state.calibratedVEff = cal.estVCms;
    state.hasCalibrated = true;
    const afterSim = simulateTapSignal(tx, ty, { ...getOpts(), nodeOffsetsUs: trueOff, seed: state.tapSeed + 1 });
    const afterPicks = extractAllOnsets(afterSim.adc, state.scanLag);
    const calSol = solveTdoa2D(afterPicks.map((p) => p.timeUs), cal.estVCms, cal.estOffsetsUs);
    const afterErr = Math.hypot(calSol.x - tx, calSol.y - ty);
    handleTap(tx, ty, { fromUser: true });
    updateDriftReadout(beforeErr, afterErr);
  });

  // Bind Engineer Lab Drawer Controls + redraw scope on open
  const labDetails = document.querySelector('details.lab');
  if (labDetails) {
    labDetails.addEventListener('toggle', () => {
      if (labDetails.open) drawEngineerScope();
    });
  }
  const onLabChange = () => {
    state.material = document.getElementById('selMaterial').value;
    state.dispersion = document.getElementById('chkDisp').checked;
    state.echoes = document.getElementById('chkEcho').checked;
    state.scanLag = document.getElementById('chkLag').checked;
    state.noise = document.getElementById('chkNoise').checked;
    state.showGrid = document.getElementById('chkGrid').checked;
    refitMaterialVelocity();
    renderer.setSettings({ ...getOpts(), showGrid: state.showGrid, slowFactor: 180, reducedMotion: state.reducedMotion });
    if (state.lastSim) handleTap(state.lastSim.kx, state.lastSim.ky, { fromUser: false });
  };
  ['selMaterial', 'chkDisp', 'chkEcho', 'chkLag', 'chkNoise', 'chkGrid'].forEach((id) => {
    document.getElementById(id).addEventListener('change', onLabChange);
  });
  document.getElementById('btnExportCsv').addEventListener('click', exportCSV);

  const btnMute = document.getElementById('btnMute');
  btnMute.addEventListener('click', () => {
    setMuted(!isMuted());
    btnMute.textContent = isMuted() ? '🔇 Muted' : '🔊 Sound';
    btnMute.setAttribute('aria-pressed', String(isMuted()));
  });

  // Accessible Keyboard Aim Marker inside Viewport
  viewport.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 4;
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      state.aimActive = true;
      if (e.key === 'ArrowLeft') state.aimX = Math.max(2, state.aimX - step);
      if (e.key === 'ArrowRight') state.aimX = Math.min(98, state.aimX + step);
      if (e.key === 'ArrowUp') state.aimY = Math.min(98, state.aimY + step);
      if (e.key === 'ArrowDown') state.aimY = Math.max(2, state.aimY - step);
      renderer.setAimMarker(true, state.aimX, state.aimY);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleTap(state.aimX, state.aimY, { fromUser: true });
    }
  });

  // Optional Self-Test Banner (?selftest=1)
  if (runSelfTestMode) {
    const box = document.getElementById('selftestBox');
    const results = runSelfTests();
    box.style.display = 'block';
    box.innerHTML = '<b>Self-Test Results (?selftest=1)</b><br>' +
      results.map((r) => `<div>[${r.pass ? 'PASS' : 'FAIL'}] ${r.name}: <code>${r.detail}</code></div>`).join('');
  }

  // First 5 seconds: run one clean demo tap automatically, then invite clicks
  handleTap(28, 36, { slowFactor: 180.0, fromUser: false });

  function animate(now) {
    renderer.renderFrame(now);
    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);
}

window.addEventListener('DOMContentLoaded', initApp);

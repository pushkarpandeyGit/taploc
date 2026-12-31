/**
 * Canvas 2D Fallback Renderer (?renderer=2d or automatic when WebGL is unavailable).
 * Shares sim_core physics, channel colors, hyperbolas, markers, and tap coordinates.
 */
import { PLATE_CM, SENSORS_CM, CH_COLORS, MATERIALS, computeHyperbolaSegments, evalSourceBurst } from './sim_core.js';

export class Renderer2D {
  constructor(container, oledCanvas, callbacks) {
    this.container = container;
    this.oledCanvas = oledCanvas;
    this.callbacks = callbacks;

    this.canvas = document.createElement('canvas');
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    this.canvas.style.cursor = 'crosshair';
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    this.materialKey = 'wood';
    this.dispersion = true;
    this.echoes = true;
    this.showGrid = false;
    this.slowFactor = 180.0;
    this.reducedMotion = false;
    this.activeWaves = [];
    this.trueSpot = null;
    this.estSpot = null;
    this.lowConfidence = false;
    this.hyperbolas = [];
    this.aimSpot = { visible: false, x: 50, y: 50 };
    this.packetPulse = null;

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = (e.clientX - rect.left) * (this.canvas.width / rect.width);
      const py = (e.clientY - rect.top) * (this.canvas.height / rect.height);
      const box = this._plateBox();
      if (px >= box.x && px <= box.x + box.size && py >= box.y && py <= box.y + box.size) {
        const xCm = ((px - box.x) / box.size) * PLATE_CM;
        const yCm = (1.0 - (py - box.y) / box.size) * PLATE_CM;
        this.callbacks.onTap(xCm, yCm);
      }
    });
    this.resize();
  }

  _plateBox() {
    const w = this.canvas.width, h = this.canvas.height;
    const size = Math.min(w * 0.72, h * 0.80);
    return { x: Math.max(24, w * 0.08), y: (h - size) * 0.5, size };
  }

  _toPx(xCm, yCm) {
    const b = this._plateBox();
    return [b.x + (xCm / PLATE_CM) * b.size, b.y + (1.0 - yCm / PLATE_CM) * b.size];
  }

  resize() {
    this.canvas.width = Math.max(this.container.clientWidth, 320);
    this.canvas.height = Math.max(this.container.clientHeight, 320);
  }

  resetView() {}
  refreshOLEDTexture() {}

  setSettings({ material, dispersion, echoes, showGrid, slowFactor, reducedMotion }) {
    if (material) this.materialKey = material;
    this.dispersion = dispersion;
    this.echoes = echoes;
    this.showGrid = !!showGrid;
    this.slowFactor = slowFactor || 180.0;
    this.reducedMotion = !!reducedMotion;
  }

  setAimMarker(visible, xCm, yCm) {
    this.aimSpot = { visible, x: xCm, y: yCm };
  }

  showTrueTap(xCm, yCm, onsetsMs) {
    this.trueSpot = { x: xCm, y: yCm };
    this.activeWaves.push({ x: xCm, y: yCm, startMs: performance.now(), onsetsMs });
    if (this.activeWaves.length > 3) this.activeWaves.shift();
  }

  clearResultOverlays() {
    this.estSpot = null;
    this.hyperbolas = [];
  }

  showEstimateAndHyperbolas(estX, estY, ddCm, lowConfidence) {
    this.estSpot = { x: estX, y: estY };
    this.lowConfidence = lowConfidence;
    this.hyperbolas = [1, 2, 3].map((i) => ({
      color: CH_COLORS[i],
      segs: computeHyperbolaSegments(i, ddCm[i - 1], 56),
    }));
    this.packetPulse = { startMs: performance.now(), durMs: 420 };
  }

  renderFrame(nowMs) {
    const ctx = this.ctx;
    const w = this.canvas.width, h = this.canvas.height;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, '#59636E');
    grad.addColorStop(1, '#2B323B');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const b = this._plateBox();
    // Soft plate shadow + 4 cm bevel apron look
    ctx.fillStyle = 'rgba(0,0,0,0.34)';
    ctx.fillRect(b.x + 12, b.y + 14, b.size, b.size);

    const bg = this.materialKey === 'wood' ? '#ad7742' : this.materialKey === 'acrylic' ? '#9bc3e3' : '#94a3b8';
    ctx.fillStyle = bg;
    ctx.fillRect(b.x, b.y, b.size, b.size);

    // Subtle wood grain lines or steel brush lines
    ctx.strokeStyle = 'rgba(0,0,0,0.08)';
    ctx.lineWidth = 1;
    for (let y = 0; y < b.size; y += 7) {
      ctx.beginPath(); ctx.moveTo(b.x, b.y + y); ctx.lineTo(b.x + b.size, b.y + y); ctx.stroke();
    }
    ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 3;
    ctx.strokeRect(b.x, b.y, b.size, b.size);

    // Optional 10 cm grid
    if (this.showGrid) {
      ctx.strokeStyle = 'rgba(255,255,255,0.20)';
      ctx.lineWidth = 1;
      for (let g = 10; g < 100; g += 10) {
        const [gx, gy] = this._toPx(g, g);
        ctx.beginPath(); ctx.moveTo(gx, b.y); ctx.lineTo(gx, b.y + b.size); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(b.x, gy); ctx.lineTo(b.x + b.size, gy); ctx.stroke();
      }
    }

    // Active wave ripples
    this.activeWaves = this.activeWaves.filter((wv) => nowMs - wv.startMs < 2200);
    const mat = MATERIALS[this.materialKey];
    if (!this.reducedMotion) {
      for (const wv of this.activeWaves) {
        const dtSec = ((nowMs - wv.startMs) / 1000.0) / this.slowFactor;
        const rCm = mat.v_cms * dtSec;
        if (rCm > 0 && rCm < 155) {
          const [cx, cy] = this._toPx(wv.x, wv.y);
          const rPx = (rCm / PLATE_CM) * b.size;
          const amp = evalSourceBurst(dtSec, rCm, 1.0, mat, this.dispersion);
          ctx.beginPath(); ctx.arc(cx, cy, rPx, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(255,255,255,${Math.min(0.75, 0.25 + Math.abs(amp))})`;
          ctx.lineWidth = 2.5; ctx.stroke();
        }
      }
    }

    // Hyperbolas
    for (const hLine of this.hyperbolas) {
      ctx.strokeStyle = hLine.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (const [p1, p2] of hLine.segs) {
        const [x1, y1] = this._toPx(p1[0], p1[1]);
        const [x2, y2] = this._toPx(p2[0], p2[1]);
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
      }
      ctx.stroke();
    }

    // Side electronics stand diagram
    const sx = b.x + b.size + 26;
    if (sx + 95 < w) {
      ctx.fillStyle = '#1e2530';
      ctx.fillRect(sx, b.y + b.size * 0.12, 92, b.size * 0.76);
      ctx.fillStyle = '#cbd5e1'; ctx.font = 'bold 11px sans-serif';
      ctx.fillText('2x MCP6002', sx + 10, b.y + b.size * 0.24);
      ctx.fillText('Probe ESP32', sx + 10, b.y + b.size * 0.48);
      ctx.fillText('Sink + OLED', sx + 10, b.y + b.size * 0.74);
      if (this.packetPulse) {
        const u = (nowMs - this.packetPulse.startMs) / this.packetPulse.durMs;
        if (u >= 1.0) this.packetPulse = null;
        else {
          ctx.beginPath();
          ctx.arc(sx + 46, b.y + b.size * (0.48 + 0.24 * u), 5, 0, Math.PI * 2);
          ctx.fillStyle = '#38bdf8'; ctx.fill();
        }
      }
    }

    // Corner Brass Piezos + wires + onset ring flashes
    SENSORS_CM.forEach(([pxCm, pyCm], ch) => {
      const insetX = pxCm === 0 ? 3.5 : 96.5;
      const insetY = pyCm === 0 ? 3.5 : 96.5;
      const [cx, cy] = this._toPx(insetX, insetY);

      if (sx + 95 < w) {
        ctx.strokeStyle = CH_COLORS[ch]; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(sx, cy); ctx.stroke();
      }

      let glow = 0;
      for (const wv of this.activeWaves) {
        if (!wv.onsetsMs) continue;
        const dt = nowMs - (wv.startMs + wv.onsetsMs[ch] * this.slowFactor);
        if (dt >= 0 && dt < 650) glow = Math.max(glow, 1 - dt / 650);
      }
      if (glow > 0) {
        ctx.beginPath(); ctx.arc(cx, cy, 15 + glow * 5, 0, Math.PI * 2);
        ctx.strokeStyle = CH_COLORS[ch]; ctx.lineWidth = 3; ctx.stroke();
      }

      ctx.beginPath(); ctx.arc(cx, cy, 10, 0, Math.PI * 2);
      ctx.fillStyle = '#d9a23b'; ctx.fill();
      ctx.beginPath(); ctx.arc(cx, cy, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#f8fafc'; ctx.fill();
      ctx.fillStyle = '#0f172a'; ctx.font = 'bold 9px sans-serif';
      ctx.fillText(`S${ch}`, cx - 6, cy + 3);
    });

    // True white ring & Estimate pin
    if (this.trueSpot) {
      const [tx, ty] = this._toPx(this.trueSpot.x, this.trueSpot.y);
      ctx.beginPath(); ctx.arc(tx, ty, 8, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2.5; ctx.stroke();
    }
    if (this.estSpot) {
      const [ex, ey] = this._toPx(this.estSpot.x, this.estSpot.y);
      ctx.beginPath(); ctx.arc(ex, ey, 6, 0, Math.PI * 2);
      ctx.fillStyle = this.lowConfidence ? '#f59e0b' : '#22c55e'; ctx.fill();
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.8; ctx.stroke();
    }
    if (this.aimSpot.visible) {
      const [ax, ay] = this._toPx(this.aimSpot.x, this.aimSpot.y);
      ctx.beginPath(); ctx.arc(ax, ay, 7, 0, Math.PI * 2);
      ctx.strokeStyle = '#fef08a'; ctx.lineWidth = 2; ctx.stroke();
    }
  }
}

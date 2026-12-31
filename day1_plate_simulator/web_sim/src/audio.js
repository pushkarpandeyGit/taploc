/**
 * Synthesized Physical Tap Audio (Wood / Acrylic / Steel) via Web Audio API.
 * Only activates after first user gesture; obeys mute toggle.
 */

let audioCtx = null;
let muted = false;

export function setMuted(val) {
  muted = !!val;
}

export function isMuted() {
  return muted;
}

export function unlockAudio() {
  if (!audioCtx && typeof window !== 'undefined') {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
}

export function playTapSound(materialKey = 'wood', xCm = 50.0, strength = 1.0) {
  if (muted) return;
  unlockAudio();
  if (!audioCtx || audioCtx.state !== 'running') return;

  const now = audioCtx.currentTime;
  const master = audioCtx.createGain();
  master.gain.setValueAtTime(Math.min(0.42, 0.26 * strength), now);

  if (typeof audioCtx.createStereoPanner === 'function') {
    const pan = audioCtx.createStereoPanner();
    pan.pan.setValueAtTime(Math.max(-0.85, Math.min(0.85, (xCm - 50.0) / 55.0)), now);
    master.connect(pan);
    pan.connect(audioCtx.destination);
  } else {
    master.connect(audioCtx.destination);
  }

  // Material profiles
  const profiles = {
    wood:    { f1: 270, f2: 530, q: 4.5, decay: 0.085, clickHz: 950 },
    acrylic: { f1: 580, f2: 1120, q: 6.0, decay: 0.11,  clickHz: 1800 },
    steel:   { f1: 790, f2: 1460, q: 14.0, decay: 0.34,  clickHz: 2600 },
  };
  const p = profiles[materialKey] || profiles.wood;

  // 1) Short filtered noise impulse ("finger contact transient")
  const nLen = Math.floor(audioCtx.sampleRate * 0.018);
  const nBuf = audioCtx.createBuffer(1, nLen, audioCtx.sampleRate);
  const nData = nBuf.getChannelData(0);
  for (let i = 0; i < nLen; i++) {
    nData[i] = (Math.random() * 2 - 1) * Math.exp(-i / (nLen * 0.28));
  }
  const noiseSrc = audioCtx.createBufferSource();
  noiseSrc.buffer = nBuf;
  const bp = audioCtx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(p.clickHz, now);
  bp.Q.setValueAtTime(2.2, now);
  const ng = audioCtx.createGain();
  ng.gain.setValueAtTime(0.75, now);
  ng.gain.exponentialRampToValueAtTime(0.001, now + 0.018);
  noiseSrc.connect(bp);
  bp.connect(ng);
  ng.connect(master);
  noiseSrc.start(now);

  // 2) Two decaying plate modal tones
  [[p.f1, 0.55, p.decay], [p.f2, 0.28, p.decay * 0.68]].forEach(([freq, amp, dec]) => {
    const osc = audioCtx.createOscillator();
    osc.type = materialKey === 'steel' ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(freq, now);
    const g = audioCtx.createGain();
    g.gain.setValueAtTime(amp, now);
    g.gain.exponentialRampToValueAtTime(0.0008, now + dec);
    osc.connect(g);
    g.connect(master);
    osc.start(now);
    osc.stop(now + dec + 0.01);
  });
}

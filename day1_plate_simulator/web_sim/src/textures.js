/**
 * Procedural Canvas PBR Textures (Albedo, Roughness, Normal) & Softbox PMREM Env
 * Zero external assets or network requests.
 */
import * as THREE from 'three';

function hash2D(ix, iy) {
  const n = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function smoothNoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2D(ix, iy), b = hash2D(ix + 1, iy);
  const c = hash2D(ix, iy + 1), d = hash2D(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm(x, y) {
  return 0.65 * smoothNoise(x, y) + 0.35 * smoothNoise(x * 2.3, y * 2.3);
}

function heightToNormalCanvas(heightBuf, size, strength) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heightBuf[y * size + xp] - heightBuf[y * size + xm]) * strength;
      const dy = (heightBuf[yp * size + x] - heightBuf[ym * size + x]) * strength;
      let nx = -dx, ny = -dy, nz = 1.0;
      const inv = 1.0 / Math.hypot(nx, ny, nz);
      nx *= inv; ny *= inv; nz *= inv;
      const idx = (y * size + x) * 4;
      d[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      d[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      d[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function makeCanvasTex(canvas, srgb = false, repeat = 1) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat, repeat);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function createWoodTextures(size = 512) {
  const alb = document.createElement('canvas');
  const rgh = document.createElement('canvas');
  alb.width = alb.height = rgh.width = rgh.height = size;
  const ctxA = alb.getContext('2d'), ctxR = rgh.getContext('2d');
  const imgA = ctxA.createImageData(size, size);
  const imgR = ctxR.createImageData(size, size);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      // Warped oak growth rings + subtle board seams + dark pores
      const warp = fbm(u * 4.5, v * 12.0) * 2.2;
      const ring = 0.5 + 0.5 * Math.sin((v * 26.0 + warp * 3.8 + Math.sin(u * Math.PI * 2) * 0.6) * Math.PI);
      const streak = smoothNoise(u * 110.0, v * 28.0);
      const pore = hash2D(x, Math.floor(y * 0.8)) > 0.965 && ring < 0.45 ? 1.0 : 0.0;

      const shade = 0.72 + 0.28 * ring - 0.08 * streak - 0.26 * pore;
      const idx = (y * size + x) * 4;
      imgA.data[idx]     = Math.max(0, Math.min(255, Math.round(182 * shade)));
      imgA.data[idx + 1] = Math.max(0, Math.min(255, Math.round(126 * shade)));
      imgA.data[idx + 2] = Math.max(0, Math.min(255, Math.round(74  * shade)));
      imgA.data[idx + 3] = 255;

      const roughVal = Math.max(75, Math.min(220, Math.round(125 + (1 - ring) * 35 + pore * 65)));
      imgR.data[idx] = imgR.data[idx + 1] = imgR.data[idx + 2] = roughVal;
      imgR.data[idx + 3] = 255;

      height[y * size + x] = ring * 0.45 - pore * 0.9 - streak * 0.15;
    }
  }
  ctxA.putImageData(imgA, 0, 0);
  ctxR.putImageData(imgR, 0, 0);
  const norm = heightToNormalCanvas(height, size, 1.4);

  return {
    map: makeCanvasTex(alb, true),
    roughnessMap: makeCanvasTex(rgh, false),
    normalMap: makeCanvasTex(norm, false),
  };
}

export function createAcrylicTextures(size = 256) {
  const rgh = document.createElement('canvas');
  rgh.width = rgh.height = size;
  const ctxR = rgh.getContext('2d');
  const imgR = ctxR.createImageData(size, size);
  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const f = fbm(x * 0.14, y * 0.14);
      const val = Math.round(105 + f * 45);
      const idx = (y * size + x) * 4;
      imgR.data[idx] = imgR.data[idx + 1] = imgR.data[idx + 2] = val;
      imgR.data[idx + 3] = 255;
      height[y * size + x] = f * 0.35;
    }
  }
  ctxR.putImageData(imgR, 0, 0);
  return {
    roughnessMap: makeCanvasTex(rgh, false, 2),
    normalMap: makeCanvasTex(heightToNormalCanvas(height, size, 0.7), false, 2),
  };
}

export function createSteelTextures(size = 256) {
  const alb = document.createElement('canvas');
  const rgh = document.createElement('canvas');
  alb.width = alb.height = rgh.width = rgh.height = size;
  const ctxA = alb.getContext('2d'), ctxR = rgh.getContext('2d');
  const imgA = ctxA.createImageData(size, size);
  const imgR = ctxR.createImageData(size, size);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const rowTone = hash2D(3, y);
    for (let x = 0; x < size; x++) {
      const brush = 0.65 * rowTone + 0.35 * smoothNoise(x * 0.08, y * 1.4);
      const tone = Math.round(168 + brush * 34);
      const idx = (y * size + x) * 4;
      imgA.data[idx] = tone - 4;
      imgA.data[idx + 1] = tone;
      imgA.data[idx + 2] = tone + 6;
      imgA.data[idx + 3] = 255;

      const rv = Math.round(78 + brush * 48);
      imgR.data[idx] = imgR.data[idx + 1] = imgR.data[idx + 2] = rv;
      imgR.data[idx + 3] = 255;
      height[y * size + x] = brush * 0.5;
    }
  }
  ctxA.putImageData(imgA, 0, 0);
  ctxR.putImageData(imgR, 0, 0);
  return {
    map: makeCanvasTex(alb, true, 2),
    roughnessMap: makeCanvasTex(rgh, false, 2),
    normalMap: makeCanvasTex(heightToNormalCanvas(height, size, 1.1), false, 2),
  };
}

export function createStudioEnvironment(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x2b323b);

  // Warm upper-left softbox
  const keyBox = new THREE.Mesh(
    new THREE.PlaneGeometry(12, 8),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 2.85, 2.35), side: THREE.DoubleSide })
  );
  keyBox.position.set(-8, 10, 6);
  keyBox.lookAt(0, 0, 0);
  envScene.add(keyBox);

  // Cool right fill panel
  const fillBox = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 9),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.95, 1.35, 1.85), side: THREE.DoubleSide })
  );
  fillBox.position.set(11, 5, -4);
  fillBox.lookAt(0, 0, 0);
  envScene.add(fillBox);

  // Soft overhead strip
  const topBox = new THREE.Mesh(
    new THREE.PlaneGeometry(10, 10),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(1.4, 1.5, 1.65), side: THREE.DoubleSide })
  );
  topBox.position.set(0, 14, 0);
  topBox.lookAt(0, 0, 0);
  envScene.add(topBox);

  const rt = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  return rt.texture;
}

/**
 * Photorealistic Three.js 3D Hardware Bench Renderer for TapLoc
 * Features: ACES filmic tone mapping, PMREM softbox reflections, 100x100x4 cm bevelled
 * deformable plate (wood / frosted acrylic / brushed steel), 4 corner brass piezos + LED
 * flash rings, sagging jumper wires, side breadboard (2x MCP6002) + Probe/Sink ESP32s,
 * NearestFilter live 128x64 OLED, animated hyperbolas, packet pulse, and 5 px drag guard.
 */
import * as THREE from 'three';
import {
  PLATE_CM, SENSORS_CM, CH_COLORS, MATERIALS,
  evalSourceBurst, wallMirrors, computeHyperbolaSegments,
} from './sim_core.js';
import {
  createWoodTextures, createAcrylicTextures, createSteelTextures, createStudioEnvironment,
} from './textures.js';

function cmToWorld(xCm, yCm, hCm = 0) {
  return new THREE.Vector3(xCm - 50.0, hCm, 50.0 - yCm);
}

export class Renderer3D {
  constructor(container, oledCanvas, callbacks) {
    this.container = container;
    this.oledCanvas = oledCanvas;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = this._createStudioBackdropTex();

    const w = Math.max(container.clientWidth, 320);
    const h = Math.max(container.clientHeight, 320);
    this.camera = new THREE.PerspectiveCamera(38, w / h, 1, 900);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    this.scene.environment = createStudioEnvironment(this.renderer);

    // Camera orbit state
    this.orbit = { theta: 0.42, phi: 0.84, dist: 205, target: new THREE.Vector3(10, -2, 2) };
    this.defaultOrbit = { theta: 0.42, phi: 0.84, dist: 205, target: new THREE.Vector3(10, -2, 2) };

    // Dynamic state
    this.materialKey = 'wood';
    this.dispersion = true;
    this.echoes = true;
    this.slowFactor = 180.0;
    this.activeWaves = []; // { x, y, startMs, strength, onsetsMs }
    this.sensorFlashUntil = [0, 0, 0, 0];
    this.packetPulse = null; // { startMs, durMs }
    this.hyperbolaAnim = { active: false, startMs: 0, lines: [] };
    this.showGrid = false;
    this.reducedMotion = false;
    this._needsNormReset = false;

    this._buildLights();
    this._buildMaterials();
    this._buildPlateAndLegs();
    this._buildSensorsAndWires();
    this._buildSideElectronicsStand();
    this._buildMarkersAndHyperbolas();
    this._bindEvents();
    this._updateCamera();
  }

  _createStudioBackdropTex() {
    const c = document.createElement('canvas');
    c.width = 4; c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, '#59636E');
    g.addColorStop(0.55, '#3b4450');
    g.addColorStop(1, '#2B323B');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 4, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _buildLights() {
    this.scene.add(new THREE.HemisphereLight(0xcbd9ea, 0x262c34, 0.48));

    // Warm shadow-casting key from upper left
    const key = new THREE.DirectionalLight(0xfff1dc, 2.35);
    key.position.set(-85, 130, 75);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 20;
    key.shadow.camera.far = 360;
    const d = 115;
    key.shadow.camera.left = -d; key.shadow.camera.right = d;
    key.shadow.camera.top = d; key.shadow.camera.bottom = -d;
    key.shadow.bias = -0.0008;
    key.shadow.normalBias = 0.04;
    this.scene.add(key);

    // Cool fill from right
    const fill = new THREE.DirectionalLight(0xa7c7f5, 0.95);
    fill.position.set(110, 65, -45);
    this.scene.add(fill);

    // Faint cool-white rim
    const rim = new THREE.DirectionalLight(0xe2ecff, 0.45);
    rim.position.set(-20, 45, -120);
    this.scene.add(rim);
  }

  _buildMaterials() {
    const woodMaps = createWoodTextures(512);
    const acrylicMaps = createAcrylicTextures(256);
    const steelMaps = createSteelTextures(256);

    this.plateMats = {
      wood: new THREE.MeshPhysicalMaterial({
        map: woodMaps.map,
        roughnessMap: woodMaps.roughnessMap,
        normalMap: woodMaps.normalMap,
        normalScale: new THREE.Vector2(0.75, 0.75),
        roughness: 0.56,
        metalness: 0.0,
        clearcoat: 0.32,
        clearcoatRoughness: 0.36,
      }),
      acrylic: new THREE.MeshPhysicalMaterial({
        color: 0xdbeeff,
        roughnessMap: acrylicMaps.roughnessMap,
        normalMap: acrylicMaps.normalMap,
        normalScale: new THREE.Vector2(0.35, 0.35),
        roughness: 0.45,
        metalness: 0.0,
        transmission: 0.68,
        thickness: 4.0,
        ior: 1.49,
        clearcoat: 0.4,
      }),
      steel: new THREE.MeshPhysicalMaterial({
        map: steelMaps.map,
        roughnessMap: steelMaps.roughnessMap,
        normalMap: steelMaps.normalMap,
        normalScale: new THREE.Vector2(0.6, 0.6),
        metalness: 1.0,
        roughness: 0.34,
        anisotropy: 0.78,
      }),
    };
  }

  _buildPlateAndLegs() {
    // Ground studio floor with soft contact shadow receiver
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(520, 520),
      new THREE.MeshStandardMaterial({ color: 0x323944, roughness: 0.92, metalness: 0.02 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -22.0;
    floor.receiveShadow = true;
    this.scene.add(floor);

    // Bevelled 100 x 100 x 4 cm plate body (-4.0 to -0.15 cm below flexing top skin)
    const shape = new THREE.Shape();
    const s = 49.4, r = 1.1;
    shape.moveTo(-s + r, -s);
    shape.lineTo(s - r, -s); shape.quadraticCurveTo(s, -s, s, -s + r);
    shape.lineTo(s, s - r); shape.quadraticCurveTo(s, s, s - r, s);
    shape.lineTo(-s + r, s); shape.quadraticCurveTo(-s, s, -s, s - r);
    shape.lineTo(-s, -s + r); shape.quadraticCurveTo(-s, -s, -s + r, -s);

    const bodyGeo = new THREE.ExtrudeGeometry(shape, {
      depth: 3.15, bevelEnabled: true, bevelThickness: 0.42, bevelSize: 0.48, bevelSegments: 3,
    });
    bodyGeo.rotateX(Math.PI / 2);
    this.plateBody = new THREE.Mesh(bodyGeo, this.plateMats.wood);
    this.plateBody.position.y = -0.42;
    this.plateBody.castShadow = true;
    this.plateBody.receiveShadow = true;
    this.scene.add(this.plateBody);

    // Subdivided flexing top surface (0..100 cm -> -50..+50)
    const topGeo = new THREE.PlaneGeometry(99.2, 99.2, 64, 64);
    topGeo.rotateX(-Math.PI / 2);
    this.baseTopPos = new Float32Array(topGeo.attributes.position.array);
    this.topPlate = new THREE.Mesh(topGeo, this.plateMats.wood);
    this.topPlate.position.y = 0.0;
    this.topPlate.receiveShadow = true;
    this.scene.add(this.topPlate);

    // 4 matte dark anodized legs underneath (-4 -> -22 cm)
    const legGeo = new THREE.CylinderGeometry(1.7, 1.3, 18.0, 16);
    const legMat = new THREE.MeshStandardMaterial({ color: 0x1e242d, roughness: 0.48, metalness: 0.72 });
    [[-44, -44], [44, -44], [-44, 44], [44, 44]].forEach(([lx, lz]) => {
      const leg = new THREE.Mesh(legGeo, legMat);
      leg.position.set(lx, -13.0, lz);
      leg.castShadow = true;
      this.scene.add(leg);
    });

    // Optional faint 10 cm grid helper (hidden unless Engineer Lab toggles it)
    this.gridHelper = new THREE.GridHelper(100, 10, 0x94a3b8, 0x64748b);
    this.gridHelper.position.y = 0.08;
    this.gridHelper.material.transparent = true;
    this.gridHelper.material.opacity = 0.25;
    this.gridHelper.visible = false;
    this.scene.add(this.gridHelper);
  }

  _buildSensorsAndWires() {
    this.sensorHalos = [];
    const brassMat = new THREE.MeshStandardMaterial({ color: 0xd9a23b, metalness: 0.88, roughness: 0.28 });
    const ceramicMat = new THREE.MeshStandardMaterial({ color: 0xf4f5f7, roughness: 0.55, metalness: 0.05 });
    const solderMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.92, roughness: 0.22 });

    // Inset slightly inside corners so piezos rest cleanly on top face
    const insets = [[3.2, 3.2], [96.8, 3.2], [3.2, 96.8], [96.8, 96.8]];
    const standEdgeTargets = [
      new THREE.Vector3(67, -3.4, 18),
      new THREE.Vector3(67, -3.4, 15),
      new THREE.Vector3(67, -3.4, 12),
      new THREE.Vector3(67, -3.4, 9),
    ];

    insets.forEach(([px, py], ch) => {
      const pos = cmToWorld(px, py, 0.14);
      const grp = new THREE.Group();
      grp.position.copy(pos);

      const brass = new THREE.Mesh(new THREE.CylinderGeometry(2.5, 2.5, 0.18, 28), brassMat);
      brass.castShadow = true;
      grp.add(brass);

      const ceramic = new THREE.Mesh(new THREE.CylinderGeometry(1.65, 1.65, 0.22, 24), ceramicMat);
      grp.add(ceramic);

      const solder = new THREE.Mesh(new THREE.SphereGeometry(0.32, 10, 10), solderMat);
      solder.position.set(1.1, 0.14, 0.4);
      grp.add(solder);

      const haloMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(CH_COLORS[ch]), transparent: true, opacity: 0.0, side: THREE.DoubleSide,
      });
      const halo = new THREE.Mesh(new THREE.RingGeometry(2.6, 4.1, 32), haloMat);
      halo.rotation.x = -Math.PI / 2;
      halo.position.y = 0.08;
      grp.add(halo);
      this.sensorHalos.push(halo);
      this.scene.add(grp);

      // Sagging color-coded signal wire routed cleanly off right edge to side stand
      const start = pos.clone().add(new THREE.Vector3(1.1, 0.2, 0.4));
      const exitX = 50.8;
      const mid1 = new THREE.Vector3(Math.max(start.x + 12, 20), 0.35, start.z * 0.68);
      const mid2 = new THREE.Vector3(exitX, -0.5, start.z * 0.42);
      const sag  = new THREE.Vector3(58.5, -6.2, standEdgeTargets[ch].z);
      const curve = new THREE.CatmullRomCurve3([start, mid1, mid2, sag, standEdgeTargets[ch]]);
      const wire = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 36, 0.24, 8, false),
        new THREE.MeshStandardMaterial({ color: CH_COLORS[ch], roughness: 0.55 })
      );
      wire.castShadow = true;
      this.scene.add(wire);
    });

    // Shared black ground return wire
    const gndCurve = new THREE.CatmullRomCurve3([
      cmToWorld(3.2, 3.2, 0.22),
      new THREE.Vector3(20, 0.25, 25),
      new THREE.Vector3(50.8, -0.8, 18),
      new THREE.Vector3(59, -6.8, 20),
      new THREE.Vector3(67, -3.4, 21),
    ]);
    const gndWire = new THREE.Mesh(
      new THREE.TubeGeometry(gndCurve, 32, 0.26, 8, false),
      new THREE.MeshStandardMaterial({ color: 0x16181d, roughness: 0.7 })
    );
    this.scene.add(gndWire);
  }

  _buildSideElectronicsStand() {
    const stand = new THREE.Group();
    stand.position.set(78, -5.5, 4);

    // Dark anodized aluminum hardware stand base
    const base = new THREE.Mesh(
      new THREE.BoxGeometry(28, 2.2, 56),
      new THREE.MeshStandardMaterial({ color: 0x1e2530, roughness: 0.5, metalness: 0.6 })
    );
    base.castShadow = true; base.receiveShadow = true;
    stand.add(base);

    // Stand legs down to studio floor (-22 world -> -16.5 local)
    const legGeo = new THREE.CylinderGeometry(1.1, 0.9, 15.4, 12);
    const legMat = new THREE.MeshStandardMaterial({ color: 0x181e27, roughness: 0.5, metalness: 0.7 });
    [[-11, -24], [11, -24], [-11, 24], [11, 24]].forEach(([x, z]) => {
      const l = new THREE.Mesh(legGeo, legMat);
      l.position.set(x, -8.8, z);
      l.castShadow = true;
      stand.add(l);
    });

    // Solderless Breadboard (with two DIP-8 MCP6002 op-amps + resistors + diodes)
    const bb = new THREE.Mesh(
      new THREE.BoxGeometry(11.5, 1.4, 18.0),
      new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.55 })
    );
    bb.position.set(-6.5, 1.8, 12);
    bb.castShadow = true;
    stand.add(bb);

    const icMat = new THREE.MeshStandardMaterial({ color: 0x17191d, roughness: 0.45 });
    const pinMat = new THREE.MeshStandardMaterial({ color: 0xd1d5db, metalness: 0.9, roughness: 0.25 });
    [-3.2, 3.2].forEach((dz) => {
      const ic = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.65, 2.4), icMat);
      ic.position.set(-6.5, 2.75, 12 + dz);
      stand.add(ic);
      for (let p = -0.8; p <= 0.8; p += 0.55) {
        [-1.0, 1.0].forEach((sx) => {
          const pin = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.45, 0.14), pinMat);
          pin.position.set(-6.5 + sx, 2.6, 12 + dz + p);
          stand.add(pin);
        });
      }
      // Small bias resistors + clamp diodes next to each MCP6002
      const res = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.18, 1.1, 8),
        new THREE.MeshStandardMaterial({ color: 0xd9b382, roughness: 0.5 })
      );
      res.rotation.z = Math.PI / 2;
      res.position.set(-4.1, 2.65, 12 + dz);
      stand.add(res);
    });

    // Helper for ESP32 DevKit
    const buildEsp32 = (px, pz) => {
      const g = new THREE.Group();
      g.position.set(px, 1.6, pz);
      const pcb = new THREE.Mesh(
        new THREE.BoxGeometry(6.8, 0.4, 13.5),
        new THREE.MeshStandardMaterial({ color: 0x181c24, roughness: 0.48, metalness: 0.2 })
      );
      pcb.castShadow = true; g.add(pcb);
      const can = new THREE.Mesh(
        new THREE.BoxGeometry(4.4, 0.7, 4.8),
        new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.9, roughness: 0.25 })
      );
      can.position.set(0, 0.55, -2.5);
      g.add(can);
      const usb = new THREE.Mesh(
        new THREE.BoxGeometry(2.2, 0.55, 1.6),
        new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.85, roughness: 0.3 })
      );
      usb.position.set(0, 0.45, 6.1);
      g.add(usb);
      return g;
    };

    // Probe ESP32 (front) & Sink ESP32 (back)
    const probeEsp = buildEsp32(5.5, 12);
    const sinkEsp = buildEsp32(5.5, -14);
    stand.add(probeEsp);
    stand.add(sinkEsp);

    // Physical SSD1306 OLED Module tilted toward user on Sink side
    const oledMount = new THREE.Group();
    oledMount.position.set(-5.0, 4.3, -14);
    oledMount.rotation.y = -0.32;
    oledMount.rotation.x = -0.45;
    const oledPcb = new THREE.Mesh(
      new THREE.BoxGeometry(11.0, 8.2, 0.55),
      new THREE.MeshStandardMaterial({ color: 0x11366e, roughness: 0.42 })
    );
    oledPcb.castShadow = true;
    oledMount.add(oledPcb);

    const oledTex = new THREE.CanvasTexture(this.oledCanvas);
    oledTex.colorSpace = THREE.SRGBColorSpace;
    oledTex.magFilter = THREE.NearestFilter;
    oledTex.minFilter = THREE.NearestFilter;
    oledTex.generateMipmaps = false;
    this.oledTex = oledTex;

    const screen = new THREE.Mesh(
      new THREE.PlaneGeometry(9.2, 4.6),
      new THREE.MeshBasicMaterial({ map: oledTex })
    );
    screen.position.set(0, 0.2, 0.31);
    oledMount.add(screen);
    stand.add(oledMount);

    // Brief ESP-NOW packet pulse orb traveling Probe -> Sink
    this.packetOrb = new THREE.Mesh(
      new THREE.SphereGeometry(0.85, 14, 14),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.0 })
    );
    this.packetOrb.visible = false;
    stand.add(this.packetOrb);

    this.scene.add(stand);
  }

  _buildMarkersAndHyperbolas() {
    // True knock ring (white high-contrast ring)
    this.trueRing = new THREE.Mesh(
      new THREE.RingGeometry(1.7, 2.5, 32),
      new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide })
    );
    this.trueRing.rotation.x = -Math.PI / 2;
    this.trueRing.visible = false;
    this.scene.add(this.trueRing);

    // Estimate pin (drops onto solved location after onsets lock)
    this.estPin = new THREE.Group();
    const pinStem = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.05, 4.5, 12),
      new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x0b4f23, roughness: 0.3 })
    );
    pinStem.position.y = 2.25;
    const pinHead = new THREE.Mesh(
      new THREE.SphereGeometry(1.25, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0x4ade80, emissive: 0x15803d, roughness: 0.22 })
    );
    pinHead.position.y = 4.9;
    this.estPin.add(pinStem, pinHead);
    this.estPin.visible = false;
    this.estPinHead = pinHead;
    this.scene.add(this.estPin);

    // Keyboard aim reticle (accessible focus/arrow-key navigation)
    this.aimRing = new THREE.Mesh(
      new THREE.RingGeometry(1.2, 1.65, 24),
      new THREE.MeshBasicMaterial({ color: 0xfef08a, transparent: true, opacity: 0.85, side: THREE.DoubleSide })
    );
    this.aimRing.rotation.x = -Math.PI / 2;
    this.aimRing.position.copy(cmToWorld(50, 50, 0.22));
    this.aimRing.visible = false;
    this.scene.add(this.aimRing);

    // Hyperbola line container
    this.hyperbolaGroup = new THREE.Group();
    this.scene.add(this.hyperbolaGroup);
  }

  _bindEvents() {
    const dom = this.renderer.domElement;
    let pointerDown = false;
    let startX = 0, startY = 0, lastX = 0, lastY = 0;
    let movedPx = 0;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();

    dom.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      pointerDown = true;
      startX = lastX = e.clientX;
      startY = lastY = e.clientY;
      movedPx = 0;
      dom.setPointerCapture(e.pointerId);
    });

    dom.addEventListener('pointermove', (e) => {
      if (!pointerDown) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      movedPx = Math.max(movedPx, Math.hypot(e.clientX - startX, e.clientY - startY));
      lastX = e.clientX;
      lastY = e.clientY;
      if (movedPx > 5.0) {
        this.orbit.theta -= dx * 0.0065;
        this.orbit.phi = Math.max(0.28, Math.min(1.28, this.orbit.phi - dy * 0.006));
        this._updateCamera();
      }
    });

    dom.addEventListener('pointerup', (e) => {
      if (!pointerDown) return;
      pointerDown = false;
      try { dom.releasePointerCapture(e.pointerId); } catch {}
      // Drag > 5 px orbits and NEVER registers a tap!
      if (movedPx <= 5.0) {
        const rect = dom.getBoundingClientRect();
        ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(ndc, this.camera);
        // Raycast ONLY the plate top surface!
        const hits = raycaster.intersectObject(this.topPlate, false);
        if (hits.length > 0) {
          const p = hits[0].point;
          const xCm = Math.max(0, Math.min(PLATE_CM, p.x + 50.0));
          const yCm = Math.max(0, Math.min(PLATE_CM, 50.0 - p.z));
          this.callbacks.onTap(xCm, yCm);
        }
      }
    });

    dom.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.orbit.dist = Math.max(125, Math.min(310, this.orbit.dist + e.deltaY * 0.14));
      this._updateCamera();
    }, { passive: false });
  }

  _updateCamera() {
    const { theta, phi, dist, target } = this.orbit;
    this.camera.position.set(
      target.x + dist * Math.sin(phi) * Math.sin(theta),
      target.y + dist * Math.cos(phi),
      target.z + dist * Math.sin(phi) * Math.cos(theta)
    );
    this.camera.lookAt(target);
  }

  resetView() {
    this.orbit = {
      theta: this.defaultOrbit.theta,
      phi: this.defaultOrbit.phi,
      dist: this.defaultOrbit.dist,
      target: this.defaultOrbit.target.clone(),
    };
    this._updateCamera();
  }

  resize() {
    const w = Math.max(this.container.clientWidth, 320);
    const h = Math.max(this.container.clientHeight, 320);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  setSettings({ material, dispersion, echoes, showGrid, slowFactor, reducedMotion }) {
    if (material && this.plateMats[material]) {
      this.materialKey = material;
      this.topPlate.material = this.plateMats[material];
      this.plateBody.material = this.plateMats[material];
    }
    this.dispersion = dispersion;
    this.echoes = echoes;
    this.gridHelper.visible = !!showGrid;
    this.slowFactor = slowFactor || 180.0;
    this.reducedMotion = !!reducedMotion;
  }

  setAimMarker(visible, xCm, yCm) {
    this.aimRing.visible = visible;
    this.aimRing.position.copy(cmToWorld(xCm, yCm, 0.24));
  }

  showTrueTap(xCm, yCm, onsetsMs) {
    this.trueRing.position.copy(cmToWorld(xCm, yCm, 0.26));
    this.trueRing.visible = true;
    const now = performance.now();
    this.activeWaves.push({ x: xCm, y: yCm, startMs: now, onsetsMs });
    if (this.activeWaves.length > 3) this.activeWaves.shift();
  }

  clearResultOverlays() {
    this.estPin.visible = false;
    while (this.hyperbolaGroup.children.length > 0) {
      const ch = this.hyperbolaGroup.children.pop();
      ch.geometry.dispose();
      ch.material.dispose();
    }
  }

  showEstimateAndHyperbolas(estX, estY, ddCm, lowConfidence) {
    this.clearResultOverlays();
    this.estPin.position.copy(cmToWorld(estX, estY, 0.05));
    this.estPinHead.material.color.setHex(lowConfidence ? 0xf59e0b : 0x4ade80);
    this.estPin.visible = true;

    const animLines = [];
    for (let i = 1; i <= 3; i++) {
      const segs = computeHyperbolaSegments(i, ddCm[i - 1], 60);
      if (segs.length === 0) continue;
      const verts = new Float32Array(segs.length * 6);
      for (let s = 0; s < segs.length; s++) {
        const [p1, p2] = segs[s];
        const v1 = cmToWorld(p1[0], p1[1], 0.25);
        const v2 = cmToWorld(p2[0], p2[1], 0.25);
        verts[s * 6] = v1.x; verts[s * 6 + 1] = v1.y; verts[s * 6 + 2] = v1.z;
        verts[s * 6 + 3] = v2.x; verts[s * 6 + 4] = v2.y; verts[s * 6 + 5] = v2.z;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
      const line = new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({ color: CH_COLORS[i], transparent: true, opacity: 0.92 })
      );
      if (!this.reducedMotion) geo.setDrawRange(0, 0);
      this.hyperbolaGroup.add(line);
      animLines.push({ geo, totalVerts: segs.length * 2 });
    }
    this.hyperbolaAnim = { active: !this.reducedMotion, startMs: performance.now(), lines: animLines };
    this.packetPulse = { startMs: performance.now(), durMs: 420 };
  }

  refreshOLEDTexture() {
    if (this.oledTex) this.oledTex.needsUpdate = true;
  }

  renderFrame(nowMs) {
    // 1. Displace flexing top surface and recompute normals if ripples active
    this.activeWaves = this.activeWaves.filter((w) => nowMs - w.startMs < 2400);
    const pos = this.topPlate.geometry.attributes.position;

    if (this.activeWaves.length > 0 && !this.reducedMotion) {
      const mat = MATERIALS[this.materialKey];
      const slow = this.slowFactor;
      const arr = pos.array;
      for (let i = 0; i < arr.length; i += 3) {
        const xCm = this.baseTopPos[i] + 50.0;
        const yCm = 50.0 - this.baseTopPos[i + 2];
        let dispY = 0.0;
        for (const w of this.activeWaves) {
          const dtSec = ((nowMs - w.startMs) / 1000.0) / slow;
          dispY += evalSourceBurst(dtSec, Math.hypot(xCm - w.x, yCm - w.y), 2.1, mat, this.dispersion);
          if (this.echoes) {
            const ms = wallMirrors(w.x, w.y);
            for (let m = 0; m < 4; m++) {
              dispY += evalSourceBurst(dtSec, Math.hypot(xCm - ms[m][0], yCm - ms[m][1]), -0.73, mat, this.dispersion);
            }
          }
        }
        arr[i + 1] = this.baseTopPos[i + 1] + dispY;
      }
      pos.needsUpdate = true;
      this.topPlate.geometry.computeVertexNormals();
      this._needsNormReset = true;
    } else if (this._needsNormReset) {
      pos.array.set(this.baseTopPos);
      pos.needsUpdate = true;
      this.topPlate.geometry.computeVertexNormals();
      this._needsNormReset = false;
    }

    // 2. Corner piezo onset ring glow in arrival order
    for (let ch = 0; ch < 4; ch++) {
      let glow = 0.0;
      for (const w of this.activeWaves) {
        if (!w.onsetsMs) continue;
        const hitVisMs = w.startMs + (w.onsetsMs[ch] * this.slowFactor);
        const dt = nowMs - hitVisMs;
        if (dt >= 0 && dt < 650) {
          glow = Math.max(glow, 1.0 - dt / 650);
        }
      }
      this.sensorHalos[ch].material.opacity = glow * 0.92;
      const sc = 1.0 + glow * 0.35;
      this.sensorHalos[ch].scale.set(sc, sc, 1);
    }

    // 3. Animate 3 hyperbolas drawing in turn on the plate
    if (this.hyperbolaAnim.active) {
      const elapsed = nowMs - this.hyperbolaAnim.startMs;
      let doneAll = true;
      this.hyperbolaAnim.lines.forEach((item, idx) => {
        const localT = Math.max(0, Math.min(1, (elapsed - idx * 140) / 340));
        item.geo.setDrawRange(0, Math.floor(localT * item.totalVerts));
        if (localT < 1) doneAll = false;
      });
      if (doneAll) this.hyperbolaAnim.active = false;
    }

    // 4. ESP-NOW packet pulse Probe -> Sink
    if (this.packetPulse) {
      const u = (nowMs - this.packetPulse.startMs) / this.packetPulse.durMs;
      if (u >= 1.0 || this.reducedMotion) {
        this.packetOrb.visible = false;
        this.packetPulse = null;
      } else {
        this.packetOrb.visible = true;
        this.packetOrb.position.set(5.5, 3.6 + Math.sin(u * Math.PI) * 3.8, 12.0 - u * 26.0);
        this.packetOrb.material.opacity = Math.sin(u * Math.PI) * 0.95;
      }
    }

    this.renderer.render(this.scene, this.camera);
  }
}

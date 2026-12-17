import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { FIELD, HIVE } from '../sim/config';
import { flowerHeights, type BallKind, type Sim } from '../sim/world';
import type { CamMount, Realism, RobotCam } from './robotcam';

// POLLEN is a slightly green yellow: through the camera the real balls sit at hue 26 to 30 of 180, not at 24.
const COLOR: Record<BallKind, number> = { pollen: 0xe4d228, nectar_red: 0xe00c04, nectar_blue: 0x1238e0 };
export const CAMERAS = ['driver', 'overhead', 'chase', 'audience'] as const;
export type CameraMode = (typeof CAMERAS)[number];

/** Draws the simulation with three.js. The official field CAD supplies every FIELD element mesh. */
export class View {
  renderer: THREE.WebGLRenderer; scene = new THREE.Scene(); camera = new THREE.PerspectiveCamera(58, 1, 0.05, 40);
  mode: CameraMode = 'driver';
  /** The number plate text of each robot, in `sim.robots` order. A missing entry shows the alliance letter and the slot. */
  plates: string[] = [];
  private ballGeo: Record<'pollen' | 'nectar', THREE.BufferGeometry> = { pollen: new THREE.SphereGeometry(FIELD.pollenRadius, 20, 14), nectar: new THREE.SphereGeometry(FIELD.nectarRadius, 20, 14) };
  private ballMat = new Map<BallKind, THREE.Material>();
  private ballMeshes = new Map<number, THREE.Mesh>();
  private staticBalls = new THREE.Group();
  private robotGroups: THREE.Group[] = [];
  private hiveNodes: { red?: THREE.Object3D; blue?: THREE.Object3D } = {};
  private pathLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x3ab7ff }));
  private autoLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineDashedMaterial({ color: 0xffa726, dashSize: 0.08, gapSize: 0.05 }));
  private autoPoses = new THREE.Group(); private autoKey = '';
  private arc: THREE.Line; private arcMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 });
  private staticKey = ''; private chaseAngle: number | null = null;
  /** Drawings that exist only in the simulator (planned paths, shot arcs, floor labels, tracker markers). A camera on the robot must not see them. */
  private simOnly: THREE.Object3D[] = []; private dogMarks = new THREE.Group();

  constructor(canvas: HTMLCanvasElement, private onProgress: (msg: string | null) => void) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.scene.background = new THREE.Color(0x14171c);
    // Image-based light from a lit room gives the plastic, the metal, and the clear panels soft reflections, and a
    // filmic tone curve keeps the bright spots from clipping, as a camera's response does.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping; this.renderer.toneMappingExposure = 1.2;
    const pmrem = new THREE.PMREMGenerator(this.renderer); this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture; this.scene.environmentIntensity = 0.55; pmrem.dispose();
    this.scene.add(this.hemi);
    const sun = this.sun; sun.position.set(-2, 6, 3); this.scene.add(sun);
    this.scene.add(this.hall, this.practice);
    // Shadows: under the venue lights, each ball and robot darkens the tiles next to it, and a color detector has to cope with that.
    this.renderer.shadowMap.enabled = true; this.renderer.shadowMap.type = THREE.PCFSoftShadowMap; this.renderer.shadowMap.autoUpdate = false;
    sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.01;
    Object.assign(sun.shadow.camera, { left: -2.8, right: 2.8, top: 2.8, bottom: -2.8, near: 1, far: 12 });
    // The balls have holes, so the inside of the far wall shows through: both faces are drawn.
    for (const k of Object.keys(COLOR) as BallKind[]) this.ballMat.set(k, new THREE.MeshStandardMaterial({ color: COLOR[k], roughness: 0.45, side: THREE.DoubleSide }));
    this.buildFloor(); this.buildAxisLabels(); this.buildVenue();
    this.scene.add(this.staticBalls);
    this.arc = new THREE.Line(new THREE.BufferGeometry(), this.arcMat); this.arc.frustumCulled = false; this.pathLine.frustumCulled = false; this.autoLine.frustumCulled = false; this.scene.add(this.arc, this.pathLine, this.autoLine, this.autoPoses, this.dogMarks); this.simOnly.push(this.arc, this.pathLine, this.autoLine, this.autoPoses, this.debugLines, this.dogMarks);
    this.loadField(); this.loadBalls();
    addEventListener('resize', () => this.resize()); this.resize();
  }

  private resize() { const w = innerWidth, h = innerHeight; this.renderer.setSize(w, h, false); this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); }

  private hemi = new THREE.HemisphereLight(0xffffff, 0x30343c, 0.55); private sun = new THREE.DirectionalLight(0xffffff, 1.6);
  /** The surroundings of the FIELD: a competition hall, or the practice room of the camera footage. One is shown at a time. */
  private hall = new THREE.Group(); private practice = new THREE.Group();

  /**
   * Picks the room around the FIELD. 'practice' is the room of the recorded camera footage (2026-12-02): a checkered
   * vinyl floor, wooden chairs and rails, people in jeans next to the FIELD, a pale yellow sign, tools on the floor,
   * and dim, warm light. Its colors are sampled from the footage, so the ball detector meets the same clutter.
   */
  setRoom(room: 'hall' | 'practice') {
    const p = room === 'practice';
    this.hall.visible = !p; this.practice.visible = p;
    this.hemi.intensity = p ? 0.5 : 0.55; this.hemi.color.set(p ? 0xfff0d2 : 0xffffff); this.hemi.groundColor.set(p ? 0x3a352a : 0x30343c);
    this.sun.intensity = p ? 1.25 : 1.6; this.sun.color.set(p ? 0xfff1d6 : 0xffffff);
    this.scene.environmentIntensity = p ? 0.4 : 0.55;
    this.renderer.shadowMap.needsUpdate = true;
  }

  /** Makes a square canvas texture from a function that paints it. */
  private canvasTexture(size: number, paint: (g: CanvasRenderingContext2D, size: number) => void, repeat = 1) {
    const cv = document.createElement('canvas'); cv.width = cv.height = size; paint(cv.getContext('2d')!, size);
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat, repeat); t.anisotropy = this.renderer.capabilities.getMaxAnisotropy(); return t;
  }
  /** Paints fine grain: each pixel is the base gray plus or minus a random amount. */
  private grain(g: CanvasRenderingContext2D, size: number, base: [number, number, number], amount: number) {
    const img = g.getImageData(0, 0, size, size), d = img.data;
    for (let i = 0; i < d.length; i += 4) { const n = (Math.random() - 0.5) * amount; d[i] = base[0] + n; d[i + 1] = base[1] + n; d[i + 2] = base[2] + n; d[i + 3] = 255; }
    g.putImageData(img, 0, 0);
  }

  /**
   * Builds the floor and the room. The FIELD floor is 36 gray foam tiles: each has a pebbled surface, its own slight
   * shade, scuff marks, and a dark seam. Around it is a carpeted hall with walls and ceiling light panels, so that
   * the background behind the clear perimeter panels is a room and not a void. ASSUMPTION: the hall is 16 m square.
   */
  private buildFloor() {
    const carpet = this.canvasTexture(256, (g, n) => this.grain(g, n, [44, 52, 66], 26), 40);
    const venue = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), new THREE.MeshStandardMaterial({ map: carpet, roughness: 1 }));
    venue.rotation.x = -Math.PI / 2; venue.position.y = -0.016; venue.receiveShadow = true; this.hall.add(venue);
    // The practice room's floor: 12 inch vinyl tiles in orange, cream, and tan, as in the footage, with a soft shine.
    const vinylMap = this.canvasTexture(512, (g, n) => {
      const shades = ['#d8c7a8', '#d6cbae', '#989684', '#d6cbae'], t = n / 8;
      for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) { g.fillStyle = shades[(i + 2 * j + ((i * j) % 3 === 0 ? 1 : 0)) % 4]; g.fillRect(i * t, j * t, t, t); g.strokeStyle = 'rgba(60,55,40,0.5)'; g.lineWidth = 1; g.strokeRect(i * t + 0.5, j * t + 0.5, t, t); }
      const img = g.getImageData(0, 0, n, n), d = img.data;
      for (let i = 0; i < d.length; i += 4) { const k = (Math.random() - 0.5) * 14; d[i] += k; d[i + 1] += k; d[i + 2] += k; }
      g.putImageData(img, 0, 0);
    }, 16 / 2.44);
    const vinyl = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), new THREE.MeshStandardMaterial({ map: vinylMap, roughness: 0.35, metalness: 0.05 }));
    vinyl.rotation.x = -Math.PI / 2; vinyl.position.y = -0.016; vinyl.receiveShadow = true; this.practice.add(vinyl);
    const room = new THREE.Mesh(new THREE.BoxGeometry(16, 7, 16), new THREE.MeshStandardMaterial({ color: 0x8a8f98, roughness: 0.95, side: THREE.BackSide })); room.position.y = 3.48; this.scene.add(room);
    // The panels face down only, so the overhead view looks through them.
    const panelMat = new THREE.MeshBasicMaterial({ color: 0xfff6e2 });
    for (const x of [-4.5, -1.5, 1.5, 4.5]) for (const z of [-4.5, -1.5, 1.5, 4.5]) { const l = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.6), panelMat); l.rotation.x = Math.PI / 2; l.position.set(x, 6.96, z); this.scene.add(l); }
    const s = FIELD.half * 2, px = 256;
    const tileMap = this.canvasTexture(px * 6, (g, n) => {
      this.grain(g, n, [96, 100, 107], 16);
      for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) {
        g.fillStyle = `rgba(${Math.random() < 0.5 ? '0,0,0' : '255,255,255'},${(Math.random() * 0.07).toFixed(3)})`; g.fillRect(i * px, j * px, px, px);  // Each tile has its own shade.
        g.strokeStyle = 'rgba(20,22,26,0.75)'; g.lineWidth = 3; g.strokeRect(i * px + 0.5, j * px + 0.5, px, px);                                  // The seam.
        g.strokeStyle = 'rgba(255,255,255,0.06)'; g.lineWidth = 2; g.strokeRect(i * px + 4, j * px + 4, px - 8, px - 8);                             // The worn edge beside it.
      }
      // Scuffs from wheels: short, faint arcs.
      for (let k = 0; k < 140; k++) { g.strokeStyle = `rgba(${Math.random() < 0.6 ? '25,25,28' : '190,190,195'},${(0.04 + Math.random() * 0.08).toFixed(3)})`; g.lineWidth = 2 + Math.random() * 7; g.beginPath(); g.arc(Math.random() * n, Math.random() * n, 30 + Math.random() * 220, Math.random() * 6.3, Math.random() * 6.3); g.stroke(); }
    });
    const bump = this.canvasTexture(256, (g, n) => this.grain(g, n, [128, 128, 128], 150), 48); bump.colorSpace = THREE.NoColorSpace;
    const tiles = new THREE.Mesh(new THREE.PlaneGeometry(s, s), new THREE.MeshStandardMaterial({ map: tileMap, bumpMap: bump, bumpScale: 0.6, roughness: 0.92 }));
    tiles.rotation.x = -Math.PI / 2; tiles.position.y = -0.0005; tiles.receiveShadow = true; this.scene.add(tiles);
  }

  private loadField() {
    this.onProgress('Loading the field CAD…');
    new GLTFLoader().load('/field.glb', gltf => {
      gltf.scene.traverse(o => {
        if (o.name === 'hive_red') this.hiveNodes.red = o; if (o.name === 'hive_blue') this.hiveNodes.blue = o;
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          if (!m.geometry.getAttribute('normal')) m.geometry.computeVertexNormals();
          // The CAD perimeter panels are opaque. Real panels are clear polycarbonate.
          const mat = m.material as THREE.MeshStandardMaterial;
          if (o.parent?.name === 'perimeter' || o.name === 'perimeter') { const c = mat.color; if (c.r > 0.4 && c.g > 0.4) { mat.transparent = true; mat.opacity = 0.2; mat.depthWrite = false; mat.roughness = 0.06; mat.metalness = 0; } }
          m.receiveShadow = true; m.castShadow = !mat.transparent;
        }
      });
      this.scene.add(gltf.scene); this.onProgress(null);
    }, e => { if (e.total) this.onProgress(`Loading the field CAD… ${Math.round((100 * e.loaded) / e.total)}%`); },
    () => this.onProgress('The field CAD did not load. Run: node scripts/convert-step.mjs'));
  }

  /**
   * Loads the real POLLEN and NECTAR models from the field CAD (public/balls.gltf, written by scripts/convert-balls.mjs)
   * and swaps them in for the smooth spheres. If the file is missing, the spheres stay.
   */
  private loadBalls() {
    new GLTFLoader().load('/balls.gltf', gltf => {
      for (const kind of ['pollen', 'nectar'] as const) {
        const mesh = gltf.scene.getObjectByName(kind) as THREE.Mesh | undefined; if (!mesh?.isMesh) continue;
        if (!mesh.geometry.getAttribute('normal')) mesh.geometry.computeVertexNormals();
        const old = this.ballGeo[kind]; this.ballGeo[kind] = mesh.geometry;
        this.scene.traverse(o => { const m = o as THREE.Mesh; if (m.isMesh && m.geometry === old) m.geometry = mesh.geometry; });
      }
    }, undefined, () => { /* The spheres stay. */ });
  }

  /**
   * Puts things around the FIELD that a venue has and a color detector can mistake for game elements: people in
   * yellow, red, and blue shirts, alliance banners, a yellow caution stand, and a spare ball bin. The perimeter panels
   * are clear, so a camera on the robot sees all of them. ASSUMPTION: the sizes and places are typical, not measured.
   */
  private buildVenue() {
    let into: THREE.Group = this.hall;
    const box = (w: number, h: number, d: number, color: number, x: number, z: number, y = h / 2, roughness = 0.8) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color, roughness })); m.position.set(x, y, z); m.castShadow = true; into.add(m); return m; };
    const person = (x: number, z: number, shirt: number) => { box(0.3, 0.85, 0.22, 0x2b3140, x, z); box(0.42, 0.6, 0.24, shirt, x, z, 1.15); const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), new THREE.MeshStandardMaterial({ color: 0xc9a183, roughness: 0.9 })); head.position.set(x, 1.58, z); into.add(head); };
    const e = FIELD.half;
    // The people stand clear of the driver station and audience views, which look in from (-3.5, 0.6), (3.5, -0.6), and (0, 4.4).
    person(-e - 0.9, -1.7, 0xf2c81e); person(-e - 1.2, -0.9, 0xd8261c); person(e + 0.9, 1.7, 0x1f4fd8); person(e + 1.2, 0.9, 0xf2c81e);
    person(0.8, -e - 1.0, 0xe9ecf1); person(-0.9, -e - 1.2, 0xf2c81e); person(2.3, e + 1.0, 0xd8261c); person(-2.4, e + 1.1, 0x1f4fd8);
    box(0.04, 0.9, 2.2, 0xd8261c, -e - 2.0, 0, 1.3); box(0.04, 0.9, 2.2, 0x1f4fd8, e + 2.0, 0, 1.3);   // Alliance banners.
    box(0.3, 0.62, 0.02, 0xf2c81e, 1.5, -e - 0.6); box(0.5, 0.3, 0.35, 0x3a3f46, -1.6, -e - 0.5);       // Caution stand and a ball bin.
    for (const [dx, k] of [[-0.12, 0xf2c81e], [0.05, 0xf2c81e], [0.15, 0xd8261c]] as const) { const m = new THREE.Mesh(this.ballGeo.pollen, new THREE.MeshStandardMaterial({ color: k, roughness: 0.45 })); m.position.set(-1.6 + dx, 0.335, -e - 0.5); this.hall.add(m); }
    this.buildPracticeRoom(box, g => { into = g; });
  }

  /**
   * The practice room of the camera footage. Every color is sampled from a recorded frame (BioBuzzAutoDog,
   * docs/autodog-iterations). These are the things the real detector fired on: lit wood has the hue of POLLEN, the
   * sign is a pale yellow, jeans and a vending machine are dark blue, a tool is light blue, and a bag is red.
   * ASSUMPTION: the places are typical of that room, not measured.
   */
  private buildPracticeRoom(box: (w: number, h: number, d: number, color: number, x: number, z: number, y?: number, roughness?: number) => THREE.Mesh, use: (g: THREE.Group) => void) {
    use(this.practice);
    const e = FIELD.half, WOOD = 0xdcaa1c, WOOD_DARK = 0x9a7416;
    // A wooden chair: seat, back, and four legs. `turn` is its heading in quarter turns.
    const chair = (x: number, z: number, turn: number, jacket?: number) => {
      const c = Math.round(Math.cos(turn * Math.PI / 2)), s = Math.round(Math.sin(turn * Math.PI / 2));
      box(0.46, 0.04, 0.46, WOOD, x, z, 0.44, 0.5);
      for (const [a, b] of [[-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [0.2, 0.2]]) box(0.045, 0.44, 0.045, WOOD, x + a, z + b, 0.22, 0.5);
      box(c ? 0.04 : 0.46, 0.5, c ? 0.46 : 0.04, WOOD, x - 0.21 * c, z - 0.21 * s, 0.7, 0.5);
      box(c ? 0.05 : 0.5, 0.05, c ? 0.5 : 0.05, WOOD_DARK, x + 0.26 * c, z + 0.26 * s, 0.05, 0.5);                // The rocker rail on the floor.
      if (jacket !== undefined) box(c ? 0.1 : 0.5, 0.55, c ? 0.5 : 0.1, jacket, x - 0.25 * c, z - 0.25 * s, 0.78, 0.95);
    };
    chair(e + 0.55, 0.9, 2, 0x1c2a52); chair(e + 0.6, -1.1, 2); chair(-e - 0.6, 0.4, 0); chair(0.6, -e - 0.6, 1); chair(-1.2, e + 0.55, 3, 0x3c351d);
    // A wooden table with a laptop, and wooden rails at waist height along two walls.
    box(1.3, 0.05, 0.7, WOOD, -e - 1.1, -1.5, 0.74, 0.4); for (const [a, b] of [[-0.6, -0.3], [0.6, -0.3], [-0.6, 0.3], [0.6, 0.3]]) box(0.06, 0.72, 0.06, WOOD_DARK, -e - 1.1 + a, -1.5 + b, 0.36);
    box(0.34, 0.02, 0.24, 0x2a2d33, -e - 1.1, -1.5, 0.78); box(0.34, 0.22, 0.02, 0x9fc4f0, -e - 1.1, -1.62, 0.89, 0.3);
    box(7.5, 0.12, 0.06, WOOD, 0, -e - 1.9, 0.95, 0.45); box(0.06, 0.12, 7.5, WOOD, e + 1.9, 0, 0.95, 0.45);
    // Dark windows behind the rails, and a vending machine with a lit blue front.
    box(7.5, 2.2, 0.04, 0x0b0d10, 0, -e - 2.3, 1.3, 0.1); box(0.04, 2.2, 7.5, 0x0b0d10, e + 2.3, 0, 1.3, 0.1);
    box(0.9, 1.8, 0.8, 0x2a2d33, -e - 2.6, 1.8); const glow = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 1.1), new THREE.MeshBasicMaterial({ color: 0x2b6f9c })); glow.position.set(-e - 2.6 + 0.451, 1.05, 1.8); glow.rotation.y = Math.PI / 2; this.practice.add(glow);
    const red = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.35), new THREE.MeshBasicMaterial({ color: 0xc8332f })); red.position.set(-e - 2.6 + 0.452, 0.3, 1.8); red.rotation.y = Math.PI / 2; this.practice.add(red);
    // The pale yellow sign on its stand, just outside the FIELD wall on two sides.
    for (const [x, z, alongX] of [[0.3, -e - 0.35, true], [e + 0.35, -0.2, false]] as const) { box(alongX ? 0.62 : 0.03, 0.13, alongX ? 0.03 : 0.62, 0xe7e8ae, x, z, 0.62, 0.6); box(0.03, 0.56, 0.03, 0xb9bcc2, x, z, 0.28, 0.4); }
    // People standing next to the FIELD: jeans, dark trousers, and khaki, with pale shoes and bare hands.
    const legs = (x: number, z: number, cloth: number) => {
      for (const d of [-0.11, 0.11]) { box(0.15, 0.82, 0.17, cloth, x + d, z, 0.5, 0.95); box(0.12, 0.09, 0.27, 0xd9d6cf, x + d, z + 0.04, 0.045, 0.7); }
      box(0.42, 0.55, 0.24, 0x16181c, x, z, 1.2, 0.95); box(0.09, 0.16, 0.07, 0xc9a183, x - 0.27, z, 0.86, 0.9); box(0.09, 0.16, 0.07, 0xc9a183, x + 0.27, z, 0.86, 0.9);
    };
    legs(-0.7, -e - 0.45, 0x2f4a78); legs(1.3, -e - 0.5, 0x101216); legs(e + 0.45, 1.7, 0xb39a6b); legs(-e - 0.45, -0.6, 0x2f4a78); legs(0.2, e + 0.5, 0x24365c);
    // Clutter on the floor: a light blue tool, a red bag, a red handled tool, a cardboard roll, and black sandals.
    box(0.13, 0.02, 0.07, 0x82c4e7, 0.9, -e - 0.2, 0.012, 0.5); box(0.1, 0.02, 0.06, 0x82c4e7, -e - 0.22, 1.1, 0.012, 0.5); box(0.2, 0.03, 0.05, 0x2f6fd0, 1.1, -e - 0.3, 0.016, 0.5);
    box(0.3, 0.22, 0.22, 0xd9534f, -e - 0.35, -1.4, 0.11, 0.9); box(0.16, 0.025, 0.03, 0xc8332f, 0.6, -e - 0.25, 0.014, 0.5); box(0.26, 0.16, 0.2, 0xd9534f, e + 0.3, -1.6, 0.08, 0.9);
    box(0.09, 0.12, 0.09, 0xe6d9bd, 0.75, -e - 0.3, 0.06, 0.8); box(0.11, 0.04, 0.27, 0x111214, -0.1, -e - 0.6, 0.02); box(0.11, 0.04, 0.27, 0x111214, 0.08, -e - 0.62, 0.02);
    // Spare balls outside the FIELD, as in the footage: a color detector sees them through the clear wall.
    for (const [x, z, k] of [[-0.3, -e - 0.18, 0xe4d228], [1.6, -e - 0.22, 0xe4d228], [e + 0.2, 0.5, 0xe4d228], [-e - 0.2, 0.2, 0x1f4fd8]] as const) { const m = new THREE.Mesh(this.ballGeo.pollen, new THREE.MeshStandardMaterial({ color: k, roughness: 0.45 })); m.position.set(x, 0.036, z); m.castShadow = true; this.practice.add(m); }
    this.setRoom('practice');
  }

  /**
   * Renders the view of a camera on the focus robot onto the robot camera's canvas. The simulator's own drawings and
   * the robot's status markers are hidden for this pass, because a real camera does not see them.
   */
  renderRobotCam(rc: RobotCam, sim: Sim, mount: CamMount, level: Realism, time: number) {
    const hide = [...this.simOnly, ...this.robotGroups.flatMap(g => ['intake', 'intakeRear', 'arrow'].map(n => g.getObjectByName(n)!))], was = hide.map(o => o.visible);
    for (const o of hide) o.visible = false;
    const p = sim.robot.translation(); rc.place(p.x, p.z, sim.heading, mount); const done = rc.render(this.renderer, this.scene, level, time);
    hide.forEach((o, i) => { o.visible = was[i]; });
    return done;
  }

  /** Marks the auto dog's tracks on the floor: a ring per track in the ball's color, a dim ring for a tentative track, and the path from the robot to the target. `path` is the planned path around obstacles; without one it is a straight line. */
  showDog(tracks: { x: number; z: number; color: number; confirmed: boolean }[], target: { x: number; z: number } | null, robot: { x: number; z: number } | null, path: { x: number; z: number }[] = []) {
    for (const o of this.dogMarks.children) (o as THREE.Line).geometry.dispose(); this.dogMarks.clear();
    const add = (pts: THREE.Vector3[], color: number, opacity = 1) => { const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity })); l.frustumCulled = false; this.dogMarks.add(l); };
    const ring = (x: number, z: number, r: number) => Array.from({ length: 25 }, (_, i) => new THREE.Vector3(x + r * Math.cos((i * Math.PI) / 12), 0.006, z + r * Math.sin((i * Math.PI) / 12)));
    for (const t of tracks) add(ring(t.x, t.z, t.confirmed ? 0.07 : 0.045), t.confirmed ? t.color : 0x8a93a0, t.confirmed ? 1 : 0.6);
    if (target) { add(ring(target.x, target.z, 0.11), 0xffd500); if (robot) add((path.length > 1 ? [robot, ...path.slice(1)] : [robot, target]).map(q => new THREE.Vector3(q.x, 0.006, q.z)), 0xffd500); }
  }

  private buildRobot(): THREE.Group {
    const group = new THREE.Group();
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ roughness: 0.42, metalness: 0.35 })); chassis.name = 'chassis'; chassis.castShadow = true; group.add(chassis);
    // The intake bar is green while the hopper has room and orange when it is full. A dual-sided intake shows a second bar at the rear.
    const intakeMat = new THREE.MeshStandardMaterial({ color: 0x3ad17a, emissive: 0x0c4022 });
    for (const name of ['intake', 'intakeRear']) { const bar = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), intakeMat); bar.name = name; group.add(bar); }
    const arrow = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.14, 3), new THREE.MeshStandardMaterial({ color: 0xffffff })); arrow.name = 'arrow'; arrow.rotation.z = -Math.PI / 2; group.add(arrow);
    const wheelGeo = new THREE.CylinderGeometry(0.052, 0.052, 0.038, 18), wheelMat = new THREE.MeshStandardMaterial({ color: 0x15171a, roughness: 0.85 });
    for (let i = 0; i < 4; i++) { const w = new THREE.Mesh(wheelGeo, wheelMat); w.castShadow = true; w.name = `wheel${i}`; w.rotation.x = Math.PI / 2; group.add(w); }
    const carried = new THREE.Group(); carried.name = 'carried'; group.add(carried);
    // Two number plates on opposite sides of the robot, as the FTC robot rules require. `syncRobot` places them and draws the text.
    const plateMat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(document.createElement('canvas')) });
    for (let i = 0; i < 2; i++) { const pl = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.075), plateMat); pl.name = `plate${i}`; group.add(pl); }
    this.scene.add(group); return group;
  }

  /** Draws the plate text in white on the alliance color. The texture is redrawn only when the text or the alliance changes. */
  private drawPlate(group: THREE.Group, text: string, alliance: string) {
    const key = `${text}|${alliance}`; if (group.userData.plate === key) return; group.userData.plate = key;
    const mat = (group.getObjectByName('plate0') as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>).material, cv = mat.map!.image as HTMLCanvasElement; cv.width = 256; cv.height = 96;
    const g = cv.getContext('2d')!; g.fillStyle = alliance === 'red' ? '#d8261c' : '#1f4fd8'; g.fillRect(0, 0, 256, 96); g.strokeStyle = '#fff'; g.lineWidth = 6; g.strokeRect(3, 3, 250, 90);
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'; let px = 72; do { g.font = `800 ${px}px ui-sans-serif, system-ui, sans-serif`; px -= 4; } while (g.measureText(text).width > 230 && px > 20);
    g.fillText(text, 128, 52); mat.map!.needsUpdate = true;
  }

  private syncRobot(group: THREE.Group, sim: Sim, plate: string) {
    const c = sim.cfg, p = sim.robot.translation(), th = sim.heading;
    group.position.set(p.x, 0, p.z); group.rotation.y = th;
    const ch = group.getObjectByName('chassis') as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
    ch.material.color.set(sim.alliance === 'red' ? 0x9c231d : 0x1d3f9c); ch.scale.set(c.length, c.height * 0.55, c.width - 0.09); ch.position.y = 0.03 + c.height * 0.275;
    const it = group.getObjectByName('intake')!; it.scale.set(0.02, 0.05, c.intake.width); it.position.set(c.length / 2 + 0.01, 0.05, 0);
    const rear = group.getObjectByName('intakeRear')!; rear.visible = !!c.intake.dualSided; rear.scale.set(0.02, 0.05, c.intake.width); rear.position.set(-c.length / 2 - 0.01, 0.05, 0);
    (it as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>).material.color.set(sim.carried.length >= c.capacity ? 0xd1833a : 0x3ad17a);
    group.getObjectByName('arrow')!.position.set(c.length / 2 - 0.09, 0.03 + c.height * 0.55 + 0.005, 0);
    [[1, 1], [1, -1], [-1, 1], [-1, -1]].forEach(([a, b], i) => group.getObjectByName(`wheel${i}`)!.position.set(a * c.halfWheelbase, 0.052, b * c.halfTrack));
    // The plates sit just outside the two side faces. The front has the intake and the rear has the shooter.
    this.drawPlate(group, plate, sim.alliance); const py = 0.03 + c.height * 0.33, hz = (c.width - 0.09) / 2 + 0.002;
    ([[0, hz, 0], [0, -hz, Math.PI]] as const).forEach(([x, z, ry], i) => { const pl = group.getObjectByName(`plate${i}`)!; pl.position.set(x, py, z); pl.rotation.y = ry; });
    const carried = group.getObjectByName('carried') as THREE.Group;
    if (carried.userData.key !== sim.carried.join()) {
      carried.userData.key = sim.carried.join(); carried.clear();
      sim.carried.forEach((k, i) => { const m = new THREE.Mesh(k === 'pollen' ? this.ballGeo.pollen : this.ballGeo.nectar, this.ballMat.get(k)); m.position.set(-0.13 + (i % 2) * 0.1 + 0.02, 0.03 + c.height * 0.55 + (k === 'pollen' ? FIELD.pollenRadius : FIELD.nectarRadius), (i < 2 ? -1 : 1) * 0.06); carried.add(m); });
    }
  }

  /** Projects an AUTO trajectory onto the FIELD: a dashed line, a wedge at each pose, and a ring where the robot shoots. */
  showAutoPlan(plan: { path: { x: number; z: number }[]; poses: { x: number; z: number; heading: number; shoots: boolean }[] } | null, key: string) {
    this.autoLine.visible = this.autoPoses.visible = !!plan; if (!plan || key === this.autoKey) return; this.autoKey = key;
    this.autoLine.geometry.dispose(); this.autoLine.geometry = new THREE.BufferGeometry().setFromPoints(plan.path.map(q => new THREE.Vector3(q.x, 0.008, q.z))); this.autoLine.computeLineDistances();
    this.autoPoses.clear();
    const mat = new THREE.MeshBasicMaterial({ color: 0xffa726 }), shootMat = new THREE.MeshBasicMaterial({ color: 0xff5252, side: THREE.DoubleSide });
    for (const q of plan.poses) {
      const w = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.13, 3), mat); w.rotation.set(0, q.heading, -Math.PI / 2, 'YXZ'); w.position.set(q.x, 0.01, q.z); w.scale.y = 1; this.autoPoses.add(w);
      if (q.shoots) { const ring = new THREE.Mesh(new THREE.RingGeometry(0.2, 0.225, 40), shootMat); ring.rotation.x = -Math.PI / 2; ring.position.set(q.x, 0.009, q.z); this.autoPoses.add(ring); }
    }
  }

  private debugLines = new THREE.Group();
  /** Draws each robot's planned path, for the review mode. An empty list clears them. */
  showDebugPaths(list: { pts: [number, number][]; color: number }[]) {
    if (!this.debugLines.parent) this.scene.add(this.debugLines); this.debugLines.clear();
    for (const l of list) { if (l.pts.length < 2) continue; const g = new THREE.BufferGeometry().setFromPoints(l.pts.map(([x, z]) => new THREE.Vector3(x, 0.014, z))); const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: l.color })); line.frustumCulled = false; this.debugLines.add(line); }
  }

  /**
   * Gets the index of the robot at a screen point, for click-to-annotate. A click that misses every robot mesh selects
   * the robot whose projected center is within 70 pixels, because a robot at the far side of the FIELD is a small target.
   */
  pickRobot(clientX: number, clientY: number): number | null {
    const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2((clientX / innerWidth) * 2 - 1, 1 - (clientY / innerHeight) * 2), this.camera);
    const shown = this.robotGroups.filter(g => g.visible), hit = ray.intersectObjects(shown, true)[0];
    if (hit) { let o: THREE.Object3D = hit.object; while (o.parent && !shown.includes(o as THREE.Group)) o = o.parent; return this.robotGroups.indexOf(o as THREE.Group); }
    let best: number | null = null, bestPx = 70;
    shown.forEach(g => { const q = g.position.clone().setY(0.15).project(this.camera), d = Math.hypot(((q.x + 1) / 2) * innerWidth - clientX, ((1 - q.y) / 2) * innerHeight - clientY); if (q.z < 1 && d < bestPx) { bestPx = d; best = this.robotGroups.indexOf(g); } });
    return best;
  }

  /**
   * Gets the FIELD position under a screen point, in field coordinates in meters, or null if the point misses the
   * FIELD floor. Field y is the negative of the simulator's z axis. See `buildAxisLabels`.
   */
  pickFloor(clientX: number, clientY: number): { x: number; y: number } | null {
    const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2((clientX / innerWidth) * 2 - 1, 1 - (clientY / innerHeight) * 2), this.camera);
    const hit = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
    return hit && Math.abs(hit.x) <= FIELD.half && Math.abs(hit.z) <= FIELD.half ? { x: hit.x, y: -hit.z } : null;
  }

  /**
   * Labels the field coordinate system on the floor outside the perimeter. The origin is the FIELD center, x runs from
   * the red wall (negative) to the blue wall, y runs from the audience wall (negative) to the rear wall, and the unit
   * is the meter. With z up, the system is right-handed, and a heading is counterclockwise from +x, seen from above.
   * The simulator's code uses three.js axes, where the floor is x and z: field y is the negative of that z.
   */
  private buildAxisLabels() {
    const label = (text: string, x: number, z: number) => {
      const cv = document.createElement('canvas'); cv.width = 512; cv.height = 96; const g = cv.getContext('2d')!;
      g.fillStyle = 'rgba(233,236,241,0.55)'; g.font = '600 44px ui-monospace, Menlo, monospace'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, 256, 48);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.225), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(cv), transparent: true, depthWrite: false }));
      m.rotation.x = -Math.PI / 2; m.position.set(x, -0.01, z); this.scene.add(m); this.simOnly.push(m);
    };
    const e = FIELD.half + 0.32;
    label('+x  blue wall', e + 0.35, 0); label('-x  red wall', -e - 0.35, 0); label('-y  audience', 0, e); label('+y  rear', 0, -e);
    const cross = new THREE.BufferGeometry(); cross.setAttribute('position', new THREE.Float32BufferAttribute([-0.06, 0.003, 0, 0.06, 0.003, 0, 0, 0.003, -0.06, 0, 0.003, 0.06], 3));
    const mark = new THREE.LineSegments(cross, new THREE.LineBasicMaterial({ color: 0xe9ecf1, transparent: true, opacity: 0.5 })); this.scene.add(mark); this.simOnly.push(mark);
  }

  cycleCamera() { this.mode = CAMERAS[(CAMERAS.indexOf(this.mode) + 1) % CAMERAS.length]; }

  sync(sim: Sim, previewKind: 'pollen' | 'nectar' | null, path: { x: number; z: number }[] | null = null) {
    this.pathLine.visible = !!path && path.length > 1;
    if (path && path.length > 1) this.pathLine.geometry.setAttribute('position', new THREE.Float32BufferAttribute(path.flatMap(q => [q.x, 0.012, q.z]), 3));
    while (this.robotGroups.length < sim.robots.length) this.robotGroups.push(this.buildRobot());
    this.robotGroups.forEach((g, i) => { g.visible = i < sim.robots.length; if (g.visible) { const r = sim.robots[i]; this.syncRobot(g, sim.view(i), this.plates[i] ?? `${r.alliance === 'red' ? 'R' : 'B'}${r.slot}`); } });
    const p = sim.robot.translation(), th = sim.heading;

    const seen = new Set<number>();
    for (const b of sim.balls.values()) {
      let m = this.ballMeshes.get(b.id);
      if (!m) { m = new THREE.Mesh(b.kind === 'pollen' ? this.ballGeo.pollen : this.ballGeo.nectar, this.ballMat.get(b.kind)); m.castShadow = true; this.ballMeshes.set(b.id, m); this.scene.add(m); }
      const t = b.body.translation(); m.position.set(t.x, t.y, t.z); seen.add(b.id);
      // The ball turns with its physics body, so its holes roll. A replayed trace has positions only.
      const q = (b.body as { rotation?: () => { x: number; y: number; z: number; w: number } }).rotation?.(); if (q) m.quaternion.set(q.x, q.y, q.z, q.w);
    }
    for (const [id, m] of this.ballMeshes) if (!seen.has(id)) { this.scene.remove(m); this.ballMeshes.delete(id); }

    const key = sim.flowers.map(f => f.stack.join()).join('|');
    if (key !== this.staticKey) {
      this.staticKey = key; this.staticBalls.clear();
      for (const f of sim.flowers) { const hs = flowerHeights(f.stack); f.stack.forEach((k, i) => { const r = k === 'pollen' ? FIELD.pollenRadius : FIELD.nectarRadius; const m = new THREE.Mesh(k === 'pollen' ? this.ballGeo.pollen : this.ballGeo.nectar, this.ballMat.get(k)); m.position.set(f.x, hs[i] + r, f.z); this.staticBalls.add(m); }); }
    }
    // The CAD poses the red HIVE at -30 degrees and the blue HIVE at +30 degrees.
    if (this.hiveNodes.red) this.hiveNodes.red.rotation.x = sim.hives.red.phi + HIVE.tiltLimit;
    if (this.hiveNodes.blue) this.hiveNodes.blue.rotation.x = sim.hives.blue.phi - HIVE.tiltLimit;

    if (previewKind) {
      const pv = sim.previewShot(previewKind); this.arc.visible = true;
      this.arc.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pv.points.flat(), 3)); this.arcMat.color.set(pv.scores ? 0x41e07f : 0xe8e8e8);
    } else this.arc.visible = false;

    const side = sim.alliance === 'red' ? -1 : 1;
    if (this.mode === 'driver') { this.camera.fov = 52; this.camera.position.set(side * 3.5, 1.68, side * -0.6); this.camera.lookAt(side * -0.2, 0.3, 0); }
    else if (this.mode === 'overhead') { this.camera.fov = 40; this.camera.position.set(0, 6.4, 0.001); this.camera.up.set(side < 0 ? 1 : -1, 0, 0); this.camera.lookAt(0, 0, 0); }
    else if (this.mode === 'audience') { this.camera.fov = 50; this.camera.position.set(0, 2.4, 4.4); this.camera.lookAt(0, 0.4, 0); }
    else {
      // The chase camera orbits the robot so that it always looks toward the robot's own HIVE: it sits on the line from the
      // center of the HIVE through the robot, behind the robot. The robot's heading doesn't matter, because a robot with a
      // rear shooter faces away from the HIVE when it launches, and a robot that launches from both ends has no single
      // shooter direction. The angle is smoothed, and it holds under the HIVE, where the line is short and turns fast.
      const hx = HIVE.pivotX[sim.alliance], dx = hx - p.x, dz = -p.z, d = Math.hypot(dx, dz), want = Math.atan2(dz, dx);
      if (this.chaseAngle === null) this.chaseAngle = want;
      else if (d > 0.4) this.chaseAngle += Math.atan2(Math.sin(want - this.chaseAngle), Math.cos(want - this.chaseAngle)) * 0.08;
      const ux = Math.cos(this.chaseAngle), uz = Math.sin(this.chaseAngle);
      this.camera.fov = 70; this.camera.position.set(p.x - ux * 1.1, 0.95, p.z - uz * 1.1); this.camera.lookAt(p.x + ux * 0.8, 0.45, p.z + uz * 0.8);
    }
    if (this.mode !== 'overhead') this.camera.up.set(0, 1, 0);
    this.camera.updateProjectionMatrix();
    this.renderer.shadowMap.needsUpdate = true; // Once per frame. The robot camera reuses this shadow map.
    this.renderer.render(this.scene, this.camera);
  }
}

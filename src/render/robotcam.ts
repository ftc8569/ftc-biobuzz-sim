import * as THREE from 'three';

/** Where the ball camera sits on the robot. `forward` and `height` are in meters from the robot center and the floor; `pitchDeg` tilts it down. */
export interface CamMount { hFovDeg: number; pitchDeg: number; height: number; forward: number }
/** The mount that the camera study recommends: a 120 degree lens, 0.30 m up, pitched 35 degrees down. */
export const DEFAULT_MOUNT: CamMount = { hFovDeg: 120, pitchDeg: 35, height: 0.30, forward: 0.15 };

/** How hard the image is on the detector. `noise` is in sRGB units, `flicker` is the swing of the exposure, and `jpeg` is the MJPG quality. */
/** `sat` scales the color saturation and `tint` the three color channels, for a camera's own color response. */
export interface Realism { noise: number; vignette: number; flicker: number; gain: number; blur: number; jpeg: number; sat?: number; tint?: [number, number, number] }
export const REALISM: Record<'clean' | 'real' | 'harsh' | 'footage', Realism> = {
  // Matched to the global shutter camera's recorded frames (2026-12-02): soft, noisy, a little washed out, and warm.
  footage: { noise: 0.05, vignette: 0.3, flicker: 0.04, gain: 1.16, blur: 1.6, jpeg: 0.8, sat: 0.8, tint: [0.96, 1.0, 0.9] },
  clean: { noise: 0, vignette: 0, flicker: 0, gain: 1, blur: 0, jpeg: 0.92 },
  real: { noise: 0.035, vignette: 0.35, flicker: 0.06, gain: 1, blur: 1, jpeg: 0.75 },
  harsh: { noise: 0.085, vignette: 0.6, flicker: 0.22, gain: 0.8, blur: 1.7, jpeg: 0.4 },
};

const FRAG = `
uniform sampler2D tScene; uniform vec2 uPx; uniform float uTime, uNoise, uVignette, uGain, uBlur, uSat; uniform vec3 uTint;
varying vec2 vUv;
float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
void main() {
  // The rows are flipped, so that the pixels read back from the target start at the top of the image.
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y), d = uPx * uBlur;
  vec3 c = texture2D(tScene, uv).rgb * 0.4 + (texture2D(tScene, uv + vec2(d.x, 0.0)).rgb + texture2D(tScene, uv - vec2(d.x, 0.0)).rgb
    + texture2D(tScene, uv + vec2(0.0, d.y)).rgb + texture2D(tScene, uv - vec2(0.0, d.y)).rgb) * 0.15;
  vec2 r = (uv - 0.5) * 2.0;
  c *= uGain * (1.0 - uVignette * dot(r, r) * 0.5);
  c = mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, uSat) * uTint;
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
  vec2 p = gl_FragCoord.xy + uTime * 61.0;
  c += (vec3(hash(p), hash(p + 17.0), hash(p + 41.0)) - 0.5) * 2.0 * uNoise;
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

/**
 * Renders what a camera on the robot sees: the same scene as the main view, through a lens with the mount's field of
 * view, then a sensor pass (blur, vignette, exposure flicker, noise). The frame lands on a 2D canvas at 1280 x 720,
 * the resolution that the robot code processes, so that it can be shown and sent to the auto dog detector as a JPEG.
 */
export class RobotCam {
  readonly w = 1280; readonly h = 720;
  cam = new THREE.PerspectiveCamera(88, 1280 / 720, 0.02, 30);
  private rtScene = new THREE.WebGLRenderTarget(this.w, this.h, { samples: 4 });
  private rtOut = new THREE.WebGLRenderTarget(this.w, this.h, { depthBuffer: false });
  private mat = new THREE.ShaderMaterial({
    uniforms: { tScene: { value: this.rtScene.texture }, uPx: { value: new THREE.Vector2(1 / this.w, 1 / this.h) }, uTime: { value: 0 }, uNoise: { value: 0 }, uVignette: { value: 0 }, uGain: { value: 1 }, uBlur: { value: 0 }, uSat: { value: 1 }, uTint: { value: new THREE.Vector3(1, 1, 1) } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }', fragmentShader: FRAG, depthTest: false, depthWrite: false,
  });
  private quad = new THREE.Scene(); private ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private buf = new Uint8Array(this.w * this.h * 4); private image: ImageData; private ctx: CanvasRenderingContext2D;

  constructor(public canvas: HTMLCanvasElement) {
    canvas.width = this.w; canvas.height = this.h; this.ctx = canvas.getContext('2d')!;
    this.image = new ImageData(new Uint8ClampedArray(this.buf.buffer), this.w, this.h);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat); mesh.frustumCulled = false; this.quad.add(mesh);
  }

  /** Puts the camera on a robot at floor position (x, z) with the given heading, counterclockwise from +x seen from above. */
  place(x: number, z: number, heading: number, m: CamMount) {
    const hx = Math.cos(heading), hz = -Math.sin(heading), pitch = (m.pitchDeg * Math.PI) / 180;
    this.cam.fov = (2 * Math.atan(Math.tan((m.hFovDeg * Math.PI) / 360) * (this.h / this.w)) * 180) / Math.PI;
    this.cam.position.set(x + hx * m.forward, m.height, z + hz * m.forward); this.cam.up.set(0, 1, 0);
    this.cam.lookAt(this.cam.position.x + hx * Math.cos(pitch), m.height - Math.sin(pitch), this.cam.position.z + hz * Math.cos(pitch));
    this.cam.updateProjectionMatrix(); this.cam.updateMatrixWorld();
  }

  /** True while a frame is on its way back from the graphics card. */
  busy = false;
  /** The last frame as RGBA bytes, top row first. The buffer is reused, so copy it to keep it. */
  get pixels(): Uint8Array { return this.buf; }

  /**
   * Renders one frame onto the canvas. Call `place` first. `time` drives the noise and the exposure flicker. The
   * pixels come back from the graphics card asynchronously, so that the read does not stall the simulation.
   */
  async render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, level: Realism, time: number) {
    const u = this.mat.uniforms;
    u.uTime.value = time; u.uNoise.value = level.noise; u.uVignette.value = level.vignette; u.uBlur.value = level.blur;
    u.uSat.value = level.sat ?? 1; (u.uTint.value as THREE.Vector3).fromArray(level.tint ?? [1, 1, 1]);
    // Venue lights flicker and the auto exposure hunts: two slow sines of different periods.
    u.uGain.value = level.gain * (1 + level.flicker * (0.6 * Math.sin(time * 1.7) + 0.4 * Math.sin(time * 4.3 + 1)));
    renderer.setRenderTarget(this.rtScene); renderer.render(scene, this.cam);
    renderer.setRenderTarget(this.rtOut); renderer.render(this.quad, this.ortho);
    renderer.setRenderTarget(null); this.busy = true;
    try { await renderer.readRenderTargetPixelsAsync(this.rtOut, 0, 0, this.w, this.h, this.buf); this.ctx.putImageData(this.image, 0, 0); } finally { this.busy = false; }
  }

  /** Gets the pixel where a point of the scene lands in the last frame, or null if it is behind the camera or out of the frame. */
  project(x: number, y: number, z: number): [number, number] | null {
    const v = new THREE.Vector3(x, y, z).project(this.cam);
    return v.z > 1 || Math.abs(v.x) > 1 || Math.abs(v.y) > 1 ? null : [((v.x + 1) / 2) * this.w, ((1 - v.y) / 2) * this.h];
  }
}

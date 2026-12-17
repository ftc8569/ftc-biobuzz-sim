import { FIELD } from './sim/config';
import type { CamMount } from './render/robotcam';
import { NO_INPUT, type Inputs, type Sim } from './sim/world';
import { ballApproach, fieldObstacles, pathLength, planPath, pointAlong, type Capsule, type Pt } from './auto/planner';

/** One blob that the detector found in a camera frame, in pixels. */
/** `raised` marks a blob that is too big to be a ball on the floor at that spot: a ball on a robot or in the HIVE. The tracker does not get it. */
export interface DogBlob { u: number; v: number; r: number; color: string; raised?: boolean }
/** One tracked ball, in the auto dog field frame: origin at a field corner, meters. */
export interface DogTrack { id: number; x: number; y: number; vx: number; vy: number; color: string | null; confirmed: boolean }
export interface DogReply { t: number; ms: number; detections: DogBlob[]; tracks: DogTrack[]; target: (DogTrack & { distance: number }) | null }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
/** The slow spin of the search, in rad/s. A faster spin smears the tracks: a ball must be seen in three frames in a row to become a target. */
const SEARCH_RATE = 0.9;
/**
 * Gets the turn stick for a wanted yaw rate in rad/s, counterclockwise positive, from the measured rate `w`. A stick
 * value alone is not enough: 0.42 of turn stick spins this chassis at 3.7 rad/s, so the rate is closed on the gyro.
 */
const turnFor = (want: number, w: number) => clamp(-(want / 8.8 + 0.12 * (want - w)), -0.8, 0.8);
/** Converts between the simulator's floor axes (center origin, x and z) and the auto dog field frame (corner origin, x and y). */
export const toDog = (x: number, z: number) => ({ x: x + FIELD.half, y: FIELD.half - z });
export const fromDog = (x: number, y: number) => ({ x: x - FIELD.half, z: FIELD.half - y });

/**
 * The auto dog in the loop. Each camera frame goes to the Python server (`python -m autodog.simserver` in the
 * BioBuzzAutoDog repository), which runs the real detector and tracker and replies with the chase target. This class
 * turns the target into stick commands, as the robot's chase controller does: turn toward the ball, drive when lined
 * up, and strafe out the last sideways error. With no target it spins to search.
 *
 * The dog does not drive straight at the ball. It plans a path around the FIELD elements that are in the way (the
 * HIVE frame and the FLOWERS, which a robot knows from the FIELD drawing) and around the other robots, and follows
 * that path. A ball that rests against the HIVE frame is approached square to the frame.
 */
export class AutoDog {
  url = 'http://127.0.0.1:8765';
  enabled = false; online = false; reply: DogReply | null = null;
  /** Seconds from the capture of a frame to its reply, for the last reply. */
  latency = 0;
  /** The color that the dog chases: 'Y' POLLEN, 'R' or 'B' NECTAR, or '' for the closest ball of any color. */
  color = 'Y';
  /** What the dog did in the last step, for the status line. */
  state = 'idle';
  private busy = false; private reset = true; private scoring = false; private chased = false; private lastTry = -1e9;
  // Odometry drifts: a slow random walk on top of the true pose, as wheel pods do.
  private bias = { x: 0, y: 0, th: 0 }; private stallFor = 0; private escapeFor = 0; private escapeTurn = 1;
  /** The planned path to the ball in the simulator's floor axes, for the view. It starts at the robot. */
  path: Pt[] = [];
  private replanAt = -1e9;

  /** Forgets the tracks, for a new MATCH. */
  restart() { this.reset = true; this.reply = null; this.scoring = this.chased = false; this.bias = { x: 0, y: 0, th: 0 }; this.stallFor = this.escapeFor = 0; this.path = []; this.replanAt = -1e9; }

  /** Gets the pose that the robot believes: the true pose plus the drift. */
  odometry(sim: Sim) { const p = sim.robot.translation(), q = toDog(p.x, p.z); return { x: q.x + this.bias.x, y: q.y + this.bias.y, th: sim.heading + this.bias.th }; }

  /** True when the server can take a frame now. A frame is dropped while the last one is still in flight, as a busy pipeline does. */
  get free() { return !this.busy && (this.online || performance.now() - this.lastTry >= 1500); }

  /**
   * Sends one camera frame as raw RGBA bytes, with the odometry pose and the simulation time `t` of its capture. The
   * server compresses it as MJPG at `quality` before it detects, as the camera does, so the browser does not spend
   * frame time on the compression.
   */
  async send(rgba: Uint8Array, w: number, h: number, pose: { x: number; y: number; th: number }, t: number, mount: CamMount, quality: number) {
    if (!this.free) return;
    const now = performance.now(); this.busy = true; this.lastTry = now;
    const reset = this.reset; this.reset = false;
    const q = new URLSearchParams({ t: t.toFixed(4), x: pose.x.toFixed(4), y: pose.y.toFixed(4), th: pose.th.toFixed(5), w: String(w), h: String(h), jpeg: String(Math.round(quality * 100)), hfov: String(mount.hFovDeg), pitch: String(mount.pitchDeg), cz: String(mount.height), cx: String(mount.forward), field: String(2 * FIELD.half), color: this.color, reset: reset ? '1' : '0' });
    try {
      const res = await fetch(`${this.url}/frame?${q}`, { method: 'POST', body: rgba.slice(), headers: { 'Content-Type': 'application/octet-stream' } });
      if (!res.ok) throw new Error(String(res.status));
      this.reply = await res.json() as DogReply; this.online = true; this.latency = (performance.now() - now) / 1000;
    } catch { this.online = false; this.reply = null; }
    this.busy = false;
  }

  /**
   * Gets the stick commands for one physics step at simulation time `t`, or null when the planner should drive: the
   * hopper is full, and the planner goes to launch. The dog takes over again when the hopper is empty.
   */
  drive(sim: Sim, t: number, dt: number): Inputs | null {
    const n = sim.carried.length;
    if (n >= sim.cfg.capacity) this.scoring = true; else if (n === 0) this.scoring = false;
    // In AUTO the robot's script runs until it has launched the preloaded balls. Then the dog chases. After that the
    // script's poses are stale, so a robot that fills up in AUTO waits for TELEOP, where the planner launches.
    if (sim.phase === 'auto' && !this.chased && n > 0) { this.state = 'the AUTO script launches the preload'; return null; }
    if (this.scoring) { if (sim.phase === 'auto') { this.state = 'hopper full: waits for TELEOP'; return NO_INPUT; } this.state = 'hopper full: the planner launches'; return null; }
    this.chased = true;
    // Drift: about 1 cm and 0.3 degrees of wander per 10 s of driving.
    const sp = sim.telemetry.speed, k = Math.sqrt(dt) * (0.2 + sp);
    this.bias.x = clamp(this.bias.x + (Math.random() - 0.5) * 0.004 * k, -0.04, 0.04); this.bias.y = clamp(this.bias.y + (Math.random() - 0.5) * 0.004 * k, -0.04, 0.04);
    this.bias.th = clamp(this.bias.th + (Math.random() - 0.5) * 0.002 * k, -0.02, 0.02);
    if (this.escapeFor > 0) { this.escapeFor -= dt; this.state = 'stuck: backing out'; return { ...NO_INPUT, forward: -0.7, turnRight: 0.5 * this.escapeTurn }; }
    const r = this.reply, tg = r && t - r.t < 0.6 ? r.target : null;
    if (!this.online) { this.state = 'server offline'; return NO_INPUT; }
    if (!tg) { this.stallFor = 0; this.path = []; this.state = 'searching'; return { ...NO_INPUT, turnRight: turnFor(SEARCH_RATE, sim.robot.angvel().y) }; }
    // Steer at the target predicted to now, not to the capture time of the frame.
    const o = this.odometry(sim), age = t - r!.t, dx = tg.x + tg.vx * age - o.x, dy = tg.y + tg.vy * age - o.y;
    // The path: from where the robot believes it is, around the FIELD elements and the other robots, to the ball.
    const here = fromDog(o.x, o.y), ball = fromDog(o.x + dx, o.y + dy), R = Math.hypot(sim.cfg.length, sim.cfg.width) / 2;
    if (t >= this.replanAt) {
      this.replanAt = t + 0.15;
      const robots: Capsule[] = sim.otherRobots().map(q => ({ a: q, b: q, r: q.r, soft: true }));
      // A ball against the HIVE frame: line up outside the frame's buffer, then drive straight in.
      const ap = ballApproach(ball, R, sim.cfg.length / 2);
      const staged = ap !== null && ap !== 'open' && Math.hypot(ap.stage.x - here.x, ap.stage.z - here.z) > 0.12;
      this.path = staged ? [...planPath(here, ap.stage, R, [...fieldObstacles(), ...robots]), ball] : ap !== null && ap !== 'open' ? [here, ball] : planPath(here, ball, R, [...fieldObstacles(), ...robots]);
    }
    const path = [here, ...this.path.slice(1)], left = pathLength(path), detour = path.length > 2;
    // Aim at a point a little way along the path. On the last straight leg that is the ball itself.
    const aim = detour ? pointAlong(path, Math.min(0.35, left)) : ball, ad = toDog(aim.x, aim.z), ax = ad.x - o.x, ay = ad.y - o.y;
    const f = ax * Math.cos(o.th) + ay * Math.sin(o.th), l = -ax * Math.sin(o.th) + ay * Math.cos(o.th), dist = left, err = wrap(Math.atan2(l, f));
    // Around a corner the robot strafes as well as turns, so that it does not cut the corner while it swings its nose.
    const align = Math.max(0, Math.cos(err)) ** 3, forward = clamp(1.4 * dist, 0.3, 0.9) * align, side = Math.hypot(f, l) || 1e-6;
    const strafeRight = detour ? clamp(-1.6 * (l / side), -0.7, 0.7) * (1 - align) : dist < 0.9 ? clamp(-3 * l, -0.6, 0.6) * align : 0;
    // A robot that pushes on something and does not move is stuck on a FIELD element or another robot.
    this.stallFor = forward > 0.25 && sp < 0.06 ? this.stallFor + dt : 0;
    if (this.stallFor > 0.9) { this.stallFor = 0; this.escapeFor = 0.7; this.escapeTurn = Math.random() < 0.5 ? -1 : 1; }
    this.state = `chasing ${tg.color ?? '?'} #${tg.id}, ${dist.toFixed(2)} m${detour ? ' around an obstacle' : ''}`;
    return { ...NO_INPUT, forward, turnRight: turnFor(clamp(4 * err, -2.5, 2.5), sim.robot.angvel().y), strafeRight };
  }
}

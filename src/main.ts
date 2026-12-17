import RAPIER from '@dimforge/rapier3d-compat';
import { readInput, type Frame } from './input';
import { AUTO_SCRIPTS, autoFor, previewScript } from './auto/script';
import { BOT_IDS, REF_ERR, startSide, assignDriver, defaultBot, metaBot, describe, loadBots, robotConfig, sanitize, saveBots, type BotSetup, type DriverKind } from './setup';
import { MatchAudio } from './audio';
import { Coach } from './auto/coach';
import { Referee } from './ref/referee';
import { Review, clockText } from './review';
import { TraceRecorder } from './trace';
import { CAMERAS, View, type CameraMode } from './render/view';
import { RP } from './sim/config';
import { fmtPos, fmtSpeed, getUnits, massFromInput, massToInput, setUnits, sizeFromInput, sizeToInput, speedFromInput, speedToInput, type Units } from './units';
import { cameraSightings } from './sim/camera';
import { AutoDog, fromDog } from './autodog';
import { DEFAULT_MOUNT, REALISM, RobotCam, type CamMount } from './render/robotcam';
import { DT, NO_INPUT, Sim, type AllianceScore, type Inputs, type MatchMode } from './sim/world';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = (s: number) => (Number.isFinite(s) ? `${Math.floor(Math.ceil(s) / 60)}:${String(Math.ceil(s) % 60).padStart(2, '0')}` : '--:--');

await RAPIER.init();
const banner = $('banner'); let loadMsg: string | null = null;
const canvas = $<HTMLCanvasElement>('c'), view = new View(canvas, m => { loadMsg = m; });
const stageSel = $<HTMLSelectElement>('stage'), modeSel = $<HTMLSelectElement>('mode'), camSel = $<HTMLSelectElement>('camera'), refSel = $<HTMLSelectElement>('referee');
const audio = new MatchAudio(), soundSel = $<HTMLSelectElement>('sound'); soundSel.onchange = () => { audio.enabled = soundSel.value === 'on'; soundSel.blur(); };

// Every MATCH has two full alliances: R0, R1, B0, and B1. Each robot has its own setup, edited in the robot config popup.
const bots: BotSetup[] = loadBots();
let units: Units = getUnits(); const unitsSel = $<HTMLSelectElement>('units'); unitsSel.value = units;
unitsSel.onchange = () => { units = unitsSel.value as Units; setUnits(units); unitsSel.blur(); paintBots(); if (editing >= 0) openConfig(editing); };
let sim: Sim; let seed = 1; let startAt = 0; let recorder: TraceRecorder; let traceSaved = false; let coaches: Coach[] = [], referee: Referee | null = null;
const review = new Review(view, () => sim, canvas); let finalClosed = false;

// ---------- robot camera and auto dog ----------
// The focus robot carries a ball camera. Its frames go to the auto dog server, and the dog can drive the robot in TELEOP.
const robotCam = new RobotCam($<HTMLCanvasElement>('dogfeed')), dog = new AutoDog(), mount: CamMount = { ...DEFAULT_MOUNT };
const dogOver = $<HTMLCanvasElement>('dogover').getContext('2d')!; dogOver.canvas.width = robotCam.w; dogOver.canvas.height = robotCam.h;
const dogOn = $<HTMLInputElement>('dogon'), dogReal = $<HTMLSelectElement>('dogreal'), dogColor = $<HTMLSelectElement>('dogcolor');
/** Simulation time in seconds since the last reset: the time stamp of each camera frame. */
let simClock = 0, lastCam = 0;
const DOG_HEX: Record<string, number> = { Y: 0xf2c81e, R: 0xd8261c, B: 0x1f4fd8 }, DOG_CSS: Record<string, string> = { Y: '#ffe14a', R: '#ff5a4d', B: '#5a8cff' };
for (const [id, key, unit, digits] of [['doghfov', 'hFovDeg', '°', 0], ['dogpitch', 'pitchDeg', '°', 0], ['dogheight', 'height', ' m', 2], ['dogfwd', 'forward', ' m', 2]] as const) {
  const el = $<HTMLInputElement>(id), show = () => { mount[key] = Number(el.value); $(`${id}v`).textContent = `${Number(el.value).toFixed(digits)}${unit}`; };
  el.value = String(mount[key]); el.oninput = show; el.onchange = () => el.blur(); show();
}
dog.enabled = dogOn.checked; dogOn.onchange = () => { dog.enabled = dogOn.checked; dogOn.blur(); };
dog.color = dogColor.value; dogColor.onchange = () => { dog.color = dogColor.value; dogColor.blur(); }; dogReal.onchange = () => dogReal.blur();
$('dogbig').onclick = () => { $('dogcam').classList.toggle('big'); };
// Auto run: the MATCH starts by itself after a reset, and the FIELD resets by itself after the final score.
const dogRoom = $<HTMLSelectElement>('dogroom'); dogRoom.onchange = () => { view.setRoom(dogRoom.value as 'hall' | 'practice'); dogRoom.blur(); };
const dogAuto = $<HTMLInputElement>('dogauto'); dogAuto.checked = localStorage.getItem('dogAutoRun') !== 'off'; dogAuto.onchange = () => { localStorage.setItem('dogAutoRun', dogAuto.checked ? 'on' : 'off'); dogAuto.blur(); };
let resetAt = performance.now(), postAt = 0;
/** Draws what the auto dog found over the camera frame, marks its tracks on the FIELD, and writes the status line. */
function paintDog(me: Sim) {
  const g = dogOver, r = dog.reply; g.clearRect(0, 0, robotCam.w, robotCam.h); g.lineWidth = 3; g.font = '600 22px ui-monospace, Menlo, monospace';
  // A blob that the size check rejects, such as a ball on another robot, gets a gray dashed circle.
  for (const d of r?.detections ?? []) { g.strokeStyle = d.raised ? '#b9bfc9' : DOG_CSS[d.color] ?? '#fff'; g.setLineDash(d.raised ? [8, 8] : []); g.beginPath(); g.arc(d.u, d.v, d.r + 5, 0, 2 * Math.PI); g.stroke(); g.fillStyle = g.strokeStyle; g.fillText(d.raised ? 'not on floor' : d.color, d.u + d.r + 9, d.v + 7); }
  g.setLineDash([]);
  const tg = r?.target ? fromDog(r.target.x, r.target.y) : null, px = tg ? robotCam.project(tg.x, 0.036, tg.z) : null;
  if (px) { g.strokeStyle = '#fff'; g.beginPath(); g.moveTo(px[0] - 34, px[1]); g.lineTo(px[0] + 34, px[1]); g.moveTo(px[0], px[1] - 34); g.lineTo(px[0], px[1] + 34); g.stroke(); g.fillStyle = '#fff'; g.fillText(`target #${r!.target!.id}`, px[0] + 40, px[1] - 12); }
  const p = me.robot.translation();
  view.showDog((r?.tracks ?? []).map(t => ({ ...fromDog(t.x, t.y), color: DOG_HEX[t.color ?? ''] ?? 0xffffff, confirmed: t.confirmed })), tg, tg && dog.enabled ? { x: p.x, z: p.z } : null, dog.enabled ? dog.path : []);
  const inFrame = [...me.balls.values()].filter(b => { const t = b.body.translation(); return t.y < 0.12 && Math.abs(t.x) < 1.8 && Math.abs(t.z) < 1.8 && robotCam.project(t.x, t.y, t.z); }).length;
  $('dogstat').textContent = dog.online
    ? `Detector: ${r?.detections.length ?? 0} blobs (${r?.detections.filter(d => d.raised).length ?? 0} not on the floor), ${inFrame} floor balls in the frame · ${(r?.tracks ?? []).filter(t => t.confirmed).length} confirmed tracks · ${(dog.latency * 1000).toFixed(0)} ms per frame · ${dog.enabled ? (me.phase === 'teleop' || me.phase === 'auto' ? dog.state : me.phase === 'pre' ? 'waits for the start' : 'waits') : 'the dog is not driving'}`
    : 'The auto dog server is offline, so the frames are not processed. Start it: python -m autodog.simserver (in BioBuzzAutoDog/python).';
}
/** The robot that the HUD, the chase camera, and the shot preview follow: the first robot with a human driver, or R0. */
const focus = () => Math.max(0, bots.findIndex(b => b.driver !== 'planner'));
const settings = () => ({ match: modeSel.value, stage: stageSel.value, referee: refSel.value, ...Object.fromEntries(bots.map((b, i) => [BOT_IDS[i], `plate ${b.plate} · ${describe(b)}`])) });
/** Saves the trace into the repository's traces/ folder through the dev server. */
async function saveTrace() { try { const res = await fetch(`/api/trace/${recorder.trace.name}`, { method: 'POST', body: JSON.stringify(recorder.trace) }); sim.say(res.ok ? `Trace saved: traces/${recorder.trace.name}.json` : 'Review the match to annotate it. Export saves the trace as a file.'); } catch { sim.say('Review the match to annotate it. Export saves the trace as a file.'); } }
/** Adds this finished MATCH to the site's live counter. The dev server has no counter, so a failure is silent. */
async function countMatch() { try { const res = await fetch('/api/matches', { method: 'POST' }); if (!res.ok) return; const { count } = await res.json() as { count: number }; sim.say(`That was simulated match ${count.toLocaleString('en-US')} on this site.`); } catch { /* No counter here. */ } }
/** Starts the MATCH after the announcer's "3-2-1-go". */
function startMatch() { if (sim.phase !== 'pre' || startAt) return; closeConfig(); if (!audio.enabled) { sim.start(); return; } audio.play('start_countdown'); startAt = performance.now() + 3000; }
function reset() {
  sim = new Sim(RAPIER, undefined, modeSel.value as MatchMode, seed++, { opponent: true, partners: true, playoff: stageSel.value === 'playoff', configFor: (a, slot) => robotConfig(bots[(a === 'red' ? 0 : 2) + slot]) });
  // Every robot has a Coach: it runs the robot's AUTO script, and the planner in TELEOP unless a controller drives the robot.
  coaches = sim.robots.map((_, i) => { const c = new Coach(), b = bots[i]; c.flowerStartSec = b.flowerStartSec; c.defense = b.defense; c.autoOverride = b.auto === 'default' || b.auto === 'none' ? null : b.auto; return c; });
  referee = refSel.value === 'off' ? null : new Referee(); // The referee calls PINS (G421) by the fixed rule.
  view.plates = bots.map(b => b.plate); review.plates = Object.fromEntries(bots.map((b, i) => [BOT_IDS[i], b.plate]));
  Object.assign(window, { sim, coaches, dog }); startAt = 0; review.exit(); review.notes = []; traceSaved = false; finalClosed = false;
  recorder = new TraceRecorder(sim, settings()); paintBots(); dog.restart(); simClock = 0; resetAt = performance.now(); postAt = 0;
}

// ---------- robot config ----------
let editing = -1;
const bc = { plate: $<HTMLInputElement>('bcplate'), driver: $<HTMLSelectElement>('bcdriver'), drive: $<HTMLSelectElement>('bcdrive'), shooter: $<HTMLSelectElement>('bcshooter'), auto: $<HTMLSelectElement>('bcauto'), plan: $<HTMLSelectElement>('bcplan'), rpm: $<HTMLInputElement>('bcrpm'), size: $<HTMLInputElement>('bcsize'), mass: $<HTMLInputElement>('bcmass'), intake: $<HTMLSelectElement>('bcintake'), ends: $<HTMLSelectElement>('bcends'), defense: $<HTMLSelectElement>('bcdefense'), elev: $<HTMLInputElement>('bcelev'), azim: $<HTMLInputElement>('bcazim'), speed: $<HTMLInputElement>('bcspeed'), intakeP: $<HTMLInputElement>('bcintakep') };
/** Lists the AUTO plans for one start position. A plan named for the other position starts from the wrong wall, so the list leaves it out. */
const autoOptions = (i: number) => { const side = startSide(i), other = side === 'right' ? 'left_' : 'right_';
  return `<option value="default">Default: ${side} harvest</option>` + Object.entries(AUTO_SCRIPTS).filter(([k]) => !k.startsWith(other)).map(([k, r]) => `<option value="${k}" title="${r.description}">${k.replace(/_/g, ' ')}</option>`).join('') + `<option value="none">None</option>`; };
const gear = (i: number) => `<button class="gear" data-bot="${i}" title="Robot config for ${bots[i].plate}">&#9881;</button>`;
/** Draws the robot rows in the scoreboard and in the setup panel. Called when a setup changes, not on every frame, so that the gear buttons stay clickable. */
function paintBots() {
  $('tred').innerHTML = [0, 1].map(i => `<div>${bots[i].plate}${gear(i)}</div>`).join(''); $('tblue').innerHTML = [2, 3].map(i => `<div>${gear(i)}${bots[i].plate}</div>`).join('');
  $('botlist').innerHTML = bots.map((b, i) => `<div class="bot"><b style="background:var(--${i < 2 ? 'red' : 'blue'})">${b.plate}</b><span title="${describe(b, units)}">${describe(b, units)}</span>${gear(i)}</div>`).join('');
  document.querySelectorAll<HTMLButtonElement>('button.gear').forEach(el => { el.onclick = () => openConfig(Number(el.dataset.bot)); });
}
/** Opens the robot config popup. Setups change only before a MATCH or after it, because a change rebuilds the FIELD. */
function openConfig(i: number) {
  if (review.active || (sim.phase !== 'pre' && sim.phase !== 'post') || startAt) return; editing = i; const b = bots[i];
  $('bchead').textContent = `Robot config: ${b.plate} (${BOT_IDS[i]}), ${i < 2 ? 'red' : 'blue'} alliance, ${startSide(i)} start`; bc.auto.innerHTML = autoOptions(i);
  bc.plate.value = b.plate; bc.driver.value = b.driver; bc.drive.value = b.stickFrame; bc.shooter.value = b.shooter; bc.auto.value = b.auto; bc.plan.value = String(b.flowerStartSec); bc.rpm.value = String(b.driveRpm); bc.size.value = String(sizeToInput(b.sizeIn, units)); bc.mass.value = String(massToInput(b.massLb, units)); $('bcsizelabel').textContent = `Chassis, square, ${units === 'us' ? 'in.' : 'cm'}`; $('bcmasslabel').textContent = `Mass, ${units === 'us' ? 'lb' : 'kg'}`; bc.intake.value = b.dualIntake ? 'dual' : 'front'; bc.ends.value = b.dualShooter ? 'both' : 'one'; bc.defense.value = b.defense; bc.elev.value = String(b.errElevDeg); bc.azim.value = String(b.errAzimDeg); bc.speed.value = String(speedToInput(b.errSpeed, units)); bc.intakeP.value = String(Math.round(100 * b.intakeP)); $('bcspeedlabel').textContent = `Launch speed, ${units === 'us' ? 'ft/s' : 'm/s'}`;
  bc.driver.disabled = i >= 2; $('bcdriverow').classList.toggle('hidden', b.driver === 'planner');
  $('bcnote').textContent = i >= 2 ? 'The planner drives the blue robots.' : 'A controller drives one robot. If another robot has the controller that you pick, that robot goes back to the planner.';
  $('botcfg').classList.remove('hidden');
}
function closeConfig() { editing = -1; $('botcfg').classList.add('hidden'); }
/** Reads the popup into the setup, saves it, and rebuilds the FIELD with it. */
function applyConfig() {
  if (editing < 0) return; const i = editing, b = bots[i];
  Object.assign(b, { plate: bc.plate.value, stickFrame: bc.drive.value, shooter: bc.shooter.value, auto: bc.auto.value, flowerStartSec: Number(bc.plan.value), driveRpm: Number(bc.rpm.value), sizeIn: sizeFromInput(Number(bc.size.value), units), massLb: massFromInput(Number(bc.mass.value), units), dualIntake: bc.intake.value === 'dual', dualShooter: bc.ends.value === 'both', defense: bc.defense.value, errElevDeg: Number(bc.elev.value), errAzimDeg: Number(bc.azim.value), errSpeed: speedFromInput(Number(bc.speed.value), units), intakeP: Number(bc.intakeP.value) / 100 });
  assignDriver(bots, i, bc.driver.value as DriverKind); bots[i] = sanitize(bots[i], i); saveBots(bots); reset(); openConfig(i);
}
for (const el of Object.values(bc)) { el.onchange = applyConfig; for (const ev of ['keydown', 'keyup']) el.addEventListener(ev, e => e.stopPropagation()); }
// The 1x, 3x, and 5x chips fill in the reference launcher's errors times that factor.
document.querySelectorAll<HTMLButtonElement>('[data-err]').forEach(el => { el.onclick = () => { const k = Number(el.dataset.err); bc.elev.value = String(+(REF_ERR.errElevDeg * k).toFixed(2)); bc.azim.value = String(+(REF_ERR.errAzimDeg * k).toFixed(2)); bc.speed.value = String(speedToInput(+(REF_ERR.errSpeed * k).toFixed(3), units)); applyConfig(); }; });
$('bcdone').onclick = closeConfig; const applyPreset = (make: (i: number) => BotSetup) => { if (editing < 0) return; const i = editing, keep = { plate: bots[i].plate, driver: bots[i].driver, stickFrame: bots[i].stickFrame }; bots[i] = { ...make(i), ...keep }; saveBots(bots); reset(); openConfig(i); };
$('bcdefault').onclick = () => applyPreset(metaBot); $('bcbaseline').onclick = () => applyPreset(defaultBot);
// A click on the FIELD floor reports the position in the log, in the coordinate system that the floor labels show.
// In the review, a click on a robot adds a note instead, and the position goes to the review bar.
canvas.addEventListener('click', e => {
  if (review.active && view.pickRobot(e.clientX, e.clientY) !== null) return; const q = view.pickFloor(e.clientX, e.clientY); if (!q) return;
  const text = `Field position: ${fmtPos(q.x, q.y, units)}`;
  if (review.active) $('nsaved').textContent = text; else sim.say(text);
});
canvas.addEventListener('contextmenu', e => { e.preventDefault(); const i = view.pickRobot(e.clientX, e.clientY); if (i !== null) openConfig(i); });

reset();
// Entering the review saves the trace first, so that annotations always have their trace on disk.
const openReview = () => { closeConfig(); void saveTrace(); review.enter(recorder.trace); };
$('reviewbtn').onclick = openReview;
modeSel.onchange = reset; refSel.onchange = reset; stageSel.onchange = reset; $('reset').onclick = reset; $('start').onclick = startMatch;
camSel.onchange = () => { view.mode = camSel.value as CameraMode; };
for (const el of [modeSel, camSel, refSel, stageSel]) el.addEventListener('change', () => el.blur());

/** Rotates stick input from the driver's point of view into the frame of robot `i`. */
function fieldCentric(inp: Inputs, i: number): Inputs {
  const v = sim.view(i), side = v.alliance === 'red' ? 1 : -1, f = inp.forward * side, s = inp.strafeRight * side, th = v.heading;
  return { ...inp, forward: f * Math.cos(th) - s * Math.sin(th), strafeRight: f * Math.sin(th) + s * Math.cos(th) };
}

type ScoreKey = Exclude<keyof AllianceScore, 'rp' | 'total'>;
const ROWS: [string, ScoreKey][] = [['LEAVE', 'leave'], ['AUTO PARK', 'autoPark'], ['AUTO TIPS', 'autoTips'], ['TELEOP TIPS', 'teleopTips'], ['In CELL', 'cell'], ['FLOWERS', 'flower'], ['Bottom NECTAR', 'bottomNectar'], ['GARDEN', 'garden'], ['PARK', 'park'], ['Opponent FOULS', 'fouls']];
const RP_ROWS: [string, keyof AllianceScore['rp']][] = [['SWARM RP', 'swarm'], ['POLLINATOR 1 RP', 'pollinator1'], ['POLLINATOR 2 RP', 'pollinator2']];
/** Builds the rows of an FTC-style score table: red at one side, the category in the middle, blue at the other side. A trace without a breakdown shows dashes. */
function scoreRows(r: AllianceScore | null, b: AllianceScore | null, totals: { red: number; blue: number }, final: boolean) {
  const row = (cls: string, n: string, x: string | number, y: string | number) => `<tr class="${cls}"><td class="r">${x}</td><td>${n}</td><td class="b">${y}</td></tr>`;
  let html = row('head', '', 'RED', 'BLUE') + ROWS.map(([n, k]) => row('', n, r?.[k] ?? '–', b?.[k] ?? '–')).join('') + row('total', 'TOTAL', totals.red, totals.blue);
  if (r && b && !sim.options.playoff) {
    html += RP_ROWS.map(([n, k], i) => row(i ? 'rprow' : 'rprow sep', n, r.rp[k] ? '+1' : '', b.rp[k] ? '+1' : '')).join('');
    if (final) {
      const result = (mine: number, theirs: number) => (mine > theirs ? RP.win : mine === theirs ? RP.tie : 0), bonus = (q: AllianceScore) => RP_ROWS.filter(([, k]) => q.rp[k]).length;
      const wr = result(r.total, b.total), wb = result(b.total, r.total), label = r.total === b.total ? 'TIE RP' : 'WIN RP';
      html += row('rprow', label, wr ? `+${wr}` : '', wb ? `+${wb}` : '') + row('total', 'RANKING POINTS', wr + bonus(r), wb + bonus(b));
    }
  }
  return html;
}
function hud(pads: Frame['pads']) {
  // In the review, the scoreboard, the clock, and the score table show the trace frame at the cursor.
  const f = review.frame, r = f ? f.scores?.red ?? null : sim.score('red'), b = f ? f.scores?.blue ?? null : sim.score('blue');
  const totals = f ? f.score : { red: r!.total, blue: b!.total }, phase = (f ? f.phase : sim.phase) as Sim['phase'], clock = f ? f.clock : sim.timer;
  $('sred').textContent = String(totals.red); $('sblue').textContent = String(totals.blue);
  $('clock').textContent = f ? clockText(clock) : fmt(clock);
  const flowersOpen = f ? phase === 'teleop' && clock <= 60 : sim.flowersUnlocked;
  $('phase').textContent = { pre: 'Ready', auto: 'AUTO', transition: 'Transition', teleop: sim.mode === 'practice' ? 'Practice' : flowersOpen ? 'TELEOP · FLOWERS open' : 'TELEOP', post: 'Final' }[phase];
  document.body.classList.toggle('playing', !f && (sim.phase === 'auto' || sim.phase === 'transition' || sim.phase === 'teleop' || startAt > 0));
  $('scoretable').innerHTML = scoreRows(r, b, totals, phase === 'post');
  // At the end of the MATCH, a results card shows the final score, the breakdown, and the ranking points.
  const showFinal = !f && sim.phase === 'post' && !finalClosed; $('final').classList.toggle('hidden', !showFinal); $('left').classList.toggle('hidden', showFinal);
  if (showFinal && r && b && $('final').dataset.key !== `${r.total}-${b.total}`) {
    const win = r.total > b.total ? 'RED WINS' : b.total > r.total ? 'BLUE WINS' : 'TIE', bg = r.total > b.total ? 'var(--red)' : b.total > r.total ? 'var(--blue)' : '#5b6370';
    $('final').dataset.key = `${r.total}-${b.total}`;
    $('final').innerHTML = `<div class="win" style="background:${bg}">${win}</div><div class="big"><div style="background:var(--red)">${r.total}</div><div style="background:var(--blue)">${b.total}</div></div>` +
      `<div class="body"><table class="ftc">${scoreRows(r, b, totals, true)}</table><div class="btns"><button id="freview" class="primary">Review and annotate (V)</button><button id="fclose">Close</button></div><div style="color:var(--dim);margin-top:6px;text-align:center">Press R to reset the field.</div></div>`;
    $('freview').onclick = openReview; $('fclose').onclick = () => { finalClosed = true; };
  }
  // The bottom bar follows the focus robot: the first robot with a human driver, or R0.
  const me = sim.view(focus());
  $('carry').innerHTML = Array.from({ length: me.cfg.capacity }, (_, i) => `<i class="${me.carried[i] ?? ''}"></i>`).join('');
  const near = me.reachableFlower();
  // The camera matters in AUTO, where it gives the "ok to shoot" signal. The readout shows what it reads right now.
  const seen = cameraSightings(me).filter(q => q.alliance === me.alliance), cam = seen.length ? seen.map(q => `${q.cell} CELL ${q.raised ? 'raised' : 'not raised'}, ${q.tags} tags`).join('; ') : 'no tags';
  $('telemetry').textContent = `${bots[focus()].plate} · ${fmtSpeed(me.telemetry.speed, units)} · ${me.telemetry.busVoltage.toFixed(1)} V · TIPS ${sim.hives[me.alliance].tips} · NECTAR stash ${sim.stash[me.alliance]}${near ? ` · ${near.id} FLOWER in reach` : ''} · CAM ${cam}${(referee?.pins ?? []).map(q => ` · PIN on ${q.pinner.toUpperCase()} ${q.count.toFixed(1)} s${q.paused ? ' (paused)' : ''}`).join('')}`;
  $('log').innerHTML = sim.messages.slice(-4).map(m => `<div>${m.text}</div>`).join('') || '<div>—</div>';
  $('pad').textContent = [0, 1].map(k => { const who = bots.find(q => q.driver === `pad${k + 1}`); return `Controller ${k + 1}: ${pads[k] ? pads[k]!.id.slice(0, 22) : 'not connected'}${who ? `, drives ${who.plate}` : ''}`; }).join(' · ');
  const humans = bots.filter(q => q.driver !== 'planner').map(q => q.plate), who = humans.length ? `Drivers of ${humans.join(' and ')}, you have the controls. The planner drives the other robots.` : 'The planner drives every robot.';
  const text = loadMsg ?? (startAt ? 'This MATCH begins in 3, 2, 1…'
    : sim.phase === 'pre' ? `Press START or Enter to begin<small>Click a gear icon or right-click a robot to configure it. The dashed orange line is the AUTO script of ${bots[focus()].plate}.</small>`
    : sim.phase === 'transition' ? `Drivers, pick up your controllers<small>${who}</small>`
    : null);
  banner.classList.toggle('hidden', !text || editing >= 0); if (text) banner.innerHTML = text;
  $('start').classList.toggle('hidden', sim.phase !== 'pre');
}

let last = performance.now(), acc = 0, frame = 0, autoPlan: ReturnType<typeof previewScript> | null = null, autoPlanKey = '';
function tick(now: number) {
  const frameDt = (now - last) / 1000; acc = Math.min(acc + frameDt, 0.05); last = now;
  const inF = readInput();
  if (inF.reset) reset(); if (inF.start) startMatch();
  if (dogAuto.checked && !review.active && editing < 0) {
    if (sim.phase === 'pre' && !startAt && !loadMsg && now - resetAt > 1500) startMatch();
    if (sim.phase === 'post') { postAt ||= now; if (now - postAt > 8000) reset(); }
  }
  if (inF.mark && recorder.trace.frames.length) { const fr = recorder.trace.frames[recorder.trace.frames.length - 1]; review.mark(recorder.trace, fr.t); sim.say(`Marked t=${fr.t.toFixed(1)} s. Press V to review.`); }
  if (inF.review) { if (review.active) review.exit(); else openReview(); }
  if (sim.phase === 'post' && !traceSaved) { traceSaved = true; void saveTrace(); void countMatch(); }
  if (review.active) { review.tick(frameDt); acc = 0; if (frame++ % 6 === 0) hud(inF.pads); requestAnimationFrame(tick); return; }
  if (startAt && now >= startAt) { startAt = 0; sim.start(); }
  for (const e of sim.events.splice(0)) audio.play(e);
  if (inF.camera) { view.cycleCamera(); camSel.value = view.mode; }
  const fi = focus();
  while (acc >= DT) {
    // AUTO always runs the robot's script (G401 allows no driver input). In TELEOP, a controller or the planner drives.
    const inAuto = sim.phase === 'auto', inputs: Inputs[] = [], flags: boolean[] = [], drivers: (Coach | null)[] = [];
    bots.forEach((b, i) => {
      const human = !inAuto && b.driver !== 'planner', pad = human ? inF.pads[b.driver === 'pad1' ? 0 : 1]?.inputs ?? NO_INPUT : NO_INPUT;
      if (human) inputs.push(b.stickFrame === 'field' ? fieldCentric(pad, i) : pad);
      else {
        // The auto dog drives the focus robot in AUTO and TELEOP while its hopper has room. The planner is not called in those steps: it would see no progress on its own goals.
        const d = dog.enabled && i === fi && (sim.phase === 'teleop' || sim.phase === 'auto') ? dog.drive(sim.view(i), simClock, DT) : null;
        inputs.push(d ?? (inAuto && b.auto === 'none' ? NO_INPUT : coaches[i].update(sim.view(i), DT)));
      }
      flags.push(!human); drivers.push(human ? null : coaches[i]);
    });
    sim.step(inputs, flags); referee?.update(sim, DT); recorder.record(sim, drivers, DT); acc -= DT; simClock += DT;
  }
  // The shot preview and the planned path belong to the focus robot. A human driver gets the preview, and a program gets the path.
  const me = sim.view(fi), humanNow = bots[fi].driver !== 'planner' && sim.phase !== 'auto', next = me.carried[0], dual = me.cfg.shooter.type === 'dual';
  const kind = !next ? null : dual ? (me.carried.includes('pollen') ? 'pollen' : 'nectar') : next === 'pollen' ? 'pollen' : 'nectar';
  view.sync(me, kind, humanNow ? null : sim.phase === 'auto' ? coaches[fi].script?.path ?? null : coaches[fi].executor.path);
  // Project the focus robot's AUTO trajectory onto the FIELD before and during AUTO.
  const name = bots[fi].auto === 'default' ? autoFor(me, 'cycle_and_park') : bots[fi].auto, script = AUTO_SCRIPTS[name], showPlan = !!script && (sim.mode === 'full' || sim.mode === 'auto') && (sim.phase === 'pre' || sim.phase === 'auto');
  if (showPlan && sim.phase === 'pre') { const p = me.robot.translation(); autoPlan = previewScript(script, me.alliance, { x: p.x, z: p.z }, Math.hypot(me.cfg.length, me.cfg.width) / 2); autoPlanKey = `${name}:${fi}:${seed}`; }
  view.showAutoPlan(showPlan ? autoPlan : null, autoPlanKey);
  // The robot camera runs at 30 frames per second. Each frame is shown, and sent to the auto dog server if it is free.
  if (now - lastCam >= 1000 / 30 - 3 && !robotCam.busy) {
    lastCam = now; const level = REALISM[dogReal.value as keyof typeof REALISM], pose = dog.odometry(me), t = simClock, m = { ...mount };
    void view.renderRobotCam(robotCam, me, m, level, t).then(() => { void dog.send(robotCam.pixels, robotCam.w, robotCam.h, pose, t, m, level.jpeg); paintDog(me); });
  }
  if (frame++ % 6 === 0) hud(inF.pads);
  requestAnimationFrame(tick);
}
void CAMERAS; requestAnimationFrame(tick);

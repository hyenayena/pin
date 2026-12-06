'use strict';
// The pin's eyes, drawn the way yenapin's eyes.c draws them: key poses over a loop, every number on a damped spring
// (bouncy as the emotion asks), blinks, small glances and breathing on top. Keep the two in step.

const POSE = {
	open: [0, 1, 1, 0.01],
	w: [24, 170, 92, 1],
	h: [16, 190, 104, 1],
	r: [0, 1, 0.9, 0.01],
	tilt: [-45, 45, 0, 1],
	top: [0, 0.95, 0, 0.01],
	bottom: [0, 0.95, 0, 0.01],
	gx: [-1, 1, 0, 0.01],
	gy: [-1, 1, 0, 0.01],
	shine: [0, 1, 0.8, 0.01],
	gap: [60, 260, 150, 1],
	pupil: [0, 0.9, 0.5, 0.01],
	y: [-80, 80, 0, 1],
	x: [-80, 80, 0, 1],
	asym: [-1, 1, 0, 0.01],
	wink: [-1, 1, 0, 0.01],
	heart: [0, 1, 0, 0.01],
	star: [0, 1, 0, 0.01],
	ko: [0, 1, 0, 0.01],
	tear: [0, 1, 0, 0.01],
	shake: [0, 12, 0, 0.1],
};
const LABELS = {
	open: 'Open', w: 'Width', h: 'Height', r: 'Round', tilt: 'Brow', top: 'Upper lid', bottom: 'Lower lid', gx: 'Look ←→',
	gy: 'Look ↑↓', shine: 'Shine', gap: 'Spacing', pupil: 'Pupil', y: 'Move ↑↓', x: 'Move ←→', asym: 'Lopsided', wink: 'Wink L / R',
	heart: 'Heart eyes', star: 'Stars', ko: 'Knocked out', tear: 'Tear', shake: 'Shake',
};
const FIELDS = Object.keys(POSE);
const COLOR_FIELDS = ['cr', 'cg', 'cb'];
const GAZE_X = 12;
const GAZE_Y = 8;
const SIZE = 466;
const LAYOUT = {cy: 225, s: 1.5}; // the pin's home
const C_HEART = '#ff3d6e';
const C_STAR = '#ffc93c';
const C_TEAR = '110,198,255';

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smoothstep = x => x * x * (3 - 2 * x);
const rnd = (lo, hi) => lo + (hi - lo) * Math.random();

function rgbOf(hex) {
	const v = parseInt(hex.slice(1), 16);
	return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

function keyValues(e, k) {
	const [r, g, b] = rgbOf(e.color);
	return {...Object.fromEntries(FIELDS.map(f => [f, k[f]])), cr: r, cg: g, cb: b};
}

function sample(e, t) {
	const n = e.keys.length;
	if (n === 1) return keyValues(e, e.keys[0]);
	t = ((t % e.loop) + e.loop) % e.loop;
	let a = n - 1;
	for (let i = 0; i < n; i++) if (e.keys[i].t <= t) a = i;
	const ka = e.keys[a];
	const kb = e.keys[(a + 1) % n];
	let t0 = ka.t;
	let t1 = kb.t;
	if (a === n - 1) t1 += e.loop;
	if (t < t0) t += e.loop;
	const span = t1 - t0;
	let u = span > 0.0001 ? clamp((t - t0) / span, 0, 1) : 1;
	if (kb.ease !== 'linear') u = smoothstep(u);
	const va = keyValues(e, ka);
	const vb = keyValues(e, kb);
	const out = {};
	for (const f of [...FIELDS, ...COLOR_FIELDS]) out[f] = va[f] + (vb[f] - va[f]) * u;
	return out;
}

// A damped spring in small fixed steps; zeta 1 settles without overshoot, below 1 it springs past and back.
function spring(s, target, omega, zeta, dt) {
	const step = 0.004;
	while (dt > 0) {
		const h = Math.min(dt, step);
		s.v += (-2 * zeta * omega * s.v - omega * omega * (s.x - target)) * h;
		s.x += s.v * h;
		dt -= h;
	}
}

// One eye's size and centre, as eyes.c's eye_of().
function geom(v, side, s, dx, dy, blink, breath) {
	const k = 1 + side * v.asym * 0.3;
	const wink = Math.max(0, side < 0 ? -v.wink : v.wink);
	const w = v.w * s * k * (1 + breath * 0.5);
	const fullH = v.h * s * k * v.open;
	const shut = clamp(1 - wink / 0.75, 0, 1) * clamp(1 - v.ko / 0.75, 0, 1);
	const h = fullH * blink * shut * (1 + breath);
	const ex = SIZE / 2 + dx + v.x * s + side * v.gap * s * 0.5 + v.gx * GAZE_X * s;
	const ey = LAYOUT.cy + dy + v.y * s + v.gy * GAZE_Y * s;
	return {k, wink, w, fullH, h, ex, ey};
}

// The scale at which the pair fits inside the round screen, as eyes.c's fit().
const FIT_R = SIZE / 2 - 8;
function fit(v, s, dx, dy) {
	const reach = sc => {
		let far = 0;
		for (const side of [-1, 1]) {
			const g = geom(v, side, sc, dx, dy, 1, 0);
			const hw = g.w * (v.heart > 0.01 ? 0.55 : 0.5);
			const hh = Math.max(g.fullH, g.w * v.heart) * 0.5;
			const rr = v.r * Math.min(hw, hh) * 0.293;
			far = Math.max(far, Math.hypot(Math.abs(g.ex - SIZE / 2) + hw - rr, Math.abs(g.ey - SIZE / 2) + hh - rr));
		}
		return far;
	};
	for (let i = 0; i < 6; i++) {
		const d = reach(s);
		if (d <= FIT_R) break;
		s *= clamp(FIT_R / d, 0.7, 0.999);
	}
	return s;
}

class Eyes {
	constructor(canvas) {
		this.ctx = canvas.getContext('2d');
		this.emotion = null;
		this.t = 0;
		this.springs = {};
		this.blinkT = -1;
		this.twice = false;
		this.nextBlink = 1.5;
		this.nextGlance = 2;
		this.jx = 0;
		this.jy = 0;
		this.clock = 0;
		this.paused = false;
		this.hold = null; // a pose to show while editing a key
		this.last = performance.now();
		const loop = now => {
			this.frame(now);
			requestAnimationFrame(loop);
		};
		requestAnimationFrame(loop);
	}

	// Plays an emotion's animations in a random order, one loop each (like the pin); a single one just loops.
	play(e, restart = true) {
		const first = !this.emotion;
		this.emotion = e;
		this.anims = [e, ...(e.more ?? []).map(a => ({...e, loop: a.loop, keys: a.keys}))];
		if (restart || this.ai >= this.anims.length) {
			this.t = 0;
			this.ai = 0;
		}
		if (first) {
			const v = sample(e, 0);
			for (const f of [...FIELDS, ...COLOR_FIELDS]) this.springs[f] = {x: v[f], v: 0};
		}
	}

	blink(dt) {
		const e = this.emotion;
		if (this.blinkT < 0) {
			if (e.blink[1] > 0 && this.clock >= this.nextBlink) {
				this.blinkT = 0;
				this.twice = Math.random() < 0.18;
			}
			return 1;
		}
		this.blinkT += dt;
		const close = 0.075;
		const open = 0.11;
		let f;
		if (this.blinkT < close) f = 1 - smoothstep(this.blinkT / close);
		else if (this.blinkT < close + open) f = smoothstep((this.blinkT - close) / open);
		else {
			f = 1;
			this.blinkT = -1;
			if (this.twice) {
				this.twice = false;
				this.nextBlink = this.clock + 0.14;
			} else this.nextBlink = this.clock + rnd(e.blink[0], e.blink[1]);
		}
		return 0.06 + 0.94 * f;
	}

	frame(now) {
		const dt = clamp((now - this.last) / 1000, 0.001, 0.1);
		this.last = now;
		const e = this.emotion;
		if (!e) return;
		this.clock += dt;
		if (!this.paused) this.t += dt;
		const cur = this.anims[this.ai] ?? e;
		if (this.anims.length > 1 && this.t >= cur.loop) {
			this.t %= cur.loop;
			this.ai = (this.ai + 1 + Math.floor(Math.random() * (this.anims.length - 1))) % this.anims.length;
		}
		const target = this.hold ?? sample(this.anims[this.ai] ?? e, this.t);
		if (this.clock >= this.nextGlance) {
			this.jx = rnd(-0.5, 0.5) * e.wander;
			this.jy = rnd(-0.35, 0.35) * e.wander;
			if (Math.random() < 0.35) this.jx = this.jy = 0;
			this.nextGlance = this.clock + rnd(1.2, 4);
		}
		const goal = {...target, gx: target.gx + (this.hold ? 0 : this.jx), gy: target.gy + (this.hold ? 0 : this.jy)};
		const bounce = e.bounce ?? 0;
		const zeta = 1 - 0.75 * bounce;
		for (const f of [...FIELDS, ...COLOR_FIELDS]) {
			const sp = this.springs[f];
			if (f === 'tear' || f === 'shake') {
				sp.x = goal[f];
				sp.v = 0;
			} else if (COLOR_FIELDS.includes(f)) spring(sp, goal[f], 4.5, 1, dt);
			else if (f === 'gx' || f === 'gy') spring(sp, goal[f], 20, Math.max(0.6, zeta), dt);
			else spring(sp, goal[f], bounce > 0 ? 11 : 8, zeta, dt);
		}
		const v = {};
		for (const f of FIELDS) v[f] = clamp(this.springs[f].x, POSE[f][0], POSE[f][1]);
		for (const f of COLOR_FIELDS) v[f] = clamp(this.springs[f].x, 0, 1);
		this.draw(v, this.blink(dt), Math.sin((this.t * 2 * Math.PI) / 4.2) * 0.012);
	}

	draw(v, blink, breath) {
		const c = this.ctx;
		c.fillStyle = '#000';
		c.fillRect(0, 0, SIZE, SIZE);
		const sh = v.shake * LAYOUT.s;
		const dx = sh > 0.1 ? rnd(-sh, sh) : 0;
		const dy = sh > 0.1 ? rnd(-sh, sh) * 0.6 : 0;
		const s = fit(v, LAYOUT.s, dx, dy);
		for (const side of [-1, 1]) this.eye(v, side, blink, breath, dx, dy, s);
	}

	blob(color, x, y, w, h) {
		if (w < 1 || h < 1) return;
		const c = this.ctx;
		c.fillStyle = color;
		c.beginPath();
		c.ellipse(x, y, w / 2, h / 2, 0, 0, 2 * Math.PI);
		c.fill();
	}

	tri(color, pts) {
		const c = this.ctx;
		c.fillStyle = color;
		c.beginPath();
		c.moveTo(pts[0], pts[1]);
		c.lineTo(pts[2], pts[3]);
		c.lineTo(pts[4], pts[5]);
		c.closePath();
		c.fill();
	}

	stroke(color, width, x0, y0, x1, y1) {
		const c = this.ctx;
		c.strokeStyle = color;
		c.lineWidth = Math.max(1, width);
		c.lineCap = 'round';
		c.beginPath();
		c.moveTo(x0, y0);
		c.lineTo(x1, y1);
		c.stroke();
	}

	// Two circles on the upper sides of a square turned 45 degrees and its lower half, as on the pin.
	heart(x, y, w, h) {
		if (w < 3 || h < 3) return;
		const dx = w / 2.414;
		const dy = h / 2.207;
		const y0 = y + 0.1035 * dy;
		this.blob(C_HEART, x - dx / 2, y0 - dy / 2, dx * 1.414, dy * 1.414);
		this.blob(C_HEART, x + dx / 2, y0 - dy / 2, dx * 1.414, dy * 1.414);
		this.tri(C_HEART, [x - dx, y0, x + dx, y0, x, y0 + dy]);
	}

	star(x, y, size) {
		if (size < 3) return;
		const ro = size * 0.5;
		const ri = size * 0.21;
		for (let i = 0; i < 5; i++) {
			const a0 = Math.PI * (-0.5 + 0.4 * i);
			const a1 = a0 + Math.PI * 0.2;
			const a2 = a0 - Math.PI * 0.2;
			this.tri(C_STAR, [x + Math.cos(a0) * ro, y + Math.sin(a0) * ro, x + Math.cos(a1) * ri, y + Math.sin(a1) * ri, x + Math.cos(a2) * ri, y + Math.sin(a2) * ri]);
		}
		this.blob(C_STAR, x, y, ri * 2.1, ri * 2.1);
	}

	eye(v, side, blink, breath, dx, dy, s) {
		const c = this.ctx;
		const g = geom(v, side, s, dx, dy, blink, breath);
		const k = g.k;
		let w = g.w;
		const fullH = g.fullH;
		let h = g.h;
		const wink = g.wink;
		const ex = g.ex;
		const ey = g.ey;
		const color = `rgb(${Math.round(v.cr * 255)},${Math.round(v.cg * 255)},${Math.round(v.cb * 255)})`;

		if (v.tear > 0.02 && v.tear < 0.98) {
			const d = w * 0.2 * (0.5 + 0.5 * Math.min(1, v.tear * 4));
			const tx = ex + side * w * 0.3;
			const ty = ey + fullH * 0.3 + v.tear * fullH * 1.1;
			const col = `rgba(${C_TEAR},${v.tear > 0.75 ? (1 - v.tear) / 0.25 : 1})`;
			this.blob(col, tx, ty, d, d);
			this.tri(col, [tx - d * 0.46, ty - d * 0.12, tx + d * 0.46, ty - d * 0.12, tx, ty - d * 1.05]);
		}
		if (v.ko > 0.02) {
			const l = v.w * s * k * 0.36 * v.ko;
			const t = Math.max(3, v.w * s * 0.13) * v.ko;
			this.stroke(color, t, ex - l, ey - l, ex + l, ey + l);
			this.stroke(color, t, ex - l, ey + l, ex + l, ey - l);
		}
		if (wink > 0.4) {
			const cw = v.w * s * k * 0.42;
			const ch = cw * 0.45;
			const t = Math.max(3, v.w * s * 0.12);
			c.globalAlpha = clamp((wink - 0.4) / 0.4, 0, 1);
			this.stroke(color, t, ex - cw, ey + ch * 0.5, ex, ey - ch * 0.5);
			this.stroke(color, t, ex, ey - ch * 0.5, ex + cw, ey + ch * 0.5);
			c.globalAlpha = 1;
		}
		if (v.heart > 0.01) {
			// The whole eye turns into a heart; the eye shrinks away inside it.
			const hw = w * 1.1 * v.heart;
			const hh = hw * 0.92 * (fullH > 1 ? h / fullH : 0);
			this.heart(ex, ey, hw, hh);
			if (v.shine > 0.02 && hw > 20) {
				c.globalAlpha = (Math.min(1, v.shine * 1.6) * 220 * v.heart) / 255;
				this.blob(color, ex - hw * 0.24, ey - hh * 0.22, hw * 0.16, hw * 0.128);
				c.globalAlpha = 1;
			}
			w *= 1 - v.heart;
			h *= 1 - v.heart;
		}
		if (w < 3 || h < 3) return;
		const x1 = Math.floor(ex - w / 2);
		const y1 = Math.floor(ey - h / 2);
		const x2 = Math.ceil(ex + w / 2);
		const y2 = Math.ceil(ey + h / 2);
		const bw = x2 - x1;
		const bh = y2 - y1;
		c.fillStyle = color;
		c.beginPath();
		c.roundRect(x1, y1, bw, bh, (v.r * Math.min(w, h)) / 2);
		c.fill();
		c.save();
		c.beginPath();
		c.rect(x1, y1, bw + 1, bh + 1);
		c.clip();
		const pd = v.pupil * w;
		if (pd > 2) {
			let gx = v.gx;
			let gy = v.gy;
			const len = Math.hypot(gx, gy);
			if (len > 1) {
				gx /= len;
				gy /= len;
			}
			const px = ex + gx * Math.max(0, w - pd) * 0.42;
			const py = ey + gy * Math.max(0, fullH - pd) * 0.42;
			const round = pd * clamp(1 - v.star, 0, 1);
			this.blob('#000', px, py, round, round);
			this.star(px, py, pd * 1.35 * v.star);
			const shine = v.shine * clamp(1 - v.star * 1.5, 0, 1);
			if (shine > 0.02 && pd > 8) {
				c.globalAlpha = Math.min(1, shine * 1.6);
				this.blob(color, px + pd * 0.18, py - pd * 0.2, pd * 0.34, pd * 0.34);
				c.globalAlpha = 1;
			}
		}
		c.fillStyle = '#000';
		const top = y1 + v.top * h;
		const slope = Math.tan((v.tilt * Math.PI) / 180) * -side;
		const lx = x1 - 3;
		const rx = x2 + 3;
		const yl = top + slope * (lx - ex);
		const yr = top + slope * (rx - ex);
		if (yl > y1 || yr > y1) {
			const sky = y1 - 6;
			c.beginPath();
			c.moveTo(lx, sky);
			c.lineTo(rx, sky);
			c.lineTo(rx, yr);
			c.lineTo(lx, yl);
			c.closePath();
			c.fill();
		}
		if (v.bottom > 0.01) {
			const lw = w * 1.5;
			const lh = h * 1.2;
			this.blob('#000', ex, y2 - v.bottom * h + lh / 2, lw, lh);
		}
		c.restore();
	}
}

// ---------- the editor ----------

const state = {emotions: [], current: null, saved: '', key: 0, anim: 0, broken: []};

// The animation being edited: the first is the emotion's own loop/keys, the others are in `more`.
function A() {
	const e = state.current;
	return state.anim === 0 ? e : e.more[state.anim - 1];
}

// What the preview plays while editing: only the animation being edited.
function view() {
	const a = A();
	return {...state.current, loop: a.loop, keys: a.keys, more: []};
}
const eyes = new Eyes($('view'));

async function api(path, body) {
	const r = await fetch(`/pin/${path}`, body === undefined ? {} : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
	const data = await r.json().catch(() => ({error: `HTTP ${r.status}`}));
	if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
	return data;
}

function status(text, bad = false) {
	const el = $('status');
	el.textContent = text;
	el.style.color = bad ? 'var(--bad)' : '';
}

const copy = e => JSON.parse(JSON.stringify(e));
const dirty = () => state.current && JSON.stringify(state.current) !== state.saved;

function neutralKey(t) {
	return {t, ease: 'smooth', ...Object.fromEntries(FIELDS.map(f => [f, POSE[f][2]]))};
}

function renderList() {
	const ul = $('list');
	ul.replaceChildren(
		...state.emotions.map(e => {
			const li = document.createElement('li');
			const dot = document.createElement('span');
			dot.className = 'dot';
			dot.style.background = e.color;
			li.append(dot, e.name);
			if (state.current && e.name === state.saved_name) li.classList.add('on');
			li.onclick = () => select(e.name);
			return li;
		}),
	);
}

function select(name) {
	if (dirty() && !confirm('Discard the unsaved changes?')) return;
	const e = state.emotions.find(x => x.name === name);
	if (!e) return;
	state.current = copy(e);
	state.current.more ??= [];
	state.saved = JSON.stringify(state.current);
	state.saved_name = e.name;
	state.key = 0;
	state.anim = 0;
	eyes.hold = null;
	eyes.paused = false;
	$('playpause').textContent = 'Pause';
	eyes.play(view());
	render();
}

function render() {
	renderList();
	const e = state.current;
	const has = Boolean(e);
	for (const id of ['dup', 'del', 'save', 'topin', 'addkey', 'delkey', 'playall', 'delanim']) $(id).disabled = !has;
	for (const b of document.querySelectorAll('#anims button[data-a]')) {
		const i = Number(b.dataset.a);
		const n = has ? 1 + e.more.length : 0;
		b.classList.toggle('on', has && i === state.anim);
		b.textContent = i < n ? String(i + 1) : '+';
		b.disabled = !has || i > n;
	}
	if (!has) return;
	$('delanim').disabled = state.anim === 0;
	$('name').value = e.name;
	$('color').value = e.color;
	$('loop').value = A().loop;
	$('bmin').value = e.blink[0];
	$('bmax').value = e.blink[1];
	$('wander').value = e.wander;
	$('bounce').value = e.bounce ?? 0;
	$('ease').value = A().keys[state.key]?.ease ?? 'smooth';
	$('delkey').disabled = A().keys.length < 2;
	renderTrack();
	renderPose();
	$('dirty').textContent = dirty() ? 'Unsaved changes' : '';
}

function renderTrack() {
	const e = state.current;
	const track = $('track');
	for (const k of [...track.querySelectorAll('.key')]) k.remove();
	A().keys.forEach((k, i) => {
		const dot = document.createElement('div');
		dot.className = `key${i === state.key ? ' on' : ''}`;
		dot.style.left = `${(k.t / A().loop) * 100}%`;
		dot.title = `${k.t.toFixed(2)} s`;
		dot.onpointerdown = ev => dragKey(ev, i);
		track.append(dot);
	});
}

function dragKey(ev, i) {
	ev.stopPropagation();
	state.key = i;
	holdKey();
	render();
	const track = $('track');
	const e = state.current;
	const move = m => {
		const r = track.getBoundingClientRect();
		const lo = i > 0 ? A().keys[i - 1].t : 0;
		const hi = i < A().keys.length - 1 ? A().keys[i + 1].t : A().loop;
		A().keys[i].t = Math.round(clamp(((m.clientX - r.left) / r.width) * A().loop, lo, hi) * 100) / 100;
		renderTrack();
		$('dirty').textContent = dirty() ? 'Unsaved changes' : '';
	};
	const up = () => {
		removeEventListener('pointermove', move);
		removeEventListener('pointerup', up);
	};
	addEventListener('pointermove', move);
	addEventListener('pointerup', up);
}

function holdKey() {
	const e = state.current;
	eyes.hold = keyValues(e, A().keys[state.key]);
	eyes.paused = true;
	eyes.t = A().keys[state.key].t;
	$('playpause').textContent = 'Play';
}

function renderPose() {
	const e = state.current;
	const k = A().keys[state.key];
	const box = $('pose');
	box.replaceChildren();
	for (const f of FIELDS) {
		const [lo, hi, , step] = POSE[f];
		const lbl = document.createElement('span');
		lbl.className = 'lbl';
		lbl.textContent = LABELS[f];
		const range = document.createElement('input');
		range.type = 'range';
		range.min = lo;
		range.max = hi;
		range.step = step;
		range.value = k[f];
		const val = document.createElement('span');
		val.className = 'val';
		val.textContent = k[f];
		range.oninput = () => {
			k[f] = Number(range.value);
			val.textContent = range.value;
			holdKey();
			$('dirty').textContent = dirty() ? 'Unsaved changes' : '';
		};
		box.append(lbl, range, val);
	}
}

function bind(id, apply) {
	$(id).addEventListener('input', () => {
		if (!state.current) return;
		apply($(id).value);
		eyes.play(view(), false);
		$('dirty').textContent = dirty() ? 'Unsaved changes' : '';
		renderList();
	});
}

bind('name', v => (state.current.name = v.trim().toLowerCase()));
bind('color', v => (state.current.color = v));
bind('loop', v => {
	const e = state.current;
	A().loop = clamp(Number(v) || 0.2, Math.max(0.2, A().keys.at(-1).t), 60);
	renderTrack();
});
bind('bmin', v => (state.current.blink[0] = clamp(Number(v) || 0, 0, 60)));
bind('bmax', v => (state.current.blink[1] = clamp(Number(v) || 0, 0, 60)));
bind('wander', v => (state.current.wander = Number(v)));
bind('bounce', v => (state.current.bounce = Number(v)));
$('ease').onchange = () => {
	if (!state.current) return;
	A().keys[state.key].ease = $('ease').value;
	render();
};

$('track').onpointerdown = ev => {
	if (!state.current) return;
	const r = $('track').getBoundingClientRect();
	eyes.t = clamp(((ev.clientX - r.left) / r.width) * A().loop, 0, A().loop);
	eyes.hold = null;
	eyes.paused = true;
	$('playpause').textContent = 'Play';
};

for (const b of document.querySelectorAll('#anims button[data-a]')) {
	b.onclick = () => {
		const e = state.current;
		if (!e) return;
		const i = Number(b.dataset.a);
		if (i > e.more.length) {
			// A new animation starts as a copy of the first.
			if (e.more.length >= 2) return;
			e.more.push({loop: e.loop, keys: copy(e.keys)});
		}
		state.anim = Math.min(i, e.more.length);
		state.key = 0;
		eyes.hold = null;
		eyes.play(view());
		render();
	};
}

$('delanim').onclick = () => {
	const e = state.current;
	if (!e || state.anim === 0) return;
	e.more.splice(state.anim - 1, 1);
	state.anim = 0;
	state.key = 0;
	eyes.hold = null;
	eyes.play(view());
	render();
};

$('playall').onclick = () => {
	if (!state.current) return;
	eyes.hold = null;
	eyes.paused = false;
	$('playpause').textContent = 'Pause';
	eyes.play(state.current);
};

$('playpause').onclick = () => {
	eyes.hold = null;
	eyes.paused = !eyes.paused;
	$('playpause').textContent = eyes.paused ? 'Play' : 'Pause';
};

$('addkey').onclick = () => {
	const e = state.current;
	if (A().keys.length >= 12) return status('At most 12 key poses', true);
	const t = Math.round((((eyes.t % A().loop) + A().loop) % A().loop) * 100) / 100;
	const now = sample(view(), t);
	const k = {t, ease: 'smooth', ...Object.fromEntries(FIELDS.map(f => [f, Math.round(now[f] * 100) / 100]))};
	A().keys.push(k);
	A().keys.sort((a, b) => a.t - b.t);
	state.key = A().keys.indexOf(k);
	holdKey();
	render();
};

$('delkey').onclick = () => {
	const e = state.current;
	if (A().keys.length < 2) return;
	A().keys.splice(state.key, 1);
	state.key = Math.max(0, state.key - 1);
	eyes.hold = null;
	render();
};

function freeName(base) {
	let n = base;
	for (let i = 2; state.emotions.some(e => e.name === n); i++) n = `${base}-${i}`;
	return n;
}

$('new').onclick = () => {
	if (dirty() && !confirm('Discard the unsaved changes?')) return;
	state.current = {v: 1, name: freeName('new'), color: '#ffffff', loop: 4, blink: [3, 6], wander: 0.3, bounce: 0.5, keys: [neutralKey(0)], more: []};
	state.saved = '';
	state.saved_name = null;
	state.key = 0;
	state.anim = 0;
	eyes.play(view());
	render();
};

$('dup').onclick = () => {
	if (!state.current) return;
	const e = copy(state.current);
	e.name = freeName(`${e.name}-copy`.slice(0, 24));
	state.current = e;
	state.saved = '';
	state.saved_name = null;
	render();
};

$('del').onclick = async () => {
	const name = state.saved_name;
	if (!name || !confirm(`Delete "${name}"?`)) return;
	try {
		await api('emotions/delete', {name});
		state.current = null;
		state.saved = '';
		await load();
		status(`Deleted ${name}`);
	} catch (err) {
		status(err.message, true);
	}
};

async function save() {
	if (!state.current) return;
	try {
		const old = state.saved_name;
		const {emotion} = await api('emotions/save', state.current);
		if (old && old !== emotion.name) await api('emotions/delete', {name: old});
		state.current = copy(emotion);
		state.saved = JSON.stringify(emotion);
		state.saved_name = emotion.name;
		state.anim = Math.min(state.anim, emotion.more.length);
		eyes.play(view(), false);
		await load(false);
		status(`Saved ${emotion.name}; online pins have it`);
	} catch (err) {
		status(err.message, true);
	}
}
$('save').onclick = save;
addEventListener('keydown', ev => {
	if ((ev.metaKey || ev.ctrlKey) && ev.key === 's') {
		ev.preventDefault();
		save();
	}
});
addEventListener('beforeunload', ev => {
	if (dirty()) ev.preventDefault();
});

$('topin').onclick = async () => {
	try {
		if (dirty()) await save();
		const {pins} = await api('emotions/play', {name: state.current.name});
		status(pins > 0 ? `Playing ${state.current.name} on the pin` : 'No pin is online', pins === 0);
	} catch (err) {
		status(err.message, true);
	}
};

async function load(pick = true) {
	try {
		const data = await api('emotions');
		state.emotions = data.emotions;
		state.broken = data.broken;
		if (data.broken.length) status(`Not read: ${data.broken.join(', ')}`, true);
		if (pick && !state.current && state.emotions.length) select(state.emotions[0].name);
		else render();
	} catch (err) {
		status(err.message, true);
	}
}

load();

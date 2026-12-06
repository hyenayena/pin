'use strict';
// The pin's eyes, drawn the way yenapin's eyes.c and eyes_draw.c draw them: key poses over a loop, every number on a
// damped spring (bouncy as the emotion asks), blinks, small glances and breathing on top; each part of an eye is a
// signed distance, so edges are smooth. Keep the two in step.

const POSE = {
	open: [0, 1, 1, 0.01],
	w: [24, 170, 92, 1],
	h: [16, 190, 104, 1],
	r: [0, 1, 0.9, 0.01],
	taper: [-0.6, 0.6, 0, 0.01],
	roll: [-40, 40, 0, 1],
	tilt: [-45, 45, 0, 1],
	top: [0, 0.95, 0, 0.01],
	lidasym: [-1, 1, 0, 0.01],
	bottom: [0, 0.95, 0, 0.01],
	pupil: [0, 0.9, 0.5, 0.01],
	ph: [0.3, 2, 1, 0.01],
	gx: [-1, 1, 0, 0.01],
	gy: [-1, 1, 0, 0.01],
	cross: [-1, 1, 0, 0.01],
	shine: [0, 1, 0.8, 0.01],
	gap: [60, 260, 150, 1],
	asym: [-1, 1, 0, 0.01],
	x: [-80, 80, 0, 1],
	y: [-80, 80, 0, 1],
	yaw: [-1, 1, 0, 0.01],
	hroll: [-30, 30, 0, 1],
	wink: [-1, 1, 0, 0.01],
	heart: [0, 1, 0, 0.01],
	star: [0, 1, 0, 0.01],
	ko: [0, 1, 0, 0.01],
	tear: [0, 1, 0, 0.01],
	wet: [0, 1, 0, 0.01],
	veins: [0, 1, 0, 0.01],
	shake: [0, 12, 0, 0.1],
};
const LABELS = {
	open: 'Open', w: 'Width', h: 'Height', r: 'Round', taper: 'Egg', roll: 'Roll', tilt: 'Brow', top: 'Upper lid',
	lidasym: 'Lid L / R', bottom: 'Lower lid', pupil: 'Pupil', ph: 'Pupil height', gx: 'Look ←→', gy: 'Look ↑↓',
	cross: 'Cross-eyed', shine: 'Shine', gap: 'Spacing', asym: 'Lopsided', x: 'Move ←→', y: 'Move ↑↓', yaw: 'Head turn',
	hroll: 'Head tilt', wink: 'Wink L / R', heart: 'Heart eyes', star: 'Stars', ko: 'Knocked out', tear: 'Tear',
	wet: 'Wet', veins: 'Veins', shake: 'Shake',
};
const FIELDS = Object.keys(POSE);
const COLOR_FIELDS = ['cr', 'cg', 'cb'];
const GAZE_X = 12;
const GAZE_Y = 8;
const SIZE = 466;
const LAYOUT = {cy: 225, s: 1.5}; // the pin's home
const DEG = Math.PI / 180;
const C_HEART = [255, 61, 110];
const C_STAR = [255, 201, 60];
const C_TEAR = [110, 198, 255];
const C_WATER = [143, 211, 255];
const C_VEIN = [224, 48, 58];
const C_PUPIL = [0, 0, 0];

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = x => x * x * (3 - 2 * x);
const rnd = (lo, hi) => lo + (hi - lo) * Math.random();

function rgbOf(hex) {
	const v = parseInt(hex.slice(1), 16);
	return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

function keyValues(e, k) {
	const [r, g, b] = rgbOf(e.color);
	return {...Object.fromEntries(FIELDS.map(f => [f, k[f] ?? POSE[f][2]])), cr: r, cg: g, cb: b};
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

// One eye, as eyes.c's geometry(): everything in screen pixels, u/v the eye's own frame turned by rot.
function geometry(f, side) {
	const v = f.v;
	const s = f.s;
	const yaw = v.yaw;
	const hroll = v.hroll * DEG;
	const k = (1 + side * v.asym * 0.3) * (1 - 0.18 * yaw * side);
	const wink = Math.max(0, side < 0 ? -v.wink : v.wink);
	const shut = clamp01(1 - wink / 0.75) * clamp01(1 - v.ko / 0.75);
	const g = {side};
	g.a = v.w * s * k * 0.5;
	g.full_b = v.h * s * k * v.open * 0.5;
	g.b = g.full_b * f.blink * shut;
	const px = v.x * s + side * v.gap * s * 0.5 * (1 - 0.12 * Math.abs(yaw)) + yaw * 28 * s + v.gx * GAZE_X * s;
	const py = v.y * s + v.gy * GAZE_Y * s;
	const ch = Math.cos(hroll);
	const shr = Math.sin(hroll);
	g.ex = f.cx + px * ch - py * shr;
	g.ey = f.cy + px * shr + py * ch;
	g.rot = hroll - side * v.roll * DEG;
	g.taper = v.taper;
	g.r = v.r;
	const extra = side > 0 ? Math.max(0, v.lidasym) : Math.max(0, -v.lidasym);
	g.top = clamp(v.top + extra * 0.45, 0, 0.95);
	g.slope = Math.tan(v.tilt * DEG) * -side;
	g.bottom = v.bottom;
	g.prx = v.pupil * g.a;
	g.pry = g.prx * v.ph;
	let gx = v.gx + yaw * 0.6 - side * v.cross * 0.7;
	let gy = v.gy;
	const l = Math.hypot(gx, gy);
	if (l > 1) {
		gx /= l;
		gy /= l;
	}
	const ox = gx * Math.max(0, g.a - g.prx) * 0.84;
	const oy = gy * Math.max(0, g.full_b - g.pry) * 0.84;
	const cr = Math.cos(g.rot);
	const sr = Math.sin(g.rot);
	g.pu = cr * ox + sr * oy;
	g.pv = -sr * ox + cr * oy;
	// The pupil never sinks into the lower lid, wherever the eyes look.
	if (g.bottom > 0.01 && g.full_b > 1) {
		const rx = 1.5 * g.a;
		const ry = 1.2 * g.full_b;
		const x = g.pu / rx;
		const lid = g.full_b - g.bottom * 2 * g.full_b + ry - ry * Math.sqrt(Math.max(0, 1 - x * x));
		const lowest = lid - g.pry * 1.15;
		if (g.pv > lowest) g.pv = Math.max(lowest, -g.full_b);
	}
	g.shine = v.shine;
	g.heart = v.heart;
	g.star = v.star;
	g.ko = v.ko;
	g.wink = wink;
	g.mark_len = g.a * 0.8;
	g.mark_w = Math.max(3, g.a * 0.24);
	g.tear = v.tear;
	g.tear_x = g.ex + side * g.a * 0.6;
	g.wet = v.wet;
	g.veins = v.veins;
	g.tint = [Math.round(clamp01(v.cr) * 255), Math.round(clamp01(v.cg) * 255), Math.round(clamp01(v.cb) * 255)];
	return g;
}

// How far the farthest point of the eyes is from the middle of the round screen, and the scale at which they fit.
const FIT_R = SIZE / 2 - 8;
function reach(f) {
	let far = 0;
	for (const side of [-1, 1]) {
		const g = geometry(f, side);
		const A = Math.max(g.a * (1 + 0.5 * Math.abs(g.taper)), g.a * 1.1 * g.heart);
		const B = Math.max(g.full_b, g.a * g.heart);
		const c = Math.abs(Math.cos(g.rot));
		const s = Math.abs(Math.sin(g.rot));
		const rr = g.r * Math.min(A, B) * 0.293;
		const dx = Math.abs(g.ex - SIZE / 2) + c * A + s * B - rr;
		const dy = Math.abs(g.ey - SIZE / 2) + s * A + c * B - rr;
		far = Math.max(far, Math.hypot(dx, dy));
	}
	return far;
}
function fit(f) {
	for (let i = 0; i < 6; i++) {
		const d = reach(f);
		if (d <= FIT_R) return;
		f.s *= clamp(FIT_R / d, 0.7, 0.999);
	}
}

// ---------- signed distances (pixels, negative inside), as in eyes_draw.c ----------

const cov = d => clamp01(0.5 - d);
function sdRbox(x, y, a, b, rr) {
	const qx = Math.abs(x) - (a - rr);
	const qy = Math.abs(y) - (b - rr);
	return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rr;
}
const sdEllipse = (x, y, irx, iry, rmin) => (Math.hypot(x * irx, y * iry) - 1) * rmin;
function sdSeg(x, y, ax, ay, bx, by, ibb) {
	const px = x - ax;
	const py = y - ay;
	const dx = bx - ax;
	const dy = by - ay;
	const h = clamp01((px * dx + py * dy) * ibb);
	return Math.hypot(px - dx * h, py - dy * h);
}
// A heart 1.207 wide and 1.104 tall, its point at the origin, y up.
function sdHeart(x, y) {
	x = Math.abs(x);
	if (y + x > 1) return Math.hypot(x - 0.25, y - 0.75) - 0.35355;
	const d1 = x * x + (y - 1) * (y - 1);
	const m = 0.5 * Math.max(x + y, 0);
	const d2 = (x - m) * (x - m) + (y - m) * (y - m);
	return Math.sqrt(Math.min(d1, d2)) * (x > y ? 1 : -1);
}
// A five-pointed star of outer radius r, pointing up (y up).
const K1X = 0.809017;
const K1Y = -0.587785;
const K2X = -0.809017;
const K2Y = -0.587785;
const SBX = 0.45 * -K1Y;
const SBY = 0.45 * K1X - 1;
const SIBB = 1 / (SBX * SBX + SBY * SBY);
function sdStar(x, y, r) {
	x = Math.abs(x);
	let d = Math.max(K1X * x + K1Y * y, 0);
	x -= 2 * d * K1X;
	y -= 2 * d * K1Y;
	d = Math.max(K2X * x + K2Y * y, 0);
	x -= 2 * d * K2X;
	y -= 2 * d * K2Y;
	x = Math.abs(x);
	y -= r;
	const h = Math.min(Math.max((x * SBX + y * SBY) * SIBB, 0), r);
	const l = Math.hypot(x - SBX * h, y - SBY * h);
	return y * SBX - x * SBY > 0 ? l : -l;
}

// Everything about one eye worked out once per frame.
function prepare(g) {
	const s = {g, cr: Math.cos(g.rot), sr: Math.sin(g.rot)};
	s.body_a = g.a * (1 - g.heart);
	s.body_b = g.b * (1 - g.heart);
	s.body = s.body_a > 1.5 && s.body_b > 1.5;
	s.rr = g.r * Math.min(s.body_a, s.body_b);
	s.kt = g.full_b > 1 ? (0.5 * g.taper) / g.full_b : 0;
	s.cphi = 1 / Math.sqrt(1 + g.slope * g.slope);
	if (g.bottom > 0.01) {
		const rx = 1.5 * g.a;
		const ry = 1.2 * g.b;
		s.ll = {vc: g.b - g.bottom * 2 * g.b + ry, irx: 1 / rx, iry: 1 / ry, rmin: Math.min(rx, ry)};
	}
	const prx = g.prx * (1 - g.star);
	const pry = g.pry * (1 - g.star);
	if (prx > 0.5 && pry > 0.5) s.pupil = {irx: 1 / prx, iry: 1 / pry, rmin: Math.min(prx, pry)};
	s.star_r = g.prx * 1.35 * g.star;
	const shine = g.shine * clamp01(1 - g.star * 1.5);
	if (shine > 0.02 && g.prx > 4) s.hl = {u: g.pu + 0.36 * g.prx, v: g.pv - 0.4 * g.pry, r: 0.34 * g.prx, a: clamp01(shine * 1.6)};
	if (g.heart > 0.01) {
		const hw = 2 * g.a * 1.1 * g.heart;
		const sq = g.full_b > 1 ? Math.max(g.b / g.full_b, 0.05) : 1;
		s.heart = {s: hw / 1.207, sq, hu: -0.24 * hw, hv: -0.22 * hw * 0.92 * sq, hirx: 1 / (0.08 * hw), hiry: 1 / (0.064 * hw * sq), hrmin: 0.064 * hw * sq};
	}
	s.mk_r = g.mark_w * 0.5;
	if (g.ko > 0.02) {
		const l = g.mark_len * g.ko;
		s.ko = {l, ibb: l > 0.1 ? 1 / (8 * l * l) : 0};
	}
	const wk = clamp01((g.wink - 0.4) / 0.4);
	if (wk > 0) {
		const cw = g.mark_len;
		const ch = cw * 0.45;
		s.wink = {a: wk, cw, ch, ibb: 1 / (cw * cw + ch * ch)};
	}
	if (g.tear > 0.02 && g.tear < 0.98) {
		const fb = g.full_b;
		const r = g.a * 0.2 * (0.5 + 0.5 * Math.min(1, g.tear * 4));
		s.tear = {x: g.tear_x, y: g.ey + fb * 0.6 + g.tear * fb * 2.2, r, opa: g.tear > 0.75 ? (1 - g.tear) / 0.25 : 1, ik: 1 / (0.7 * r)};
	}
	if (g.wet > 0.01 && g.full_b > 1) s.wet = g.full_b * (1 - 0.6 * g.wet); // the water line
	if (g.veins > 0.01) {
		const V = [[-0.97, -0.12, -0.6, -0.02], [-0.6, -0.02, -0.42, 0.16], [0.95, 0.28, 0.58, 0.16]];
		s.veins = V.map(([x0, y0, x1, y1]) => {
			const p = [x0 * g.a * -g.side, y0 * g.b, x1 * g.a * -g.side, y1 * g.b];
			const dx = p[2] - p[0];
			const dy = p[3] - p[1];
			return [...p, 1 / Math.max(dx * dx + dy * dy, 1e-3)];
		});
		s.vein_w = Math.max(0.8, g.a * 0.022);
	}
	return s;
}

function mix(c, to, a) {
	if (a <= 0) return;
	if (a > 1) a = 1;
	c[0] += (to[0] - c[0]) * a;
	c[1] += (to[1] - c[1]) * a;
	c[2] += (to[2] - c[2]) * a;
}

// The colour of one point: [r, g, b, a] premultiplied 0..255, and how far it is from the nearest edge.
const near = {d: 0};
function shade(s, X, Y, out) {
	const g = s.g;
	let n = 1e9;
	const edge = d => {
		const a = Math.abs(d);
		if (a < n) n = a;
		return cov(d);
	};
	let r = 0;
	let gg = 0;
	let b = 0;
	let al = 0;
	const over = (col, a) => {
		if (a <= 0) return;
		const k = 1 - a;
		r = col[0] * a + r * k;
		gg = col[1] * a + gg * k;
		b = col[2] * a + b * k;
		al = 255 * a + al * k;
	};
	const dx = X - g.ex;
	const dy = Y - g.ey;
	const u = s.cr * dx + s.sr * dy;
	const v = -s.sr * dx + s.cr * dy;
	if (s.tear) {
		const t = s.tear;
		const d1 = Math.hypot(X - t.x, Y - t.y) - t.r;
		const d2 = Math.hypot(X - t.x, Y - (t.y - 1.15 * t.r)) - 0.3 * t.r;
		const h = clamp01(0.5 + 0.5 * (d2 - d1) * t.ik);
		over(C_TEAR, edge(d2 + (d1 - d2) * h - 0.7 * t.r * h * (1 - h)) * t.opa);
	}
	if (s.body) {
		const ut = u * (1 - s.kt * v + s.kt * s.kt * v * v);
		let bd = sdRbox(ut, v, s.body_a, s.body_b, s.rr);
		bd = Math.max(bd, (-g.b + g.top * 2 * g.b + g.slope * u - v) * s.cphi);
		if (s.ll) bd = Math.max(bd, -sdEllipse(ut, v - s.ll.vc, s.ll.irx, s.ll.iry, s.ll.rmin));
		const cb = edge(bd);
		if (cb > 0) {
			const k = [...g.tint];
			if (s.veins) for (const [ax, ay, bx, by, ibb] of s.veins) mix(k, C_VEIN, edge(sdSeg(u, v, ax, ay, bx, by, ibb) - s.vein_w) * g.veins * 0.85);
			if (s.wet !== undefined) mix(k, C_WATER, edge(s.wet - v) * 0.6 * g.wet);
			const pu = u - g.pu;
			const pv = v - g.pv;
			if (s.pupil) mix(k, C_PUPIL, edge(sdEllipse(pu, pv, s.pupil.irx, s.pupil.iry, s.pupil.rmin)));
			if (s.star_r > 1) mix(k, C_STAR, edge(sdStar(pu, -pv, s.star_r)));
			if (s.hl) mix(k, g.tint, edge(Math.hypot(u - s.hl.u, v - s.hl.v) - s.hl.r) * s.hl.a);
			over(k, cb);
		}
	}
	if (s.heart) {
		const h = s.heart;
		const ch = edge(sdHeart(u / h.s, 0.552 - v / h.sq / h.s) * h.s * Math.min(1, h.sq));
		over(C_HEART, ch);
		if (g.shine > 0.02) over(g.tint, edge(sdEllipse(u - h.hu, v - h.hv, h.hirx, h.hiry, h.hrmin)) * ch * clamp01(g.shine * 1.6) * 0.86 * g.heart);
	}
	if (s.ko) {
		const l = s.ko.l;
		over(g.tint, edge(Math.min(sdSeg(u, v, -l, -l, l, l, s.ko.ibb), sdSeg(u, v, -l, l, l, -l, s.ko.ibb)) - s.mk_r));
	}
	if (s.wink) {
		const w = s.wink;
		over(g.tint, edge(Math.min(sdSeg(u, v, -w.cw, w.ch * 0.5, 0, -w.ch * 0.5, w.ibb), sdSeg(u, v, 0, -w.ch * 0.5, w.cw, w.ch * 0.5, w.ibb)) - s.mk_r) * w.a);
	}
	out[0] = r;
	out[1] = gg;
	out[2] = b;
	out[3] = al;
	near.d = n;
}

// Every pixel the eye can touch.
function bounds(g) {
	const c = Math.abs(Math.cos(g.rot));
	const s = Math.abs(Math.sin(g.rot));
	let A = Math.max(g.a * (1 + 0.5 * Math.abs(g.taper)), g.a * 1.1 * g.heart);
	let B = Math.max(g.full_b, g.a * 1.1 * g.heart * 0.6);
	if (g.ko > 0.02) {
		A = Math.max(A, g.mark_len * g.ko + g.mark_w);
		B = Math.max(B, g.mark_len * g.ko + g.mark_w);
	}
	if (g.wink > 0.4) {
		A = Math.max(A, g.mark_len + g.mark_w);
		B = Math.max(B, g.mark_len * 0.23 + g.mark_w);
	}
	A += 2;
	B += 2;
	let x1 = g.ex - (c * A + s * B);
	let x2 = g.ex + (c * A + s * B);
	let y1 = g.ey - (s * A + c * B);
	let y2 = g.ey + (s * A + c * B);
	if (g.tear > 0.02 && g.tear < 0.98) {
		const tr = g.a * 0.2;
		const ty = g.ey + g.full_b * 0.6 + g.tear * g.full_b * 2.2;
		x1 = Math.min(x1, g.tear_x - tr - 2);
		x2 = Math.max(x2, g.tear_x + tr + 2);
		y1 = Math.min(y1, ty - 1.45 * tr - 2);
		y2 = Math.max(y2, ty + tr + 2);
	}
	return [Math.max(0, Math.floor(x1)), Math.max(0, Math.floor(y1)), Math.min(SIZE - 1, Math.ceil(x2)), Math.min(SIZE - 1, Math.ceil(y2))];
}

// Paints an eye over the image: squares far from every edge are one colour, the others are split down to pixels.
function paintEye(g, img) {
	const s = prepare(g);
	const [x1, y1, x2, y2] = bounds(g);
	const px = [0, 0, 0, 0];
	const put = (x, y) => {
		const a = px[3] / 255;
		if (a <= 0) return;
		const i = (y * SIZE + x) * 4;
		img[i] = px[0] + img[i] * (1 - a);
		img[i + 1] = px[1] + img[i + 1] * (1 - a);
		img[i + 2] = px[2] + img[i + 2] * (1 - a);
	};
	const margin = g.taper !== 0 ? 3 : 0;
	const tile = (x0, y0, w, h, size) => {
		shade(s, x0 + w / 2, y0 + h / 2, px);
		if (near.d > size * 0.7072 + 1.5 + margin) {
			if (px[3] > 0) for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) put(x, y);
			return;
		}
		if (size > 2) {
			const hs = size / 2;
			for (let y = 0; y < h; y += hs) for (let x = 0; x < w; x += hs) tile(x0 + x, y0 + y, Math.min(hs, w - x), Math.min(hs, h - y), hs);
			return;
		}
		for (let y = y0; y < y0 + h; y++)
			for (let x = x0; x < x0 + w; x++) {
				shade(s, x + 0.5, y + 0.5, px);
				put(x, y);
			}
	};
	for (let y = y1; y <= y2; y += 16) for (let x = x1; x <= x2; x += 16) tile(x, y, Math.min(16, x2 + 1 - x), Math.min(16, y2 + 1 - y), 16);
}

class Eyes {
	constructor(canvas) {
		this.ctx = canvas.getContext('2d');
		this.image = this.ctx.createImageData(SIZE, SIZE);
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

	// 1 while open, down to 0 halfway through a blink: quick close, softer open.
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
		return f;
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
		const breath = Math.sin((this.clock * 2 * Math.PI) / 4.2) * 0.012;
		const sh = v.shake * LAYOUT.s;
		const f = {
			v,
			s: LAYOUT.s,
			blink: this.blink(dt),
			cx: SIZE / 2 + (sh > 0.1 ? rnd(-sh, sh) : 0),
			cy: LAYOUT.cy + breath * 160 * LAYOUT.s + (sh > 0.1 ? rnd(-sh, sh) * 0.6 : 0),
		};
		fit(f);
		this.draw(f, sh);
	}

	draw(f, shake) {
		const data = this.image.data;
		for (let i = 0; i < data.length; i += 4) {
			data[i] = data[i + 1] = data[i + 2] = 0;
			data[i + 3] = 255;
		}
		const eyes = [geometry(f, -1), geometry(f, 1)];
		for (const g of eyes) paintEye(g, data);
		this.ctx.putImageData(this.image, 0, 0);
		// The mark above the eyes, bobbing (shaking with the eyes when they shake).
		const e = this.emotion;
		if (e.mark) {
			const top = Math.min(...eyes.map(g => g.ey - g.full_b));
			const bob = shake > 0.1 ? rnd(-shake, shake) * 2 : Math.sin(this.clock * 3) * 6 * f.s;
			const c = this.ctx;
			c.font = '600 44px system-ui, sans-serif';
			c.textAlign = 'center';
			c.textBaseline = 'bottom';
			c.fillStyle = e.markcolor ?? '#ffffff';
			c.fillText(e.mark, f.cx + f.v.x * f.s, Math.max(30 + 44, top - 18 * f.s + bob));
		}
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
	$('mark').value = e.mark ?? '';
	$('markcolor').value = e.markcolor ?? '#ffffff';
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
bind('mark', v => (state.current.mark = v.replace(/[^\x21-\x7e]/g, '').slice(0, 8)));
bind('markcolor', v => (state.current.markcolor = v));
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
	state.current = {v: 1, name: freeName('new'), color: '#ffffff', mark: '', markcolor: '#ffffff', loop: 4, blink: [3, 6], wander: 0.3, bounce: 0.5, keys: [neutralKey(0)], more: []};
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

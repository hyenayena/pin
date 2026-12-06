import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, readFile, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {compactEmotion, EMOTION_LIMITS, EmotionError, Emotions, readEmotion} from '../src/emotions.js';

const tmp = (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'pin-emotions-'));

test('the bundled examples read and seed an empty folder once', async () => {
	const dir = await tmp();
	const store = new Emotions(dir);
	const {emotions, broken} = await store.list();
	const names = emotions.map(e => e.name).sort();
	assert.ok(['angry', 'calm', 'happy', 'love', 'sad', 'sleepy', 'starstruck', 'wink'].every(n => names.includes(n)), names.join());
	assert.ok(names.length <= EMOTION_LIMITS.emotions);
	assert.equal(names.includes('dizzy'), false);
	assert.ok(['puzzled', 'rage', 'yes', 'no', 'asleep'].every(n => names.includes(n)), names.join());
	assert.ok(emotions.every(e => e.more.length === 2), 'every example has three animations');
	assert.deepEqual(broken, []);
	await store.remove('sad');
	const again = await new Emotions(dir).list();
	assert.equal(again.emotions.some(e => e.name === 'sad'), false, 'a deleted example does not come back');
	assert.equal(again.emotions.length, names.length - 1);
});

test('an emotion is checked and clamped', () => {
	assert.throws(() => readEmotion({name: 'Bad Name', keys: [{}]}), EmotionError);
	assert.throws(() => readEmotion({name: '../x', keys: [{}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', keys: []}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', color: 'red', keys: [{}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', keys: [{t: 2}, {t: 1}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', keys: Array.from({length: 13}, () => ({}))}), EmotionError);
	const e = readEmotion({name: 'ok', loop: 2, blink: [5, 1], keys: [{t: 9, open: 7, tilt: -90, gx: 'x'}]});
	assert.equal(e.keys[0]?.t, 2);
	assert.equal(e.keys[0]?.open, 1);
	assert.equal(e.keys[0]?.tilt, -45);
	assert.equal(e.keys[0]?.heart, 0);
	assert.equal(e.bounce, 0);
	assert.deepEqual(e.more, []);
	assert.throws(() => readEmotion({name: 'ok', keys: [{}], more: [{keys: [{}]}, {keys: [{}]}, {keys: [{}]}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', keys: [{}], more: [{keys: []}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', mark: 'a b', keys: [{}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', mark: '123456789', keys: [{}]}), EmotionError);
	assert.throws(() => readEmotion({name: 'ok', mark: '?', markcolor: 'red', keys: [{}]}), EmotionError);
	const s = readEmotion({name: 'ok', mark: '?', keys: [{roll: 99, ph: 0, hroll: -50}]});
	assert.equal(s.mark, '?');
	assert.equal(s.markcolor, '#ffffff');
	assert.equal(s.keys[0]?.roll, 40);
	assert.equal(s.keys[0]?.ph, 0.3);
	assert.equal(s.keys[0]?.hroll, -30);
	assert.equal(s.keys[0]?.veins, 0);
	assert.equal(readEmotion({name: 'ok', keys: [{}]}).keys[0]?.ph, 1, 'pupils are round by default');
	const m = readEmotion({name: 'ok', keys: [{}], more: [{loop: 2, keys: [{t: 1, x: 500, blush: 1}]}]});
	assert.equal(m.more[0]?.loop, 2);
	assert.equal(m.more[0]?.keys[0]?.x, 80);
	assert.equal((m.more[0]?.keys[0] as Record<string, unknown>)['blush'], undefined);
	assert.equal(e.keys[0]?.gx, 0);
	assert.deepEqual(e.blink, [5, 5]);
	assert.equal(e.color, '#ffffff');
});

test('save writes a normalized file and skips broken ones on read', async () => {
	const dir = await tmp();
	const store = new Emotions(dir);
	await store.list();
	const saved = await store.save({name: 'happy', color: '#FFCC00', keys: [{bottom: 0.4, extra: 1}]});
	assert.equal(saved.color, '#ffcc00');
	const file = JSON.parse(await readFile(path.join(dir, 'emotions', 'happy.json'), 'utf8'));
	assert.equal(file.keys[0].extra, undefined);
	await writeFile(path.join(dir, 'emotions', 'oops.json'), '{not json');
	await writeFile(path.join(dir, 'emotions', 'other.json'), JSON.stringify(saved));
	const {emotions, broken} = await store.list();
	assert.ok(emotions.some(e => e.name === 'happy'));
	assert.deepEqual(broken.sort(), ['oops.json', 'other.json']);
	assert.ok(!(await readdir(path.join(dir, 'emotions'))).some(f => f.endsWith('.tmp')));
	await assert.rejects(store.remove('../devices'), EmotionError);
});

test('an example nobody edited is brought up to date, an edited one stays', async () => {
	const dir = await tmp();
	await mkdir(path.join(dir, 'emotions'));
	const old = (n: string): Promise<string> => readFile(path.join(import.meta.dirname, 'fixtures', `${n}-0.4.0.json`), 'utf8');
	await writeFile(path.join(dir, 'emotions', 'calm.json'), await old('calm'));
	await writeFile(path.join(dir, 'emotions', 'dizzy.json'), await readFile(path.join(import.meta.dirname, 'fixtures', 'dizzy-0.7.0.json'), 'utf8'));
	await writeFile(path.join(dir, 'emotions', 'sad.json'), (await old('sad')).replace('"loop": 5', '"loop": 7'));
	const {emotions} = await new Emotions(dir).list();
	const bundled = JSON.parse(await readFile(path.join(import.meta.dirname, '..', 'emotions', 'calm.json'), 'utf8'));
	assert.equal(emotions.find(e => e.name === 'calm')?.keys[0]?.w, bundled.keys[0].w);
	assert.ok(emotions.some(e => e.name === 'love'), 'a new example arrives with an update');
	assert.equal(emotions.some(e => e.name === 'dizzy'), false);
	assert.equal(emotions.find(e => e.name === 'sad')?.loop, 7);
	assert.equal(emotions.find(e => e.name === 'sad')?.keys[0]?.r, 0.5);
	assert.equal(emotions.some(e => e.name === 'angry'), false, 'a deleted example does not come back');
});

test('a compact emotion reads back the same', () => {
	const e = readEmotion({name: 'ok', mark: 'zZ', markcolor: '#9ec0ff', loop: 3, keys: [{t: 0}, {t: 1, w: 120, ph: 1.2, ease: 'linear'}], more: [{loop: 2, keys: [{t: 0, yaw: 0.5}]}]});
	const c = compactEmotion(e);
	assert.deepEqual((c['keys'] as unknown[])[0], {t: 0});
	assert.deepEqual((c['keys'] as unknown[])[1], {t: 1, ease: 'linear', w: 120, ph: 1.2});
	assert.deepEqual(readEmotion(JSON.parse(JSON.stringify(c))), e);
	assert.equal('mark' in compactEmotion(readEmotion({name: 'ok', keys: [{}]})), false);
});

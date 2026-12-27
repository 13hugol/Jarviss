// Moments memory: ~/Jarvis/Data/moments.json index, screenshots, camera photos and videos in ~/Jarvis/Moments/,
// saved/recalled by the moment tools and moments-cli.mjs, wired into the prompt, live memory, panel tab, detail view
// and menu actions. Runs against a throwaway HOME.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-moments-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

const M = await import('../moments.mjs');
const { flushWrites } = await import('../store.mjs');
const { createTools } = await import('../tools.mjs');
assert.ok(M.MOMENTS_DIR.startsWith(TMP), 'screenshots live under the test HOME');
assert.ok(M.MOMENTS_FILE.startsWith(TMP), 'the index lives under the test HOME');

// ---- empty to start, and no folder is fine
assert.deepEqual(M.listMoments(), []);
assert.deepEqual(M.searchMoments(''), []);
assert.equal(M.momentsIndex(), '');
assert.equal(M.getMoment('monope'), null);
assert.equal(M.momentImagePath('monope'), null);
assert.equal(M.readMomentImage('monope'), null);
assert.equal(M.momentVideoPath('monope'), null);
assert.equal(M.readMomentVideo('monope'), null);

// ---- saving: title, description, note, tags, time; keys never land in it
await assert.rejects(() => M.saveMoment({}), /needs a title, a description or a note/);
const first = await M.saveMoment({ title: 'Café by the station', description: 'The menu board and the corner table.', note: 'Oat flat white\nAsk for the window seat', tags: ['Coffee', 'places'], source: 'ask' });
assert.match(first.id, /^mo[0-9a-f]{6}$/);
assert.equal(first.title, 'Café by the station');
assert.deepEqual(first.tags, ['coffee', 'places']);
assert.ok(first.at > 0 && first.updatedAt === first.createdAt);
assert.equal(first.image, null);
assert.equal(M.listMoments().length, 1);

const keyed = await M.saveMoment({ title: 'API check', note: 'Token sk-abcdefghijklmnopqrstuvwx', tags: ['work'] });
assert.match(keyed.note, /<key>/);
assert.ok(!keyed.note.includes('sk-abcdef'));
assert.equal(M.searchMoments('abcdefghijklmnop')[0]?.id, undefined, 'the key is gone from the searchable text too');

// the same note saved twice is two moments: each is its own moment in time, and the newer one lists first
const second = await M.saveMoment({ title: 'Café by the station', description: 'Second visit.', tags: ['coffee'] });
assert.equal(M.listMoments().filter((m) => m.title === 'Café by the station').length, 2);
assert.ok(second.at > keyed.at, 'saved moments get strictly increasing times');

// ---- order and date ranges (at lets tests pin moments to days)
const old = await M.saveMoment({ title: 'Parking spot', note: 'Level 3, bay C-17', tags: ['car'], at: new Date(2026, 0, 5, 10, 30).getTime() });
const listed = M.listMoments();
assert.equal(listed.at(-1).id, old.id, 'oldest at the end');
assert.deepEqual(listed.slice(0, 3).map((m) => m.id), [second.id, keyed.id, first.id], 'newest first');

// ---- search: words in title, description, note and tags; tag and date filters
assert.equal(M.searchMoments('flat white')[0].id, first.id, 'words in the note');
assert.equal(M.searchMoments('corner table')[0].id, first.id, 'words in the description');
assert.equal(M.searchMoments('parking')[0].id, old.id, 'words in the title');
assert.equal(M.searchMoments('work')[0].id, keyed.id, 'a tag matches too');
assert.equal(M.searchMoments('nothingrelatedanywhere').length, 0);
assert.deepEqual(M.searchMoments('', { tag: 'coffee' }).map((m) => m.id).sort(), M.listMoments().filter((m) => m.tags.includes('coffee')).map((m) => m.id).sort());
assert.deepEqual(M.searchMoments('', { from: '2026-01-05', to: '2026-01-05' }).map((m) => m.id), [old.id], 'a whole local day');
assert.deepEqual(M.searchMoments('', { to: '2026-01-04' }), []);
assert.deepEqual(M.searchMoments('', { from: '2026-01-06' }).map((m) => m.id).includes(old.id), false);
assert.throws(() => M.searchMoments('', { from: 'not-a-date' }), /Couldn't read the date "not-a-date"/);
assert.throws(() => M.searchMoments('', { from: '2026-02-31' }), /Couldn't read the date "2026-02-31"/);
assert.throws(() => M.searchMoments('', { from: '2026-02-01', to: '2026-01-01' }), /from is after to/);
const spaced = await M.saveMoment({ title: 'Book club', tags: ['Coffee Shop'] });
assert.deepEqual(spaced.tags, ['coffee-shop']);
assert.equal(M.searchMoments('', { tag: 'coffee shop' })[0]?.id, spaced.id, 'tag search matches normalized multi-word tags');
assert.equal(await M.forgetMoment(spaced.id).then((x) => x.id), spaced.id);
assert.equal(M.searchMoments('', { limit: 1 }).length, 1);

// ---- screenshots: stored beside the index, private, readable again as base64; png keeps its type
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const shot = await M.saveMoment({ title: 'Whiteboard sketch', description: 'The flow we drew on the board.', image: { data: jpg, mediaType: 'image/jpeg' }, tags: ['ideas'] });
assert.equal(shot.image.file, `${shot.id}.jpg`);
assert.equal(shot.image.mediaType, 'image/jpeg');
assert.equal(shot.image.bytes, jpg.length);
const shotFile = path.join(M.MOMENTS_DIR, shot.image.file);
assert.ok(fs.existsSync(shotFile), 'the screenshot is saved in ~/Jarvis/Moments');
if (process.platform !== 'win32') assert.equal(fs.statSync(shotFile).mode & 0o777, 0o600, 'private image file');
assert.deepEqual(fs.readFileSync(shotFile), jpg);
assert.equal(M.momentImagePath(shot), shotFile);
const back = M.readMomentImage(shot.id);
assert.equal(back.mediaType, 'image/jpeg');
assert.equal(back.data, jpg.toString('base64'));
assert.equal(M.momentImagePath(first), null);
const png = await M.saveMoment({ title: 'Chart', image: { data: Buffer.from([1, 2, 3]), mediaType: 'image/png' } });
assert.equal(png.image.file, `${png.id}.png`);
await assert.rejects(() => M.saveMoment({ title: 'Huge', image: { data: Buffer.alloc(M.MAX_IMAGE_BYTES + 1) } }), /too big/);

// ---- camera photos and videos: camera source kept, video bytes read back, image and video deleted together
const cam = await M.saveMoment({ title: 'Desk setup', image: { data: Buffer.from('cam'), mediaType: 'image/jpeg', source: 'camera' }, tags: ['desk'] });
assert.equal(cam.image.source, 'camera');
assert.match(M.momentLine(cam), /\[camera photo\]/);
assert.match(M.momentDetail(cam), /Image: camera photo/);
const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 9, 8, 7, 6]);
const vid = await M.saveMoment({ title: 'Timelapse', image: { data: jpg, mediaType: 'image/jpeg' }, video: { data: webm, mediaType: 'video/webm', seconds: 6.5 }, tags: ['video'] });
assert.equal(vid.image.file, `${vid.id}.jpg`);
assert.equal(vid.video.file, `${vid.id}.webm`);
assert.equal(vid.video.mediaType, 'video/webm');
assert.equal(vid.video.seconds, 6.5);
assert.equal(vid.video.bytes, webm.length);
assert.match(M.momentLine(vid), /\[screenshot\] \[video\]/);
assert.match(M.momentDetail(vid), /Image: screenshot/);
assert.match(M.momentDetail(vid), /Video: video\/webm, 6\.5s/);
const vidFile = path.join(M.MOMENTS_DIR, vid.video.file), vidImg = path.join(M.MOMENTS_DIR, vid.image.file);
assert.ok(fs.existsSync(vidFile) && fs.existsSync(vidImg), 'both the image and the video are saved');
if (process.platform !== 'win32') assert.equal(fs.statSync(vidFile).mode & 0o777, 0o600, 'private video file');
const vback = M.readMomentVideo(vid.id);
assert.equal(vback.mediaType, 'video/webm');
assert.equal(vback.data, webm.toString('base64'));
assert.equal(M.momentVideoPath(vid), vidFile);
const mov = await M.saveMoment({ title: 'MOV clip', video: { data: Buffer.from('mov'), mediaType: 'video/quicktime' } });
assert.equal(mov.video.file, `${mov.id}.mov`);
assert.equal(mov.video.seconds, undefined, 'no length when none was given');
await assert.rejects(() => M.saveMoment({ title: 'Too long', video: { data: Buffer.alloc(M.MAX_VIDEO_BYTES + 1) } }), /video is too big/);
const mediaBefore = fs.readdirSync(M.MOMENTS_DIR).sort();
await assert.rejects(() => M.saveMoment({ title: 'Half saved', image: { data: jpg, mediaType: 'image/jpeg' }, video: { data: Buffer.alloc(M.MAX_VIDEO_BYTES + 1) } }), /video is too big/);
assert.deepEqual(fs.readdirSync(M.MOMENTS_DIR).sort(), mediaBefore, 'a failed save keeps no orphan image');

// ---- updating and forgetting (the screenshot goes too)
const renamed = await M.updateMoment(first.id, { title: 'Café on 5th', note: 'The window seat', tags: ['coffee', 'favourites'] });
assert.equal(renamed.title, 'Café on 5th');
assert.equal(renamed.note, 'The window seat');
assert.deepEqual(renamed.tags, ['coffee', 'favourites']);
assert.ok(renamed.updatedAt >= renamed.createdAt);
await assert.rejects(() => M.updateMoment(first.id, { title: '  ' }), /needs a title/);
assert.equal(await M.updateMoment('monope', { title: 'x' }), null);
const forgotten = await M.forgetMoment(shot.id);
assert.equal(forgotten.id, shot.id);
assert.equal(fs.existsSync(shotFile), false, 'the screenshot is deleted with the moment');
assert.equal(M.getMoment(shot.id), null);
assert.equal(await M.forgetMoment('monope'), null);
const forgottenVid = await M.forgetMoment(vid.id);
assert.equal(forgottenVid.id, vid.id);
assert.equal(fs.existsSync(vidFile), false, 'the video is deleted with the moment');
assert.equal(fs.existsSync(vidImg), false, 'and so is its image');
assert.equal(M.readMomentVideo(vid.id), null);

// ---- moments-cli.mjs: what OpenCode and a terminal use
const cli = fileURLToPath(new URL('../moments-cli.mjs', import.meta.url));
const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const cliSearch = runCli('search', 'window seat', '--json');
assert.equal(cliSearch.status, 0, cliSearch.stderr);
assert.ok(JSON.parse(cliSearch.stdout).some((m) => m.id === first.id), 'CLI search finds the moment');
const cliAdd = runCli('add', 'Moment from OpenCode', '--description', 'Saved from the terminal', '--note', 'Remember this', '--tags', 'cli,test');
assert.equal(cliAdd.status, 0, cliAdd.stderr);
assert.match(cliAdd.stdout, /Saved moment mo[0-9a-f]{6}: Moment from OpenCode/);
const added = M.searchMoments('terminal').find((m) => m.title === 'Moment from OpenCode');
assert.ok(added && added.tags.includes('cli'), 'the CLI save lands in the same memory');
const cliList = runCli('list', '--tag', 'cli');
assert.equal(cliList.status, 0, cliList.stderr);
assert.match(cliList.stdout, /Moment from OpenCode/);
const cliGet = runCli('get', added.id, '--json');
assert.equal(cliGet.status, 0, cliGet.stderr);
assert.equal(JSON.parse(cliGet.stdout).description, 'Saved from the terminal');
const cliUpdate = runCli('update', added.id, '--note', 'Updated from the terminal');
assert.equal(cliUpdate.status, 0, cliUpdate.stderr);
assert.equal(M.getMoment(added.id).note, 'Updated from the terminal');
const cliBoth = runCli('update', added.id, '--description', 'New desc', '--note', 'New note', 'extra');
assert.equal(cliBoth.status, 0, cliBoth.stderr);
assert.equal(M.getMoment(added.id).description, 'New desc', 'extra positional words are not duplicated into description');
assert.equal(M.getMoment(added.id).note, 'New note extra');
const cliBare = runCli('update', added.id, '--note');
assert.notEqual(cliBare.status, 0, 'bare flag without value fails instead of saving "true"');
assert.match(cliBare.stderr, /--note needs a value/);
const cliRemove = runCli('remove', added.id);
assert.equal(cliRemove.status, 0, cliRemove.stderr);
assert.equal(M.getMoment(added.id), null);
// The CLI can add a moment with a camera photo and a video too.
const tmpImg = path.join(TMP, 'cli-shot.png'), tmpVid = path.join(TMP, 'cli-clip.webm');
fs.writeFileSync(tmpImg, Buffer.from([1, 2, 3]));
fs.writeFileSync(tmpVid, webm);
const cliAddMedia = runCli('add', 'With media', '--image', tmpImg, '--source', 'camera', '--video', tmpVid);
assert.equal(cliAddMedia.status, 0, cliAddMedia.stderr);
const withMedia = M.searchMoments('With media').find((m) => m.title === 'With media');
assert.equal(withMedia.image.source, 'camera');
assert.equal(withMedia.image.file, `${withMedia.id}.png`);
assert.equal(withMedia.video.file, `${withMedia.id}.webm`);
const cliGetMedia = runCli('get', withMedia.id);
assert.equal(cliGetMedia.status, 0, cliGetMedia.stderr);
assert.match(cliGetMedia.stdout, /Camera photo: ~\/Jarvis\/Moments\//);
assert.match(cliGetMedia.stdout, /Video: ~\/Jarvis\/Moments\//);
fs.writeFileSync(path.join(TMP, 'x.txt'), 'x');
const cliBad = runCli('add', 'Bad media', '--image', path.join(TMP, 'x.txt'));
assert.notEqual(cliBad.status, 0);
assert.match(cliBad.stderr, /Can't tell the media type/);

// ---- tools: gated on the moments option, screenshot capture goes through the injected capture, validation, viewing
const noop = async () => {};
const base = { allowActions: false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' };
assert.ok(!createTools(base).tools.some((t) => t.name === 'save_moment'), 'no moment tools without the moments option');
const changed = [], shots = [], caps = [];
const fakeShot = (o) => { shots.push(o); return { content: [{ type: 'text', text: 'Screenshot of the main display.' }, { type: 'image', mediaType: 'image/jpeg', data: Buffer.from('fakejpeg').toString('base64') }] }; };
const fakeCapture = async (mode, seconds) => {
  caps.push({ mode, seconds });
  return mode === 'video'
    ? { ok: true, mediaType: 'video/webm', data: Buffer.from('fakewebm').toString('base64') }
    : { ok: true, mediaType: 'image/jpeg', data: Buffer.from('fakecam').toString('base64') };
};
const { tools } = createTools({ ...base, moments: { changed: (m) => changed.push(m), screenshot: fakeShot, capture: fakeCapture } });
for (const n of ['save_moment', 'search_moments', 'list_moments', 'view_moment', 'update_moment', 'forget_moment']) assert.ok(tools.some((t) => t.name === n), n);
const tool = (n) => tools.find((t) => t.name === n);

const saved = await tool('save_moment').execute({ title: 'Whiteboard at standup', description: 'The three columns we agreed on.', note: 'Ship Friday', tags: ['work'], screenshot: true, target: 'front' }, { toolCallId: 'm1' });
assert.match(saved, /^Saved moment mo[0-9a-f]{6}: Whiteboard at standup \(with a screenshot\)/);
assert.equal(shots[0].target, 'front', 'the capture target reaches the screenshot');
const savedMoment = M.listMoments().find((m) => m.title === 'Whiteboard at standup');
assert.ok(savedMoment?.image, 'the screenshot is attached');
assert.equal(fs.readFileSync(path.join(M.MOMENTS_DIR, savedMoment.image.file), 'utf8'), 'fakejpeg');
assert.equal(changed.at(-1).id, savedMoment.id);

// The assistant decides per moment what to keep: tags only, a camera photo, a video, or a photo with a video.
const tagsOnly = await tool('save_moment').execute({ title: 'Just a note', tags: ['idea'] }, {});
assert.match(tagsOnly, /^Saved moment mo[0-9a-f]{6}: Just a note, tagged idea\./);
assert.doesNotMatch(tagsOnly, /with a/);
const camSaved = await tool('save_moment').execute({ title: 'My desk', camera: true, tags: ['desk'] }, {});
assert.match(camSaved, /My desk \(with a camera photo\)/);
assert.equal(caps.at(-1).mode, 'photo');
assert.equal(caps.at(-1).seconds, undefined);
const camMoment = M.listMoments().find((m) => m.title === 'My desk');
assert.equal(camMoment.image.source, 'camera');
assert.equal(fs.readFileSync(path.join(M.MOMENTS_DIR, camMoment.image.file), 'utf8'), 'fakecam');
const vidSaved = await tool('save_moment').execute({ title: 'Sunset', screenshot: true, video: true, videoSeconds: 7 }, {});
assert.match(vidSaved, /Sunset \(with a screenshot and a video\)/);
assert.deepEqual(caps.at(-1), { mode: 'video', seconds: 7 });
const vidMoment = M.listMoments().find((m) => m.title === 'Sunset');
assert.ok(vidMoment.image && vidMoment.video, 'the moment keeps its screenshot and its video');
assert.equal(vidMoment.image.source, 'screen');
assert.equal(vidMoment.video.seconds, 7);
assert.equal(vidMoment.video.mediaType, 'video/webm');
assert.equal(fs.readFileSync(path.join(M.MOMENTS_DIR, vidMoment.video.file), 'utf8'), 'fakewebm');
await tool('save_moment').execute({ title: 'Long one', video: true, videoSeconds: 99 }, {});
assert.equal(caps.at(-1).seconds, 30, 'video length is clamped to 30 seconds');

// A capture that fails or is missing saves nothing and says why (the camera is never faked).
const noCam = createTools({ ...base, moments: { capture: async () => ({ ok: false, error: 'No camera found.' }), changed: () => {} } }).tools;
const countBefore = M.listMoments().length;
await assert.rejects(() => noCam.find((t) => t.name === 'save_moment').execute({ title: 'No camera', camera: true }, {}), /camera photo failed: No camera found\..*not saved/);
await assert.rejects(() => noCam.find((t) => t.name === 'save_moment').execute({ title: 'No video', video: true }, {}), /video recording failed: No camera found\..*not saved/);
const noCap = createTools({ ...base, moments: { changed: () => {} } }).tools;
await assert.rejects(() => noCap.find((t) => t.name === 'save_moment').execute({ title: 'No capture', camera: true }, {}), /camera capture is not available/);
assert.equal(M.listMoments().length, countBefore, 'nothing was saved when capture failed');

// A capture that comes back empty saves nothing.
const emptyTools = createTools({ ...base, moments: { screenshot: () => ({ content: [{ type: 'text', text: 'no image' }] }) } }).tools;
const before = M.listMoments().length;
await assert.rejects(() => emptyTools.find((t) => t.name === 'save_moment').execute({ title: 'Nothing to see', screenshot: true }, {}), /came back empty/);
assert.equal(M.listMoments().length, before, 'nothing was saved without a screenshot');

assert.match(await tool('search_moments').execute({ query: 'standup' }), new RegExp(`${savedMoment.id}[\\s\\S]*Whiteboard at standup[\\s\\S]*Description: The three columns[\\s\\S]*Note: Ship Friday`));
assert.match(await tool('search_moments').execute({ query: 'zzzznothing' }), /No moments match "zzzznothing"/);
assert.match(await tool('list_moments').execute({ tag: 'work' }), new RegExp(savedMoment.id));
assert.match(await tool('list_moments').execute({ tag: 'nothingtag' }), /No moments saved yet/);
const viewed = await tool('view_moment').execute({ id: savedMoment.id });
assert.ok(Array.isArray(viewed.content) && viewed.content[1].type === 'image', 'view_moment returns the screenshot as an image');
assert.equal(viewed.content[1].data, Buffer.from('fakejpeg').toString('base64'));
assert.match(viewed.content[0].text, /Whiteboard at standup/);
const textOnly = await tool('view_moment').execute({ id: old.id });
assert.equal(typeof textOnly, 'string', 'a moment without a screenshot comes back as text');
await assert.rejects(() => tool('view_moment').execute({ id: 'monope' }), /No moment with id monope/);
assert.match(await tool('update_moment').execute({ id: savedMoment.id, description: 'Two columns, not three.' }), /Updated moment/);
assert.equal(M.getMoment(savedMoment.id).description, 'Two columns, not three.');
await assert.rejects(() => tool('update_moment').execute({ id: 'monope', note: 'x' }), /No moment with id monope/);
assert.match(await tool('forget_moment').execute({ id: savedMoment.id }), /Forgot the moment mo[0-9a-f]{6}: Whiteboard at standup\./);
assert.equal(M.getMoment(savedMoment.id), null);
assert.equal(fs.existsSync(path.join(M.MOMENTS_DIR, savedMoment.image.file)), false, 'forget_moment removes the screenshot file');
await assert.rejects(() => tool('forget_moment').execute({ id: savedMoment.id }), /No moment with id/);

// ---- wiring: prompt, live memory, panel state and menu actions stay in step
const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
assert.match(side, /Moments memory: things \$\{userName\} wants to remember are saved as moments[^\n]*save_moment[^\n]*search_moments[^\n]*view_moment[^\n]*moments-cli\.mjs/);
assert.match(side, /Moments you've saved \(search_moments finds them all; view_moment looks at one again\)/);
assert.match(side, /moments: \{ changed: \(\) => panel\(\), capture: \(mode, seconds\) => shellCall\(\{ type: 'capture', mode, seconds \}\) \}/);
assert.match(side, /moments: listMoments\(\)\.slice\(0, 200\)\.map/);
assert.match(side, /hasImage: !!m\.image, imageSource: m\.image\?\.source \?\? \(m\.image \? 'screen' : null\), hasVideo: !!m\.video, videoSeconds: m\.video\?\.seconds \?\? null/);
assert.match(side, /\/\^moment:\(view\|forget\):mo\[0-9a-f\]\{6\}\$\//);
assert.match(side, /kind: 'moment', moment: \{/);
assert.match(side, /const img = m\.image \? readMomentImage\(mid\) : null, vid = m\.video \? readMomentVideo\(mid\) : null/);
assert.match(side, /Forgot the moment/);
assert.match(side, /m\.type === 'screenshot_done' \|\| m\.type === 'clipboard_done' \|\| m\.type === 'capture_done'/);
const link = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'panel', 'panel.js');
const panel = fs.readFileSync(link, 'utf8');
assert.match(panel, /\['moments', 'Moments'\]/, 'the Memory page has a Moments tab');
assert.match(panel, /function momentList\(\)/, 'the Moments tab draws the saved moments');
assert.match(panel, /act\(`moment:view:\$\{x\.id\}`\), \{ k: `moment:view:\$\{x\.id\}`/, 'View asks for the moment without hiding the panel');
assert.match(panel, /moment:forget:\$\{x\.id\}/, 'Forget deletes the moment');
// The detailed view: title, photo/screenshot and video players, description, note, tags, Back and Forget.
assert.match(panel, /function momentDetail\(m\)/);
assert.match(panel, /function openMoment\(moment\)/);
assert.match(panel, /kind === 'moment' && m\.moment/);
assert.match(panel, /el\('img', \{ src: m\.image\.dataUrl, alt: `\$\{m\.image\.source === 'camera' \? 'Camera photo' : 'Screenshot'\}/);
assert.match(panel, /el\('video', \{ src: m\.video\.dataUrl, controls: true, playsinline: true/);
assert.match(panel, /Back to moments/);
assert.match(panel, /m\.image\.source === 'camera' \? 'Camera photo' : 'Screenshot'/);
assert.match(panel, /x\.hasImage \? \(x\.imageSource === 'camera' \? 'camera photo' : 'screenshot'\)/);
assert.match(panel, /ui\.moment && Array\.isArray\(m\.state\.moments\)/, 'state updates close a forgotten moment');
assert.match(panel, /else if \(ui\.moment\) \{ const mid = ui\.moment\.id; ui\.moment = null; render\(`moment:view:\$\{mid\}`\); \}/, 'Escape goes back to the list');

// ---- clearing everything (every media file goes too)
assert.ok(await M.clearMoments() >= 1);
assert.deepEqual(M.listMoments(), []);
assert.equal(M.momentsIndex(), '');
assert.deepEqual(fs.readdirSync(M.MOMENTS_DIR), [], 'no media files are left behind');
await flushWrites();
console.log('moments ok');

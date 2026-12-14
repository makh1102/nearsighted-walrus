// UI tests, run inside Electron against fake_worker.py.
// Set SHOTS=<dir> to also save screenshots.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { app, BrowserWindow } = require('electron');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nearsighted-walrus-test-'));
process.env.LOCAL_OCR_WORKER = path.join(__dirname, 'fake_worker.py');
process.env.LOCAL_OCR_OUTPUT = path.join(temp, 'output');
app.setPath('userData', path.join(temp, 'profile'));
require('../app/main.js');

// Real files, so previews go through backend/render.py (which needs no model).
const files = path.join(temp, 'files');
fs.mkdirSync(files);
execFileSync(path.join(__dirname, '..', '.venv', 'bin', 'python'), ['-I', '-W', 'ignore', '-c', `
import sys, fitz
from PIL import Image, ImageDraw
d = sys.argv[1]
doc = fitz.open()
for n in (1, 2, 3):
    doc.new_page(width=400, height=300).insert_text((40, 60), f"Test page {n}", fontsize=24)
doc.save(d + "/report.pdf")
image = Image.new("RGB", (480, 300), "white")
ImageDraw.Draw(image).text((40, 40), "picture", fill="black")
for name in ("fail.bin", "photo.png", "unwanted.png", "slow.png", "next.png"):
    image.save(d + "/" + name, "PNG")
`, files]);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let win;
const js = (code) => win.webContents.executeJavaScript(code);
const text = (id) => js(`document.getElementById('${id}').textContent`);
const click = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
const key = (name, ctrlKey = false) => js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${name}', ctrlKey: ${ctrlKey}, bubbles: true }))`);
const add = (...names) => js(`addFiles(${JSON.stringify(names.map((n) => path.join(files, n)))})`);
const rows = (sql) => {
  const db = new DatabaseSync(path.join(temp, 'profile', 'history.db'), { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
};
const sendAll = () => js(`send(jobs.filter((j) => j.state === 'draft'))`);
const hidden = (id) => js(`document.getElementById('${id}').hidden`);
const choose = (id, value) => js(`{ const e = document.getElementById('${id}'); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input')); }`);

async function until(code, label) {
  for (let i = 0; i < 100; i++) {
    if (await js(code)) return;
    await wait(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function shot(name) {
  if (!process.env.SHOTS) return;
  await wait(400);
  fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), (await win.webContents.capturePage()).toPNG());
}

const tests = {
  async 'starts empty with the engine ready'() {
    await until(`engineEvent === 'ready'`, 'engine');
    assert.equal(await text('engine'), 'Fake GPU');
    assert.equal(await hidden('cancel'), true);
    assert.equal(await hidden('panel'), true);
    assert.equal(await js(`document.getElementById('pager').hidden`), true);
    await shot('empty');
  },
  async 'picking a file opens settings and runs nothing'() {
    await add('report.pdf');
    await wait(300);
    assert.equal(await js(`jobs[0].state`), 'draft');
    assert.equal(await js(`running`), null);
    assert.equal(await hidden('panel'), false);
    assert.equal(await hidden('pagesRow'), false);
    await until(`document.querySelector('#view img')?.complete`, 'PDF preview');
    await shot('draft');
  },
  async 'sends with the chosen settings'() {
    await choose('resolution', 'single768');
    await choose('pages', '1-3');
    await key('Enter', true);
    await until(`jobs[0].state === 'done'`, 'job');
    assert.equal(await js(`jobs[0].options.resolution`), 'single768');
    assert.equal(await js(`jobs[0].options.pages`), '1-3');
    assert.equal(await hidden('panel'), true);
    await choose('resolution', 'dynamic');
  },
  async 'pages through the result'() {
    await js(`jobs[0].page = 0; render()`);
    assert.equal(await text('pageLabel'), 'Page 1 · 1 of 3');
    assert.match(await text('stats'), /1,121 → 174 tokens · ×0\.16/);
    await key('ArrowRight');
    assert.equal(await text('pageLabel'), 'Page 2 · 2 of 3');
    await key('ArrowLeft');
    await shot('rendered');
  },
  async 'sanitizes model output and typesets formulas'() {
    assert.equal(await js(`!!window.pwned`), false);
    assert.equal(await js(`document.querySelectorAll('#view script, #view img[src^="http"]').length`), 0);
    assert.equal(await js(`document.querySelectorAll('#view .katex').length`), 1);
  },
  async 'switches views with number keys'() {
    await key('3');
    assert.match(await text('view'), /<\|ref\|>/);
    await key('4');
    await until(`document.querySelector('#view .mark')`, 'layout boxes');
    await shot('layout');
    await key('1');
  },
  async 'command palette filters and runs commands'() {
    await key('k', true);
    assert.equal(await js(`document.getElementById('palette').open`), true);
    await shot('palette');
    await js(`const i = document.getElementById('paletteInput'); i.value = 'task free'; i.dispatchEvent(new Event('input'))`);
    await key('Enter');
    assert.equal(await js(`document.getElementById('palette').open`), false);
    assert.equal(await js(`document.getElementById('prompt').value`), '<image>\nFree OCR.');
    assert.equal(await hidden('panel'), false);
  },
  async 'sends several files at once; errors do not block the queue'() {
    await add('fail.bin', 'photo.png');
    assert.equal(await hidden('sendAll'), false);
    await click('#sendAll');
    await until(`jobs[2].state === 'done'`, 'queued job');
    await js(`select(jobs[1])`);
    assert.match(await text('view'), /Unsupported file type/);
  },
  async 'sends a finished file again and keeps the old result'() {
    await js(`select(jobs[2])`);
    assert.equal(await hidden('panel'), true);
    await click('#togglePanel');
    await click('#send');
    await until(`jobs.length === 4 && jobs[3].state === 'done'`, 'second run');
    assert.equal(await js(`jobs[2].pages.length`), 1);
  },
  async 'removes a draft'() {
    await add('unwanted.png');
    assert.equal(await hidden('pagesRow'), true);
    await click('#remove');
    assert.equal(await js(`jobs.length`), 4);
  },
  async 'stops a running job with Escape'() {
    await add('slow.png', 'next.png');
    await sendAll();
    await until(`jobs[4].live !== ''`, 'streaming');
    await js(`select(jobs[4])`);
    assert.equal(await hidden('panel'), true);
    await shot('running');
    await key('Escape');
    await until(`running === null`, 'stop');
    assert.deepEqual(await js(`jobs.slice(4).map((j) => j.state)`), ['cancelled', 'cancelled']);
  },
  async 'keeps the history in SQLite without copying files'() {
    await wait(200);
    assert.deepEqual(rows('SELECT state FROM jobs ORDER BY created_at, rowid').map((r) => r.state),
      ['done', 'error', 'done', 'done', 'cancelled', 'cancelled']);
    assert.equal(rows('SELECT * FROM pages').length, 5);
    assert.match(rows('SELECT options FROM jobs ORDER BY rowid')[0].options, /single768/);
    const results = path.join(temp, 'output');
    const copies = fs.existsSync(results) ? fs.readdirSync(results, { recursive: true }).filter((f) => /\.(png|jpg|pdf)$/.test(f)) : [];
    assert.deepEqual(copies, []);
  },
  async 'restores the history after a reload'() {
    win.webContents.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await until(`jobs.length === 6 && engineEvent === 'ready'`, 'history');
    await js(`select(jobs[0])`);
    assert.match(await text('view'), /Quarterly Sales Report/);
    assert.equal(await text('pageLabel'), 'Page 1 · 1 of 3');
  },
  async 'says when a file is no longer available'() {
    fs.rmSync(path.join(files, 'report.pdf'));
    await js(`select(jobs[0])`);
    await until(`jobs[0].missing`, 'missing file');
    assert.match(await text('view'), /File no longer available/);
    assert.match(await text('view'), /Quarterly Sales Report/);
    await shot('missing');
    await key('5');
    assert.equal(await js(`document.querySelectorAll('#view img').length`), 0);
    assert.match(await text('view'), /File no longer available/);
    await click('#togglePanel');
    assert.equal(await js(`document.getElementById('send').disabled`), true);
    await key('1');
  },
  async 'deletes from the history in two clicks, leaving the source file'() {
    await js(`select(jobs[2])`);
    await click('#togglePanel');
    await click('#remove');
    assert.equal(await js(`jobs.length`), 6);
    await click('#remove');
    await until(`jobs.length === 5`, 'delete');
    await wait(200);
    assert.equal(rows('SELECT * FROM jobs').length, 5);
    assert.equal(fs.existsSync(path.join(files, 'photo.png')), true);
  },
  async 'unloads the model'() {
    await click('#toggleEngine');
    await until(`engineEvent === 'unloaded'`, 'unload');
  },
};

app.whenReady().then(async () => {
  let failed = 0;
  const errors = [];
  try {
    for (let i = 0; i < 100 && !(win = BrowserWindow.getAllWindows()[0]); i++) await wait(50);
    win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
    if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
    for (const [name, test] of Object.entries(tests)) {
      try {
        await test();
        console.log(`ok   ${name}`);
      } catch (error) {
        failed++;
        console.log(`FAIL ${name}\n     ${error.message}`);
      }
    }
    // The blocked remote image in the fixture is expected to be removed, not requested.
    if (errors.length) { failed++; console.log(`FAIL console errors:\n     ${errors.join('\n     ')}`); }
  } catch (error) {
    failed++;
    console.log(error.stack);
  }
  fs.rmSync(temp, { recursive: true, force: true });
  app.exit(failed ? 1 : 0);
});

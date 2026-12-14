const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu } = require('electron');
const { spawn, execFile } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { pathToFileURL } = require('url');
const openHistory = require('./history');

const ROOT = path.join(__dirname, '..');
const PYTHON = path.join(ROOT, '.venv', 'bin', 'python');
// The two overrides let the tests run a fake worker, so no model is loaded.
const WORKER = process.env.LOCAL_OCR_WORKER || path.join(ROOT, 'backend', 'worker.py');
const OUTPUT = process.env.LOCAL_OCR_OUTPUT || path.join(ROOT, 'output');

let win;
let worker = null;
let status = { event: 'unloaded' };
let pendingId = null;
let history;

const baseUrl = (dir) => (dir ? `${pathToFileURL(dir).href}/` : null);

function send(message) {
  if (win && !win.isDestroyed()) win.webContents.send('worker', message);
}

function setStatus(message) {
  status = message;
  send(message);
}

function startWorker() {
  if (worker) return;
  const child = spawn(PYTHON, ['-I', WORKER], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  worker = child;
  let log = '';
  child.stderr.on('data', (data) => {
    process.stderr.write(data);
    log = (log + data).slice(-2000);
  });
  child.stdin.on('error', () => {});
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (worker !== child) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (['loading', 'ready', 'fatal'].includes(message.event)) return setStatus(message);
    if (['done', 'error', 'cancelled'].includes(message.event)) pendingId = null;
    if (message.event === 'page_done') {
      history.addPage(message.id, message);
      message.baseUrl = baseUrl(history.get(message.id)?.out_dir);
    }
    send(message);
  });
  const stopped = (reason) => {
    if (worker !== child) return;
    worker = null;
    if (pendingId !== null) send({ event: 'error', id: pendingId, message: `The OCR engine stopped. ${reason}` });
    pendingId = null;
    if (status.event !== 'fatal') setStatus({ event: 'fatal', message: reason });
  };
  child.on('error', (error) => stopped(`${error.message}. Run ./setup.sh first.`));
  child.on('exit', (code) => stopped(`Exit code ${code}.\n${log.trim().split('\n').slice(-4).join('\n')}`));
  setStatus({ event: 'loading' });
}

function stopWorker() {
  if (!worker) return;
  const child = worker;
  worker = null;
  pendingId = null;
  child.kill('SIGKILL');
  setStatus({ event: 'unloaded' });
}

function command(message) {
  if (worker) worker.stdin.write(`${JSON.stringify(message)}\n`);
}

// A row as the window sees it.
function toJob(row) {
  const base = baseUrl(row.out_dir);
  return {
    id: row.id,
    path: row.path,
    state: row.state,
    range: row.range,
    options: row.options ? JSON.parse(row.options) : undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    missing: !fs.existsSync(row.path),
    pages: history.pages(row.id).map((page) => ({ ...page, baseUrl: base })),
  };
}

ipcMain.handle('history', () => history.list().map(toJob));
ipcMain.handle('create', (_event, file) => {
  const id = randomUUID();
  history.create(id, String(file));
  return toJob(history.get(id));
});
ipcMain.handle('save', (_event, job) => history.save(job));
ipcMain.handle('delete', (_event, id) => {
  const dir = history.get(id)?.out_dir;
  history.delete(id);
  // Only ever our own results folder, never the source file.
  if (dir && path.dirname(dir) === OUTPUT) fs.rmSync(dir, { recursive: true, force: true });
});
ipcMain.handle('exists', (_event, id) => {
  const row = history.get(id);
  return !!row && fs.existsSync(row.path);
});
// A page is rendered from the original file each time it is needed.
ipcMain.handle('page-image', (_event, id, page) => {
  const row = history.get(id);
  if (!row || !fs.existsSync(row.path)) return { missing: true };
  const dpi = JSON.parse(row.options ?? '{}').dpi ?? 144;
  return new Promise((resolve) => {
    execFile(
      PYTHON, ['-I', '-W', 'ignore', path.join(ROOT, 'backend', 'render.py'), row.path, String(Number(page)), String(Number(dpi))],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 120000 },
      (error, stdout) => resolve(error ? { error: 'This page could not be displayed.' } : { url: `data:image/png;base64,${stdout.toString('base64')}` }),
    );
  });
});

ipcMain.handle('status', () => status);
ipcMain.handle('load', () => startWorker());
ipcMain.handle('unload', () => stopWorker());
ipcMain.handle('cancel', () => command({ cmd: 'cancel' }));
ipcMain.handle('pick', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  return result.filePaths;
});
ipcMain.handle('run', (_event, id, options) => {
  startWorker();
  const row = history.get(id);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  const name = path.parse(row.path).name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 60);
  const outDir = path.join(OUTPUT, `${stamp}_${name}_${id.slice(0, 8)}`);
  history.setOutDir(id, outDir);
  pendingId = id;
  command({ cmd: 'run', id, file: row.path, outDir, options });
});
ipcMain.handle('copy', (_event, text) => clipboard.writeText(String(text)));
ipcMain.handle('open-folder', (_event, id) => {
  const dir = history.get(id)?.out_dir;
  fs.mkdirSync(OUTPUT, { recursive: true });
  return shell.openPath(dir && fs.existsSync(dir) ? dir : OUTPUT);
});
ipcMain.handle('export', async (_event, id) => {
  const row = history.get(id);
  if (!row?.out_dir) return null;
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose where to save the results',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled) return null;
  const target = path.join(result.filePaths[0], path.basename(row.out_dir));
  if (fs.existsSync(row.out_dir)) {
    fs.cpSync(row.out_dir, target, { recursive: true });
  } else {
    // The results folder was removed; the text is still in the history.
    const pages = history.pages(id);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'result.md'), pages.map((p) => p.markdown).join('\n\n'));
    fs.writeFileSync(path.join(target, 'raw.txt'), pages.map((p) => p.raw).join('\n\n'));
  }
  return target;
});

// A second copy would load a second model and run the GPU out of memory.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (win?.isMinimized()) win.restore();
  win?.focus();
});

app.whenReady().then(() => {
  history = openHistory(path.join(app.getPath('userData'), 'history.db'));
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1300,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Nearsighted Walrus',
    icon: path.join(__dirname, 'assets', 'logo.png'),
    backgroundColor: '#08090a',
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  startWorker();
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  worker?.kill('SIGKILL');
  worker = null;
  history?.close();
});

const $ = (id) => document.getElementById(id);

const PRESETS = [
  ['Markdown + layout', '<image>\n<|grounding|>Convert the document to markdown.'],
  ['Free OCR (text only)', '<image>\nFree OCR.'],
  ['Text boxes (extra)', '<image>\n<|grounding|>OCR this image.'],
  ['Extract text (extra)', '<image>\nExtract the text in the image.'],
  ['Parse figure (extra)', '<image>\nParse the figure.'],
  ['Describe image (extra)', '<image>\nDescribe this image in detail.'],
  ['Locate (extra)', '<image>\nLocate <|ref|>{target}<|/ref|> in the image.'],
  ['Custom prompt', null],
];
const SETTINGS = ['preset', 'target', 'prompt', 'resolution', 'globalSize', 'dpi', 'repetitionGuard', 'ngramSize', 'maxTokens'];
const BUSY = ['queued', 'starting', 'preparing', 'running'];
const PICTURE = /\.(png|jpe?g|webp|bmp|gif|tiff?|heic|heif)$/i; // no DPI to choose
const ONE_PAGE = /\.(png|jpe?g|webp|bmp|heic|heif)$/i;

const jobs = [];
let running = null; // job being processed
let selected = null; // job being viewed
let tab = 'rendered';
let engineEvent = 'loading';

// ---------------------------------------------------------------- options

PRESETS.forEach(([label], i) => $('preset').add(new Option(label, i)));

function syncOptions() {
  const template = PRESETS[$('preset').value][1];
  $('targetRow').hidden = !template?.includes('{target}');
  if (template) $('prompt').value = template.replace('{target}', $('target').value || 'the title');
  $('prompt').readOnly = !!template;
  $('globalRow').hidden = $('resolution').value !== 'dynamic';
  localStorage.settings = JSON.stringify(Object.fromEntries(SETTINGS.map((id) => [id, $(id).value])));
}

const saved = JSON.parse(localStorage.settings || '{}');
for (const id of SETTINGS) if (saved[id] !== undefined) $(id).value = saved[id];
syncOptions();
for (const id of SETTINGS) $(id).addEventListener('input', syncOptions);

function options(job) {
  return {
    ...Object.fromEntries(['prompt', 'resolution', 'globalSize', 'dpi', 'repetitionGuard', 'ngramSize', 'maxTokens']
      .map((id) => [id, $(id).value])),
    pages: job.range,
  };
}

// ---------------------------------------------------------------- queue
// A file starts as a draft and only runs once it is sent.

let sends = 0;

// History rows from the main process, plus the state only the window needs.
function toJob(row) {
  return { ...row, name: row.path.split('/').pop(), panel: row.state === 'draft', page: 0, live: '' };
}

const newJob = async (path) => toJob(await window.ocr.create(path));

function persist(job) {
  const { id, state, range, options, error } = job;
  window.ocr.save({ id, state, range, options, error });
}

async function addFiles(paths) {
  const added = await Promise.all(paths.filter(Boolean).map(newJob));
  if (!added.length) return;
  jobs.push(...added);
  select(added[0]);
}

const panelOpen = (job) => !!job && job.panel && !BUSY.includes(job.state);

async function send(list) {
  for (let job of list) {
    if (BUSY.includes(job.state) || !(await checkFile(job))) continue;
    if (job.state !== 'draft') {
      // Keep the earlier result and run the file as a new entry.
      job.panel = false;
      const again = Object.assign(await newJob(job.path), { range: job.range });
      jobs.push(again);
      if (selected === job) selected = again;
      job = again;
    }
    Object.assign(job, { state: 'queued', panel: false, options: options(job), order: ++sends });
    persist(job);
  }
  pump();
  render();
}

function remove(job) {
  if (!job || BUSY.includes(job.state)) return;
  const index = jobs.indexOf(job);
  jobs.splice(index, 1);
  window.ocr.delete(job.id);
  if (selected === job) selected = jobs[Math.min(index, jobs.length - 1)] ?? null;
  render();
}

async function pump() {
  if (running) return;
  const job = jobs.filter((j) => j.state === 'queued').sort((a, b) => a.order - b.order)[0];
  if (!job) return;
  running = job;
  job.state = 'starting';
  persist(job);
  await window.ocr.run(job.id, job.options);
  render();
}

function finish(job, state, message) {
  job.state = state;
  job.error = message;
  job.live = '';
  running = null;
  persist(job);
  pump();
}

function cancelQueued() {
  for (const job of jobs) {
    if (job.state !== 'queued') continue;
    job.state = 'cancelled';
    persist(job);
  }
}

// The history only references files, so they can be moved or deleted at any time.
async function checkFile(job) {
  const missing = !(await window.ocr.exists(job.id));
  if (missing !== job.missing) {
    job.missing = missing;
    render();
  }
  return !missing;
}

const pickFiles = async () => addFiles(await window.ocr.pick());
$('open').onclick = pickFiles;
document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  addFiles([...e.dataTransfer.files].map((f) => window.ocr.pathFor(f)));
});

// ---------------------------------------------------------------- rendering

function renderMarkdown(text, baseUrl) {
  // Keep formulas away from the Markdown parser, then typeset them.
  const formulas = [];
  const source = text.replace(/\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$\$([\s\S]+?)\$\$/g, (_m, a, b, c) => {
    formulas.push({ tex: a ?? b ?? c, display: b === undefined });
    return `@@math${formulas.length - 1}@@`;
  });
  let html = DOMPurify.sanitize(marked.parse(source), { FORBID_TAGS: ['style', 'form', 'input'], FORBID_ATTR: ['style'] });
  html = html.replace(/@@math(\d+)@@/g, (_m, i) => {
    const f = formulas[i];
    return f ? katex.renderToString(f.tex, { displayMode: f.display, throwOnError: false }) : '';
  });
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const img of template.content.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    if (/^page_\d+\/images\/\d+\.jpg$/.test(src)) img.src = new URL(src, baseUrl).href;
    else img.remove();
  }
  return template.content;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text ?? '';
  return node;
}

function renderQueue() {
  $('count').textContent = jobs.length || '';
  $('queue').replaceChildren(...[...jobs].reverse().map((job) => {
    const item = element('li', job === selected ? 'selected' : '');
    const button = element('button', '');
    button.type = 'button';
    const state = job.state === 'draft' ? 'not sent yet' : job.state;
    button.title = `${job.path}\n${new Date(job.createdAt).toLocaleString()}\n${job.missing ? 'file no longer available' : state}`;
    item.classList.toggle('missing', job.missing);
    const progress = job.state === 'running' && job.total > 1 ? `${job.pages.length + 1}/${job.total}` : '';
    button.append(element('i', `status ${job.state}`), element('span', 'name', job.name), element('span', 'meta', progress));
    button.onclick = () => select(job);
    item.append(button);
    return item;
  }));
}

function select(job) {
  selected = job;
  confirmingDelete = false;
  $('pages').value = job.range;
  render();
  checkFile(job);
}

window.addEventListener('focus', () => { if (selected) checkFile(selected); });

function emptyState(title, detail, action) {
  const box = element('div', 'empty');
  box.innerHTML = '<svg class="glyph" viewBox="0 0 16 16"><path d="M4 1.5h5L13 5v9.5H4zM9 1.5V5h4M6 8h5M6 10.5h5"/></svg>';
  box.append(element('strong', '', title), element('span', '', detail));
  if (action) {
    const button = element('button', '', action);
    button.type = 'button';
    button.onclick = pickFiles;
    box.append(button);
  }
  return box;
}

const busy = (job) => job === running;

function renderPanel() {
  const job = selected;
  $('panel').hidden = !panelOpen(job);
  if (!panelOpen(job)) return;
  $('panelFile').textContent = job.name;
  $('panelFile').title = job.path;
  $('pagesRow').hidden = ONE_PAGE.test(job.name);
  $('dpiRow').hidden = PICTURE.test(job.name) || ONE_PAGE.test(job.name);
  $('send').firstChild.textContent = job.state === 'draft' ? 'Send' : 'Send again';
  $('send').disabled = job.missing;
  $('remove').textContent = confirmingDelete ? 'Click again to delete'
    : job.state === 'draft' ? 'Remove file' : 'Delete from history';
  const drafts = jobs.filter((j) => j.state === 'draft').length;
  $('sendAll').hidden = job.state !== 'draft' || drafts < 2;
  $('sendAll').textContent = `Send all ${drafts} files with these settings`;
}

const UNAVAILABLE = 'File no longer available';
const unavailable = (job) => emptyState(UNAVAILABLE, job.path);

// Rendered pages, kept in memory only.
const pictures = new Map();

function picture(job, number) {
  const key = `${job.id}:${number}`;
  const entry = pictures.get(key);
  if (entry) return entry;
  pictures.set(key, { loading: true });
  window.ocr.pageImage(job.id, number).then((result) => {
    if (result.missing) {
      job.missing = true;
      pictures.delete(key);
    } else {
      pictures.set(key, result);
    }
    render();
  });
  return pictures.get(key);
}

// The source page, optionally with the boxes the model reported (0-999 coordinates).
function pageView(job, number, boxes, caption) {
  const { url, error } = picture(job, number);
  if (!url) return emptyState(error ?? 'Loading the page…', job.name);
  const box = element('div', 'preview');
  const frame = element('div', 'frame');
  const img = element('img', '');
  img.src = url;
  frame.append(img);
  for (const { label, x1, y1, x2, y2 } of boxes) {
    const mark = element('div', 'mark');
    Object.assign(mark.style, {
      left: `${x1 / 9.99}%`, top: `${y1 / 9.99}%`,
      width: `${(x2 - x1) / 9.99}%`, height: `${(y2 - y1) / 9.99}%`,
    });
    mark.append(element('span', '', label));
    frame.append(mark);
  }
  box.append(frame);
  if (caption) box.append(element('span', '', caption));
  return box;
}

function parseBoxes(raw) {
  const boxes = [];
  for (const [, label, list] of raw.matchAll(/<\|ref\|>([\s\S]*?)<\|\/ref\|><\|det\|>([\s\S]*?)<\|\/det\|>/g)) {
    let points;
    try { points = JSON.parse(list); } catch { continue; }
    if (!Array.isArray(points)) continue;
    for (const p of points) {
      if (Array.isArray(p) && p.length === 4 && p.every(Number.isFinite)) {
        boxes.push({ label, x1: p[0], y1: p[1], x2: p[2], y2: p[3] });
      }
    }
  }
  return boxes;
}

const pageCount = (job) => (job ? job.pages.length + (busy(job) ? 1 : 0) : 0);

function render() {
  renderQueue();
  renderPanel();
  const job = selected;
  const page = job?.pages[job.page];
  const view = $('view');
  const streaming = job && busy(job) && job.page >= job.pages.length;
  const count = pageCount(job);

  $('fileName').textContent = job?.name ?? 'No file selected';
  $('pager').hidden = count < 2;
  $('pageLabel').textContent = `Page ${page?.page ?? job?.page + 1} · ${job?.page + 1} of ${Math.max(count, 1)}`;
  $('prev').disabled = !job || job.page <= 0;
  $('next').disabled = !job || job.page >= count - 1;

  const { imageTokens, outputTokens, truncated } = page?.stats ?? {};
  $('stats').textContent = page
    ? `${imageTokens.toLocaleString('en')} → ${outputTokens.toLocaleString('en')} tokens · ×${(outputTokens / imageTokens).toFixed(2)}${truncated ? ' · cut off' : ''}`
    : '';
  $('stats').title = 'Image tokens → text tokens';

  const done = !!job?.pages.length;
  $('copy').disabled = $('export').disabled = !done;
  $('togglePanel').hidden = !job || BUSY.includes(job.state);
  $('cancel').hidden = !running;

  const progress = $('progress');
  progress.classList.toggle('busy', !!running && !(running.total > 1));
  progress.firstElementChild.style.width = running?.total > 1 ? `${(running.pages.length / running.total) * 100}%` : '0';

  if (!job) return view.replaceChildren(emptyState('Drop files to read them', 'Images, PDF, Office and text files. Nothing leaves this computer.', 'Choose files'));
  if (job.state === 'draft') {
    if (job.missing) return view.replaceChildren(unavailable(job));
    return view.replaceChildren(pageView(job, 1, [], 'Choose the settings on the left, then press Send.'));
  }
  if (streaming) {
    const waiting = engineEvent === 'ready' ? 'Reading…' : 'Loading the model…';
    return view.replaceChildren(job.live ? element('pre', '', job.live) : emptyState(waiting, job.name));
  }
  if (!page) {
    if (job.error) return view.replaceChildren(element('p', 'banner', job.error));
    if (job.missing) return view.replaceChildren(unavailable(job));
    return view.replaceChildren(emptyState({ queued: 'Waiting in the queue', cancelled: 'Stopped' }[job.state] ?? job.state, job.name));
  }

  if (tab === 'rendered') {
    const doc = element('div', 'doc');
    doc.append(renderMarkdown(page.markdown, page.baseUrl));
    view.replaceChildren(page.markdown ? doc : emptyState('No text output', 'See the Raw and Layout tabs.'));
  } else if (tab === 'markdown' || tab === 'raw') {
    view.replaceChildren(element('pre', '', tab === 'raw' ? page.raw : page.markdown));
  } else {
    const boxes = tab === 'boxes' ? parseBoxes(page.raw) : [];
    if (job.missing) view.replaceChildren(unavailable(job));
    else if (tab === 'boxes' && !boxes.length) view.replaceChildren(emptyState('No layout boxes', 'Use the “Markdown + layout” or “Text boxes” task.'));
    else view.replaceChildren(pageView(job, page.page, boxes));
  }
  if (job.missing) view.prepend(element('p', 'banner muted', `${UNAVAILABLE}: ${job.path}`));
  if (job.error) view.prepend(element('p', 'banner', job.error));
}

// ---------------------------------------------------------------- actions

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3000);
}

function setTab(name) {
  tab = name;
  for (const button of $('tabs').children) button.classList.toggle('active', button.dataset.tab === name);
  render();
}

function turnPage(step) {
  if (!selected) return;
  const next = selected.page + step;
  if (next < 0 || next >= pageCount(selected)) return;
  selected.page = next;
  $('view').scrollTop = 0;
  render();
}

$('tabs').onclick = (e) => { if (e.target.dataset.tab) setTab(e.target.dataset.tab); };
$('prev').onclick = () => turnPage(-1);
$('next').onclick = () => turnPage(1);
$('copy').onclick = async () => {
  if ($('copy').disabled) return;
  await window.ocr.copy(selected.pages.map((p) => (tab === 'raw' ? p.raw : p.markdown)).join('\n\n'));
  toast(tab === 'raw' ? 'Raw output copied' : 'Markdown copied');
};
$('export').onclick = async () => {
  if ($('export').disabled) return;
  const target = await window.ocr.exportResults(selected.id);
  if (target) toast(`Saved to ${target}`);
};
$('folder').onclick = () => window.ocr.openFolder(selected?.id);
$('cancel').onclick = () => {
  if (!running) return;
  cancelQueued();
  window.ocr.cancel();
  render();
};
function togglePanel(open = !selected?.panel) {
  if (!selected || BUSY.includes(selected.state)) return;
  selected.panel = open;
  render();
}
$('togglePanel').onclick = () => togglePanel();
$('closePanel').onclick = () => togglePanel(false);
$('send').onclick = () => { if (panelOpen(selected)) send([selected]); };
$('sendAll').onclick = () => send(jobs.filter((j) => j.state === 'draft'));
let confirmingDelete = false;
$('remove').onclick = () => {
  // Deleting a result takes two clicks.
  if (selected?.state !== 'draft' && !confirmingDelete) {
    confirmingDelete = true;
    return render();
  }
  confirmingDelete = false;
  remove(selected);
};
$('pages').addEventListener('input', () => { if (selected) selected.range = $('pages').value; });

// ---------------------------------------------------------------- command palette

let choices = [];
let active = 0;

function commands() {
  const press = (id) => () => $(id).click();
  return [
    ['Add files…', 'Ctrl O', pickFiles],
    ['Send file', 'Ctrl ↵', press('send'), panelOpen(selected)],
    ['Send all files', '', press('sendAll'), jobs.filter((j) => j.state === 'draft').length > 1],
    [selected?.state === 'draft' ? 'Remove file' : 'Delete from history…', '', () => { togglePanel(true); press('remove')(); }, !!selected && !BUSY.includes(selected.state)],
    ['Copy all pages', '', press('copy'), !$('copy').disabled],
    ['Save results to a folder…', '', press('export'), !$('export').disabled],
    ['Open output folder', '', press('folder')],
    ['Stop', 'Esc', press('cancel'), !!running],
    ['Show or hide settings', 'Ctrl .', press('togglePanel'), !!selected && !BUSY.includes(selected.state)],
    [`${$('toggleEngine').textContent} model`, '', press('toggleEngine')],
    ...[...$('tabs').children].map((b, i) => [`View: ${b.textContent}`, `${i + 1}`, () => setTab(b.dataset.tab)]),
    ...PRESETS.map(([label], i) => [`Task: ${label}`, '', () => {
      $('preset').value = i;
      syncOptions();
      togglePanel(true);
      toast(`Task set to ${label}`);
    }]),
    ...jobs.map((job) => [job.name, 'File', () => select(job)]),
  ].filter(([, , , enabled = true]) => enabled);
}

function renderPalette() {
  const words = $('paletteInput').value.toLowerCase().split(/\s+/).filter(Boolean);
  choices = commands().filter(([label]) => words.every((w) => label.toLowerCase().includes(w)));
  active = Math.min(active, Math.max(choices.length - 1, 0));
  $('paletteList').replaceChildren(...choices.map(([label, hint], i) => {
    const item = element('li', i === active ? 'active' : '');
    item.append(element('span', '', label), element('span', '', hint));
    item.onmousemove = () => { if (active !== i) { active = i; renderPalette(); } };
    item.onclick = () => runChoice(i);
    return item;
  }));
  if (!choices.length) $('paletteList').append(element('li', 'none', 'No matching command'));
  $('paletteList').querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

function openPalette() {
  if ($('palette').open) return $('palette').close();
  $('paletteInput').value = '';
  active = 0;
  renderPalette();
  $('palette').showModal();
}

function runChoice(index) {
  const choice = choices[index];
  if (!choice) return;
  $('palette').close();
  choice[2]();
}

$('commands').onclick = openPalette;
$('paletteInput').oninput = () => { active = 0; renderPalette(); };
$('palette').onclick = (e) => { if (e.target === $('palette')) $('palette').close(); };

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); return openPalette(); }
  if ($('palette').open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % (choices.length || 1);
      renderPalette();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runChoice(active);
    }
    return;
  }
  if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); return pickFiles(); }
  if (mod && e.key === '.') return togglePanel();
  if (mod && e.key === 'Enter') return $('send').click();
  if (e.key === 'Escape') return $('cancel').click();
  if (mod || e.altKey || e.target.closest('input, textarea, select')) return;
  if (e.key === 'ArrowLeft') turnPage(-1);
  else if (e.key === 'ArrowRight') turnPage(1);
  else if (e.key >= '1' && e.key <= '5') setTab($('tabs').children[e.key - 1].dataset.tab);
});

// ---------------------------------------------------------------- engine

function showEngine(message) {
  engineEvent = message.event;
  $('engine').textContent = {
    loading: 'Loading model…',
    ready: message.gpu?.replace('NVIDIA GeForce ', ''),
    unloaded: 'Model unloaded',
    fatal: message.message,
  }[message.event];
  $('dot').className = message.event;
  $('toggleEngine').textContent = ['ready', 'loading'].includes(message.event) ? 'Unload' : 'Load';
}

$('toggleEngine').onclick = () => {
  if (!['ready', 'loading'].includes(engineEvent)) return window.ocr.load();
  cancelQueued();
  if (running) finish(running, 'cancelled');
  window.ocr.unload();
  render();
};

window.ocr.onMessage((message) => {
  if (['loading', 'ready', 'fatal', 'unloaded'].includes(message.event)) {
    showEngine(message);
    return render();
  }
  // Tokens carry no job id: they belong to the running job.
  const job = message.event === 'token' ? running : jobs.find((j) => j.id === message.id);
  if (!job) return;
  if (message.event === 'token') {
    job.live += message.text;
    if (job === selected && job.page >= job.pages.length) {
      const pre = $('view').querySelector('pre');
      if (!pre) return render();
      pre.textContent = job.live;
      $('view').scrollTop = $('view').scrollHeight;
    }
    return;
  }
  if (message.event === 'job_preparing') job.state = 'preparing';
  if (message.event === 'job_start') { job.state = 'running'; job.total = message.total; persist(job); }
  if (message.event === 'page_start') job.live = '';
  if (message.event === 'page_done') { job.pages.push(message); job.live = ''; }
  if (message.event === 'done') finish(job, 'done');
  if (message.event === 'cancelled') finish(job, 'cancelled');
  if (message.event === 'error') finish(job, 'error', message.message);
  if (job.state !== 'running') job.page = Math.min(job.page, Math.max(job.pages.length - 1, 0));
  render();
});

window.ocr.status().then((message) => { showEngine(message); render(); });
window.ocr.history().then((rows) => {
  jobs.unshift(...rows.map(toJob));
  render();
});

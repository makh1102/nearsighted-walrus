// History in SQLite: file paths, settings and results. Source files are never copied.
const { DatabaseSync } = require('node:sqlite');

const UNFINISHED = "('starting', 'preparing', 'running')";

module.exports = function openHistory(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id         TEXT PRIMARY KEY,
      path       TEXT NOT NULL,
      state      TEXT NOT NULL DEFAULT 'draft',
      range      TEXT NOT NULL DEFAULT '',
      options    TEXT,
      error      TEXT,
      out_dir    TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pages (
      job_id        TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      idx           INTEGER NOT NULL,
      page          INTEGER NOT NULL,
      markdown      TEXT NOT NULL,
      raw           TEXT NOT NULL,
      image_tokens  INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      truncated     INTEGER NOT NULL,
      PRIMARY KEY (job_id, idx)
    );
    -- Whatever was in flight when the app last closed.
    UPDATE jobs SET state = 'draft' WHERE state = 'queued';
    UPDATE jobs SET state = 'cancelled', error = 'The app closed before this file finished.'
      WHERE state IN ${UNFINISHED};
  `);

  const job = db.prepare('SELECT * FROM jobs WHERE id = ?');
  const pages = db.prepare('SELECT * FROM pages WHERE job_id = ? ORDER BY idx');

  return {
    get: (id) => job.get(id),
    pages: (id) => pages.all(id).map((p) => ({
      index: p.idx,
      page: p.page,
      markdown: p.markdown,
      raw: p.raw,
      stats: { imageTokens: p.image_tokens, outputTokens: p.output_tokens, truncated: !!p.truncated },
    })),
    list: () => db.prepare('SELECT * FROM jobs ORDER BY created_at, rowid').all(),
    create(id, path) {
      db.prepare('INSERT INTO jobs (id, path, created_at) VALUES (?, ?, ?)').run(id, path, Date.now());
    },
    save({ id, state, range, options, error }) {
      db.prepare('UPDATE jobs SET state = ?, range = ?, options = ?, error = ? WHERE id = ?')
        .run(state, range ?? '', options ? JSON.stringify(options) : null, error ?? null, id);
    },
    setOutDir(id, dir) {
      db.prepare('UPDATE jobs SET out_dir = ? WHERE id = ?').run(dir, id);
    },
    addPage(id, p) {
      // The job may have been deleted while its last page was still arriving.
      if (!job.get(id)) return;
      db.prepare('INSERT OR REPLACE INTO pages VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, p.index, p.page, p.markdown, p.raw, p.stats.imageTokens, p.stats.outputTokens, p.stats.truncated ? 1 : 0);
    },
    delete(id) {
      db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    },
    close: () => db.close(),
  };
};

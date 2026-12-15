const http = require('node:http');
const net = require('node:net');
const { createHash, randomBytes } = require('node:crypto');

function normalizeUrl(value) {
  if (typeof value !== 'string') throw new Error('URL должен быть строкой');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Ожидается HTTP/HTTPS URL');
  return url.href;
}

function extractUrls(text) {
  const urls = new Set();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`\[\]{}]+/gi)) {
    let value = match[0];
    // Remove prose punctuation and unmatched Markdown closing parentheses.
    value = value.replace(/[.,;!?]+$/, '');
    while (value.endsWith(')') && (value.match(/\)/g) || []).length > (value.match(/\(/g) || []).length) {
      value = value.slice(0, -1);
    }
    try { urls.add(normalizeUrl(value)); } catch { /* Not a complete URL. */ }
  }
  return urls;
}

class UrlIndex {
  constructor(vault) {
    this.vault = vault;
    this.urls = new Set();
    this.notes = new Map();
    this.ready = false;
    this.scanning = null;
    this.stopped = false;
    this.noteCount = 0;
    this.lastScan = null;
  }
  scan() {
    if (this.scanning) return this.scanning;
    this.scanning = this.rebuild().finally(() => { this.scanning = null; });
    return this.scanning;
  }
  async rebuild() {
    const next = new Set();
    const notes = new Map();
    const files = this.vault.getMarkdownFiles();
    for (const file of files) {
      if (this.stopped) throw new Error('Плагин выключен');
      const text = await this.vault.read(file);
      for (const url of extractUrls(text)) {
        next.add(url);
        if (!notes.has(url)) notes.set(url, []);
        notes.get(url).push({ path: file.path, name: file.basename || file.path, revision: revision(text) });
      }
    }
    if (this.stopped) throw new Error('Плагин выключен');
    this.urls = next;
    this.notes = notes;
    this.ready = true;
    this.noteCount = files.length;
    this.lastScan = new Date();
  }
  async has(url) {
    const key = normalizeUrl(url);
    if (!this.ready) await this.scan();
    return this.urls.has(key);
  }
}

function revision(text) { return createHash('sha256').update(text).digest('hex'); }

class NoteActions {
  constructor(app, index) { this.app = app; this.index = index; this.busy = new Set(); }
  async refresh() {
    if (this.index.scanning) await this.index.scanning;
    await this.index.scan();
  }
  async lookup(url) {
    await this.refresh();
    const notes = this.index.notes.get(normalizeUrl(url)) || [];
    return { existed: notes.length > 0, notes, vault: this.app.vault.getName(), apiVersion: 2 };
  }
  async run(action, input) {
    if (!['open', 'delete', 'replace'].includes(action)) throw new Error('Неизвестное действие');
    const { path, url } = input;
    if (typeof path !== 'string' || !path.endsWith('.md')) throw new Error('Выберите Markdown-заметку');
    if (this.busy.has(path)) throw new Error('Операция с этой заметкой уже выполняется');
    this.busy.add(path);
    try {
      const file = this.app.vault.getMarkdownFiles().find(file => file.path === path);
      if (!file) throw new Error('Заметка больше не существует. Откройте меню заново.');
      const key = normalizeUrl(url);
      const validate = text => {
        if (!extractUrls(text).has(key)) throw new Error('В заметке больше нет этого URL. Откройте меню заново.');
        if (action !== 'open' && revision(text) !== input.revision) throw new Error('Заметка изменилась. Откройте меню заново перед заменой или удалением.');
      };
      validate(await this.app.vault.read(file));
      if (action === 'open') {
        await this.app.workspace.getLeaf(false).openFile(file);
        return { success: true, openUrl: `obsidian://open?vault=${encodeURIComponent(this.app.vault.getName())}&file=${encodeURIComponent(path)}` };
      }
      if (action === 'delete') {
        await this.app.vault.trash(file, true);
      } else {
        if (typeof input.content !== 'string' || !input.content.trim()) throw new Error('Новый текст заметки пуст');
        // Atomic validation + replacement: a failed extraction/write never deletes the old note.
        await this.app.vault.process(file, current => { validate(current); return input.content; });
      }
      // A successful write must not be reported as a failure just because rebuilding the index failed.
      let warning;
      try { await this.refresh(); } catch { warning = 'Заметка изменена, но индекс пока не обновлён.'; }
      return { success: true, warning };
    } finally { this.busy.delete(path); }
  }
}

function integer(value, min, max, label) {
  const text = String(value).trim();
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label}: целое число от ${min} до ${max}`);
  }
  return number;
}

function validateSettings(settings) {
  return {
    port: integer(settings.port, 1, 65535, 'Порт'),
    scanSeconds: integer(settings.scanSeconds, 1, 86400, 'Период сканирования')
  };
}

// Mandatory preflight before EVERY server start. listen() also handles a bind race.
async function checkPort(port) {
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => probe.close(resolve));
  });
}

function createServer(index, { timeoutMs = 4000, actions } = {}) {
  const token = randomBytes(32).toString('hex');
  const server = http.createServer(async (req, res) => {
    const noteRoute = ['/obsidian/notes', '/obsidian/open', '/obsidian/delete', '/obsidian/replace'].includes(req.url);
    if (req.method !== 'POST' || (req.url !== '/obsidian' && !noteRoute)) {
      res.writeHead(404).end('Use POST /obsidian');
      return;
    }
    const origin = req.headers.origin;
    if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
      res.writeHead(403).end('Origin not allowed');
      return;
    }
    if (noteRoute && !req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      res.writeHead(415).end('Expected application/json'); return;
    }
    if (noteRoute && req.url !== '/obsidian/notes' && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end('Invalid action token'); return;
    }
    let timer;
    try {
      const body = await new Promise((resolve, reject) => {
        let text = '';
        req.setEncoding('utf8');
        const bodyTimer = setTimeout(() => { reject(new Error('Request timeout')); req.destroy(); }, timeoutMs);
        const clear = () => clearTimeout(bodyTimer);
        req.once('error', error => { clear(); reject(error); });
        req.once('aborted', () => { clear(); reject(new Error('Request aborted')); });
        req.on('data', chunk => {
          text += chunk;
          if (Buffer.byteLength(text) > (req.url === '/obsidian/replace' ? 4 * 1024 * 1024 : 65536)) { clear(); reject(new Error('Request too large')); req.destroy(); }
        });
        req.once('end', () => { clear(); resolve(text); });
      });
      const input = JSON.parse(body);
      const { url } = input;
      normalizeUrl(url);
      if (noteRoute) {
        if (!actions) { res.writeHead(501).end('Note actions unavailable'); return; }
        const result = req.url === '/obsidian/notes'
          ? { ...await actions.lookup(url), token }
          : await actions.run(req.url.slice('/obsidian/'.length), input);
        if (!res.destroyed) res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(result));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no'
      });
      res.write(': checking\n\n');
      await new Promise(resolve => {
        let finished = false;
        const finish = payload => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (!res.destroyed) res.end(`data: ${JSON.stringify(payload)}\n\n`);
          resolve();
        };
        res.once('close', () => { finished = true; clearTimeout(timer); resolve(); });
        timer = setTimeout(() => finish({ error: 'Индекс ещё не готов. Повторите проверку.' }), timeoutMs);
        index.has(url).then(existed => finish({ existed }), () => finish({ error: 'Не удалось прочитать индекс' }));
      });
    } catch (error) {
      if (noteRoute && !res.headersSent && !res.destroyed) {
        res.writeHead(error.status || 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ error: error.message }));
      } else if (!res.headersSent && !res.destroyed) res.writeHead(400).end('Expected JSON with an HTTP/HTTPS url');
      else if (!res.destroyed) res.end();
    } finally { clearTimeout(timer); }
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.stop = () => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  };
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  return server;
}

async function startServer(index, port, options = {}) {
  try { await checkPort(port); }
  catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error(`Порт ${port} занят. Сервер не запущен.`);
    throw error;
  }
  const server = createServer(index, options);
  await new Promise((resolve, reject) => {
    const failed = error => { server.close(); reject(error); };
    server.once('error', failed);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', failed); resolve(); });
  });
  return server;
}

module.exports = { NoteActions, revision, normalizeUrl, extractUrls, UrlIndex, validateSettings, checkPort, createServer, startServer };

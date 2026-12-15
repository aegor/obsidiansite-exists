const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');
const { UrlIndex, NoteActions, validateSettings, startServer } = require('./core.cjs');
const DEFAULTS = { port: 18074, scanSeconds: 60 };

class LocalUrlIndex extends Plugin {
  async onload() {
    this.stopped = false;
    this.applying = false;
    this.server = null;
    this.timer = null;
    this.scanTask = null;
    this.problem = '';
    try { this.settings = validateSettings({ ...DEFAULTS, ...await this.loadData() }); }
    catch { this.settings = { ...DEFAULTS }; new Notice('Local URL Index: неверные настройки, использованы начальные значения.'); }
    this.index = new UrlIndex(this.app.vault);
    this.noteActions = new NoteActions(this.app, this.index);
    this.addSettingTab(new IndexSettings(this.app, this));
    this.addCommand({ id: 'scan-now', name: 'Сканировать заметки сейчас', callback: () => {
      void this.scan().then(() => new Notice(this.describe())).catch(() => {});
    } });
    this.app.workspace.onLayoutReady(() => {
      if (this.stopped) return;
      void this.scan().catch(() => {});
      void this.apply(this.settings, false).catch(error => this.report(error));
    });
  }
  report(error) {
    this.problem = error.message;
    new Notice(`Local URL Index: ${error.message}`);
    console.error('Local URL Index:', error);
  }
  describe() {
    return `Заметок: ${this.index.noteCount}; URL: ${this.index.urls.size}. ` +
      (this.index.lastScan ? `Сканирование: ${this.index.lastScan.toLocaleString()}. ` : 'Индекс ещё не готов. ') +
      (this.server ? `Сервер: 127.0.0.1:${this.settings.port}.` : 'Сервер не запущен.') +
      (this.problem ? ` Ошибка: ${this.problem}` : '');
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || this.scanTask) return;
    this.timer = setTimeout(() => { void this.scan().catch(() => {}); }, this.settings.scanSeconds * 1000);
  }
  scan() {
    if (this.stopped) return Promise.resolve();
    // Timer, manual commands and settings changes share the current scan.
    if (this.scanTask) return this.scanTask;
    clearTimeout(this.timer);
    this.timer = null;
    this.scanTask = Promise.resolve().then(() => this.index.scan()).catch(error => {
      if (!this.stopped) this.report(error);
      throw error;
    }).finally(() => {
      this.scanTask = null;
      // The full configured delay starts only AFTER completion (or failure).
      this.schedule();
    });
    return this.scanTask;
  }
  async apply(values, persist = true) {
    if (this.applying) throw new Error('Дождитесь завершения сохранения настроек.');
    if (this.stopped) return;
    const next = validateSettings(values);
    this.applying = true;
    let replacement = null;
    try {
      if (!this.server || next.port !== this.settings.port) replacement = await startServer(this.index, next.port, { actions: this.noteActions });
      if (this.stopped) { if (replacement) await replacement.stop(); return; }
      if (persist) await this.saveData(next);
      if (this.stopped) { if (replacement) await replacement.stop(); return; }
      if (replacement) {
        const previous = this.server;
        this.server = replacement;
        this.server.on('error', error => this.report(error));
        if (previous) await previous.stop();
      }
      this.settings = next;
      this.problem = '';
      this.schedule();
    } catch (error) {
      if (replacement && replacement !== this.server) await replacement.stop();
      throw error;
    } finally { this.applying = false; }
  }
  onunload() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.index.stopped = true;
    if (this.server) void this.server.stop();
    this.server = null;
  }
}

class IndexSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Local URL Index' });
    let period = String(this.plugin.settings.scanSeconds);
    let port = String(this.plugin.settings.port);
    new Setting(containerEl).setName('Период сканирования').setDesc('Пауза после завершения предыдущего сканирования, в секундах (1–86400). По умолчанию — 60.')
      .addText(text => text.setValue(period).onChange(value => { period = value; }));
    new Setting(containerEl).setName('Порт').setDesc('От 1 до 65535. Укажите тот же порт в расширении Chrome.')
      .addText(text => text.setValue(port).onChange(value => { port = value; }));
    const status = containerEl.createEl('p', { text: this.plugin.describe() });
    new Setting(containerEl).addButton(button => button.setButtonText('Сохранить').setCta().onClick(async () => {
      button.setDisabled(true);
      try {
        await this.plugin.apply({ port, scanSeconds: period });
        new Notice('Настройки сохранены');
      } catch (error) { this.plugin.report(error); }
      finally { status.setText(this.plugin.describe()); button.setDisabled(false); }
    }));
    new Setting(containerEl).addButton(button => button.setButtonText('Сканировать сейчас').onClick(async () => {
      button.setDisabled(true);
      try { await this.plugin.scan(); } catch { /* Already reported. */ }
      finally { status.setText(this.plugin.describe()); button.setDisabled(false); }
    }));
  }
}
module.exports = LocalUrlIndex;

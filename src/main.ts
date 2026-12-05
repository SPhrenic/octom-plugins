// Octom Plugins loader (DESIGN.md §5.5): installed once per device, then installs and
// updates the user's private plugins from the hub on sync.octom.nl. Mobile-safe: only the
// Obsidian API and web APIs.
import { App, Notice, Platform, Plugin, PluginSettingTab, Setting, requestUrl } from 'obsidian';

interface LoaderData {
  hubUrl: string;
  token: string;
  deviceName: string;
  account: { email: string; name: string; spaces: string[] } | null;
  syncUrl: string;
  /** One-time code baked into a download by the website: connects without typing. */
  connectCode?: string;
  connectCodeExpires?: number;
}

interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  files: Record<string, string>; // file -> sha256
  autoInstall?: boolean;
}

/** Obsidian's internal plugin manager (not in the public typings; BRAT uses the same calls). */
interface PluginManager {
  manifests: Record<string, { version: string } | undefined>;
  enabledPlugins: Set<string>;
  loadManifests(): Promise<void>;
  enablePluginAndSave(id: string): Promise<boolean>;
  enablePlugin(id: string): Promise<boolean>;
  disablePlugin(id: string): Promise<void>;
}

const DEFAULTS: LoaderData = { hubUrl: 'https://sync.octom.nl', token: '', deviceName: '', account: null, syncUrl: '' };
const SELF = 'octom-plugins';

export default class OctomPlugins extends Plugin {
  data!: LoaderData;
  available: PluginInfo[] = [];
  lastError = '';

  async onload() {
    this.data = Object.assign({}, DEFAULTS, await this.loadData());
    if (!this.data.deviceName) this.data.deviceName = defaultDeviceName();
    this.addSettingTab(new LoaderSettingTab(this.app, this));
    this.addCommand({ id: 'check-updates', name: 'Check for plugin updates', callback: () => void this.refresh(true) });
    // "Open in Obsidian and connect" on the website: obsidian://octom-plugins?code=XXXXXXXX
    this.registerObsidianProtocolHandler(SELF, (params) => {
      if (params.code) void this.pairWithNotice(params.code);
    });
    this.app.workspace.onLayoutReady(() => void this.startup());
  }

  private async startup(): Promise<void> {
    if (this.data.token) {
      await this.refresh(false, true);
      return;
    }
    const { connectCode, connectCodeExpires } = this.data;
    if (!connectCode) return;
    delete this.data.connectCode; // one try only: the code is single-use anyway
    delete this.data.connectCodeExpires;
    await this.save();
    if (connectCodeExpires && Date.now() > connectCodeExpires) {
      new Notice('Octom Plugins: this download has expired. Open Settings → Octom Plugins to connect with a code.', 12_000);
      return;
    }
    await this.pairWithNotice(connectCode);
  }

  private async pairWithNotice(code: string): Promise<void> {
    try {
      await this.pair(code);
    } catch (err) {
      new Notice(`Octom Plugins: could not connect (${err instanceof Error ? err.message : String(err)}). Open Settings → Octom Plugins to connect with a code.`, 12_000);
    }
  }

  get manager(): PluginManager {
    return (this.app as unknown as { plugins: PluginManager }).plugins;
  }

  async save() {
    await this.saveData(this.data);
  }

  // ------------------------------------------------------------------ hub calls

  private async api<T>(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
    const res = await requestUrl({
      url: this.data.hubUrl.replace(/\/$/, '') + path,
      method: init.method ?? 'GET',
      contentType: init.body ? 'application/json' : undefined,
      body: init.body ? JSON.stringify(init.body) : undefined,
      headers: init.auth === false ? {} : { Authorization: `Bearer ${this.data.token}` },
      throw: false,
    });
    if (res.status === 401) throw new Error('This device is no longer connected. Connect it again with a new code.');
    if (res.status >= 400) throw new Error((res.json as { error?: string } | undefined)?.error ?? `Server answered ${res.status}`);
    return res.json as T;
  }

  async pair(code: string): Promise<void> {
    const r = await this.api<{ token: string; user: LoaderData['account']; syncUrl: string }>('/api/pair', {
      method: 'POST',
      body: { code, deviceName: this.data.deviceName },
      auth: false,
    });
    this.data.token = r.token;
    this.data.account = r.user;
    this.data.syncUrl = r.syncUrl;
    await this.save();
    new Notice(`Octom Plugins: connected as ${r.user?.name || r.user?.email}.`);
    await this.refresh(false);
    // Install what every device needs (ObSync) right away.
    for (const p of this.available) {
      if (p.autoInstall && !this.isInstalled(p.id)) await this.install(p);
    }
  }

  async disconnect(): Promise<void> {
    this.data.token = '';
    this.data.account = null;
    this.available = [];
    await this.save();
  }

  /** Fetch the catalog; optionally auto-update plugins that are already installed. */
  async refresh(verbose: boolean, autoUpdate = false): Promise<void> {
    try {
      const me = await this.api<{ user: LoaderData['account']; syncUrl: string }>('/api/me');
      this.data.account = me.user;
      this.data.syncUrl = me.syncUrl;
      this.available = (await this.api<{ plugins: PluginInfo[] }>('/api/plugins')).plugins;
      this.lastError = '';
      await this.save();
      if (autoUpdate) {
        const updated: string[] = [];
        for (const p of this.available) {
          if (this.isInstalled(p.id) && (await this.needsUpdate(p))) {
            await this.install(p, true);
            updated.push(p.name);
          }
        }
        if (updated.length) new Notice(`Octom Plugins: updated ${updated.join(', ')}.`);
      }
      if (verbose) new Notice('Octom Plugins: list refreshed.');
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      if (verbose || autoUpdate) new Notice(`Octom Plugins: ${this.lastError}`, 8000);
    }
  }

  // ------------------------------------------------------------------ install / update

  dir(id: string): string {
    return `${this.app.vault.configDir}/plugins/${id}`;
  }

  isInstalled(id: string): boolean {
    return !!this.manager.manifests[id];
  }

  async needsUpdate(p: PluginInfo): Promise<boolean> {
    const adapter = this.app.vault.adapter;
    for (const [file, hash] of Object.entries(p.files)) {
      const path = `${this.dir(p.id)}/${file}`;
      if (!(await adapter.exists(path))) return true;
      if ((await sha256(await adapter.readBinary(path))) !== hash) return true;
    }
    return false;
  }

  async install(p: PluginInfo, quiet = false): Promise<void> {
    const adapter = this.app.vault.adapter;
    const dir = this.dir(p.id);
    const wasInstalled = this.isInstalled(p.id);
    const wasEnabled = this.manager.enabledPlugins.has(p.id);

    // Download everything first, so a failed download never leaves a half-updated plugin.
    const files: [string, ArrayBuffer][] = [];
    for (const [file, hash] of Object.entries(p.files)) {
      const res = await requestUrl({
        url: `${this.data.hubUrl.replace(/\/$/, '')}/api/plugins/${p.id}/${file}`,
        headers: { Authorization: `Bearer ${this.data.token}` },
      });
      if ((await sha256(res.arrayBuffer)) !== hash) throw new Error(`${p.name}: ${file} arrived damaged, try again.`);
      files.push([file, res.arrayBuffer]);
    }
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
    for (const [file, data] of files) await adapter.writeBinary(`${dir}/${file}`, data);

    if (p.id === 'obsync') await this.configureObSync(dir);

    if (p.id === SELF) {
      // Reload ourselves after this call returns.
      window.setTimeout(() => void this.manager.disablePlugin(SELF).then(() => this.manager.enablePlugin(SELF)), 100);
    } else {
      await this.manager.loadManifests();
      if (!wasInstalled) await this.manager.enablePluginAndSave(p.id);
      else if (wasEnabled) {
        await this.manager.disablePlugin(p.id);
        await this.manager.enablePlugin(p.id);
      }
    }
    if (!quiet) new Notice(`Octom Plugins: ${p.name} ${p.version} ${wasInstalled ? 'updated' : 'installed'}.`);
  }

  /** Hand ObSync this device's connection, so it needs no setup of its own. */
  private async configureObSync(dir: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const path = `${dir}/data.json`;
    const existing = (await adapter.exists(path)) ? (JSON.parse(await adapter.read(path)) as Record<string, unknown>) : {};
    if (existing.token) return; // already configured; never overwrite
    const spaces = this.data.account?.spaces ?? [];
    // No `folder`: ObSync won't sync anything until the person picks one.
    await adapter.write(
      path,
      JSON.stringify(
        {
          ...existing,
          serverUrl: this.data.syncUrl,
          token: this.data.token,
          spaceId: spaces[0] ?? '',
          displayName: this.data.account?.name || this.data.deviceName,
        },
        null,
        2,
      ),
    );
  }
}

// ---------------------------------------------------------------------- settings UI

class LoaderSettingTab extends PluginSettingTab {
  private code = '';
  private busy = false;

  constructor(
    app: App,
    private readonly plugin: OctomPlugins,
  ) {
    super(app, plugin);
  }

  display(): void {
    const el = this.containerEl;
    el.empty();
    const d = this.plugin.data;

    if (!d.token) {
      el.createEl('p', { text: `Connect this device to ${d.hubUrl.replace(/^https?:\/\//, '')}: sign in there, tap "Get a connection code" and enter it below.` });
      new Setting(el).setName('Open the website').addButton((b) => b.setButtonText('Open').onClick(() => window.open(d.hubUrl)));
      new Setting(el).setName('Device name').setDesc('How this device appears on the website.').addText((t) =>
        t.setValue(d.deviceName).onChange(async (v) => {
          d.deviceName = v.trim() || defaultDeviceName();
          await this.plugin.save();
        }),
      );
      new Setting(el)
        .setName('Connection code')
        .addText((t) => {
          t.setPlaceholder('ABCD-EFGH').onChange((v) => (this.code = v));
          t.inputEl.style.textTransform = 'uppercase';
          t.inputEl.autocapitalize = 'characters';
        })
        .addButton((b) =>
          b
            .setButtonText('Connect')
            .setCta()
            .onClick(() => this.run(() => this.plugin.pair(this.code))),
        );
      return;
    }

    const who = d.account?.name || d.account?.email || 'unknown';
    new Setting(el)
      .setName(`Connected as ${who}`)
      .setDesc(`This device: ${d.deviceName}`)
      .addButton((b) => b.setButtonText('Check for updates').onClick(() => this.run(() => this.plugin.refresh(true))))
      .addButton((b) =>
        b
          .setButtonText('Disconnect')
          .setWarning()
          .onClick(() => this.run(() => this.plugin.disconnect())),
      );
    if (this.plugin.lastError) el.createEl('p', { text: this.plugin.lastError, cls: 'mod-warning' });

    el.createEl('h3', { text: 'Your plugins' });
    if (!this.plugin.available.length) {
      el.createEl('p', { text: 'Loading… (or no plugins available for your account)' });
      if (!this.busy) void this.run(() => this.plugin.refresh(false));
      return;
    }
    for (const p of this.plugin.available) {
      const installed = this.plugin.manager.manifests[p.id]?.version;
      const s = new Setting(el)
        .setName(`${p.name}`)
        .setDesc(`${p.description}${installed ? ` (installed: ${installed}, available: ${p.version})` : ` (version ${p.version})`}`);
      if (!installed) {
        s.addButton((b) => b.setButtonText('Install').setCta().onClick(() => this.run(() => this.plugin.install(p))));
      } else {
        s.addButton((b) => {
          b.setButtonText('Checking…').setDisabled(true);
          void this.plugin.needsUpdate(p).then((needed) => {
            if (needed) b.setButtonText('Update').setDisabled(false).setCta().onClick(() => this.run(() => this.plugin.install(p)));
            else b.setButtonText('Up to date');
          });
        });
      }
    }
  }

  private async run(fn: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    try {
      await fn();
    } catch (err) {
      new Notice(`Octom Plugins: ${err instanceof Error ? err.message : String(err)}`, 8000);
    } finally {
      this.busy = false;
      this.display();
    }
  }
}

// ---------------------------------------------------------------------- helpers

function defaultDeviceName(): string {
  if (Platform.isAndroidApp) return 'Android phone';
  if (Platform.isIosApp) return Platform.isTablet ? 'iPad' : 'iPhone';
  if (Platform.isMacOS) return 'Mac';
  if (Platform.isWin) return 'Windows PC';
  return 'Computer';
}

async function sha256(data: ArrayBuffer): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

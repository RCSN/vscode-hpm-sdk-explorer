'use strict';

const STORAGE_KEY = 'displayLanguagePreference';
const VALUES = ['auto', 'en', 'zh-cn'];
const valid = value => VALUES.includes(value);

// UI preferences must work before newly installed configuration contributions
// have been registered by the current VS Code window.
class LanguagePreference {
  constructor(context, vscode) { this.context = context; this.vscode = vscode; }

  configuration() {
    const settings = this.vscode.workspace.getConfiguration('hpmExplorer');
    const info = settings.inspect('language');
    return { settings, registered: info?.defaultValue !== undefined, explicit: info?.globalValue ?? null };
  }

  read() {
    const { explicit } = this.configuration();
    const saved = this.context.globalState.get(STORAGE_KEY);
    if (saved && valid(saved.value)) {
      // Respect settings edited externally, including resetting to the default.
      if (explicit !== (saved.seenConfiguration ?? null)) return valid(explicit) ? explicit : 'auto';
      return saved.value;
    }
    return valid(explicit) ? explicit : 'auto';
  }

  async set(value, onSaved = () => {}) {
    if (!valid(value)) throw new TypeError('Invalid display language');
    const before = this.configuration();
    await this.context.globalState.update(STORAGE_KEY, { value, seenConfiguration: before.explicit });
    onSaved();
    if (!before.registered) return { value, mirrored: false };
    try {
      await before.settings.update('language', value, this.vscode.ConfigurationTarget.Global);
      const after = this.configuration();
      await this.context.globalState.update(STORAGE_KEY, { value, seenConfiguration: after.explicit });
      return { value, mirrored: true };
    } catch (error) {
      // The preference is already saved. A settings-file or registration issue
      // must not turn a successful language change into an error notification.
      return { value, mirrored: false, error: error.message || String(error) };
    }
  }
}

module.exports = { LanguagePreference, STORAGE_KEY };

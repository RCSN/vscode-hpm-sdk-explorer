'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { version } = require('../package.json');
const { localizeHtml, getLanguage } = require('./i18n');

function escapeAttribute(value) {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function renderHtml({ cssUri, scriptUri, cspSource, nonce = crypto.randomBytes(24).toString('hex'), template = 'index.html', language = getLanguage(), showLanguage = true }) {
  let html = localizeHtml(fs.readFileSync(path.join(__dirname, '..', 'media', template), 'utf8'), language);
  if (!showLanguage) html = html.replace(/<button\b[^>]*\bdata-command="selectLanguage"[^>]*>[\s\S]*?<\/button>/g, '');
  const baseUri = scriptUri.slice(0, scriptUri.lastIndexOf('/') + 1);
  const scripts = ['messages.js', 'i18n.js'].map(name => `<script nonce="{{NONCE}}" src="${escapeAttribute(baseUri + name)}"></script>`).join('');
  html = html.replace('<script nonce="{{NONCE}}" src="{{SCRIPT_URI}}">', scripts + '<script nonce="{{NONCE}}" src="{{SCRIPT_URI}}">');
  const values = { CSS_URI: cssUri, SCRIPT_URI: scriptUri, CSP_SOURCE: cspSource, NONCE: nonce, VERSION: version };
  return html.replace(/\{\{(CSS_URI|SCRIPT_URI|CSP_SOURCE|NONCE|VERSION)\}\}/g, (_match, name) => escapeAttribute(values[name]));
}

module.exports = { renderHtml };

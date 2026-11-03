'use strict';
const { translate, resolveLanguage, messages } = require('../media/i18n');
let language = 'zh-cn';
const rendered = new Map();
function configureLanguage(preference = 'auto', systemLanguage = 'en') { language = resolveLanguage(preference, systemLanguage); return language; }
function getLanguage() { return language; }
function t(source, ...values) {
  // Cached notices may have been produced before the user switched languages.
  const previous = values.length ? null : rendered.get(source);
  if (previous) { source = previous.source; values = previous.values; }
  const result = translate(source, language, ...values);
  if (Object.hasOwn(messages, source)) rendered.set(result, { source, values });
  return result;
}
function localizeResult(result) {
  if (!result) return result;
  return { ...result, message: result.message ? t(result.message) : result.message,
    errors: result.errors ? Object.fromEntries(Object.entries(result.errors).map(([key, value]) => [key, t(value)])) : result.errors };
}
// Translate only HTML text nodes and UI attributes, never scripts or values.
function localizeHtml(html, locale = language) {
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  return html.replace(/(<[^>]+>)|([^<]+)/g, (token, tag) => {
    if (tag) return tag.replace(/\b(title|placeholder|aria-label)="([^"]*)"/g, (_all, name, value) => `${name}="${escape(translate(value, locale))}"`);
    const value = token.trim();
    return value && messages[value] ? token.replace(value, escape(translate(value, locale))) : token;
  }).replace(/<html lang="[^"]*">/, `<html lang="${locale === 'en' ? 'en' : 'zh-CN'}">`);
}
module.exports = { t, configureLanguage, getLanguage, localizeHtml, localizeResult, resolveLanguage };

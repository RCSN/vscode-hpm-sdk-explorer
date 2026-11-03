'use strict';
(function (root) {
  const messages = typeof module === 'object' && module.exports ? require('./messages') : root.HpmMessages;
  function resolveLanguage(preference = 'auto', systemLanguage = 'en') {
    const value = preference === 'auto' ? systemLanguage : preference;
    return /^zh(?:-|$)/i.test(value || '') ? 'zh-cn' : 'en';
  }
  function translate(source, language, ...values) {
    const text = resolveLanguage(language) === 'en' ? messages[source] ?? source : source;
    return String(text).replace(/\{(\d+)\}/g, (match, index) => Number(index) < values.length ? String(values[index]) : match);
  }
  const api = { messages, resolveLanguage, translate };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    api.t = (source, ...values) => translate(source, document.documentElement.lang, ...values);
    root.HpmI18n = api;
  }
})(globalThis);

'use strict';

// Compute against the complete catalog, before board/search filtering.
const ALIASES = {
  i2c: 'I2C', spi: 'SPI', uart: 'UART', i2s: 'I2S', usb: 'USB', can: 'CAN',
  canopen: 'CANopen', dma: 'DMA', interrupt: 'IRQ'
};

function pathParts(sample) {
  return (sample.relativePath || sample.name).replace(/\\/g, '/').split('/').filter(Boolean);
}

function contextualName(sample, preserveGroups = false) {
  const parts = pathParts(sample);
  if (parts[0] === 'samples') parts.shift();
  if (!preserveGroups && parts[0] === 'drivers') parts.shift();
  return parts.map((part, index) => {
    // Keep the actual example name, including case, as the final segment.
    if (index === parts.length - 1) return part;
    if (part.endsWith('_components')) {
      const base = part.slice(0, -11);
      return (ALIASES[base] || base) + (preserveGroups ? '_components' : '');
    }
    return ALIASES[part] || part;
  }).join('/');
}

// Approximate rendered width: CJK characters use two Latin character cells.
function width(text) {
  return [...text].reduce((total, char) => total + (char.codePointAt(0) > 255 ? 2 : 1), 0);
}

function take(text, budget, fromEnd = false) {
  const chars = [...text];
  if (fromEnd) chars.reverse();
  const result = [];
  let used = 0;
  for (const char of chars) {
    const size = width(char);
    if (used + size > budget) break;
    used += size;
    result.push(char);
  }
  if (fromEnd) result.reverse();
  return result.join('');
}

function shorten(text, budget = 30) {
  if (width(text) <= budget) return text;
  const tail = text.slice(text.lastIndexOf('/') + 1);
  const gap = width('…');
  const tailBudget = Math.min(width(tail), Math.floor((budget - gap) / 2));
  return take(text, budget - tailBudget - gap) + '…' + take(text, tailBudget, true);
}

function groups(items, key) {
  const result = new Map();
  for (const item of items) {
    const value = key(item);
    if (!result.has(value)) result.set(value, []);
    result.get(value).push(item);
  }
  return [...result.values()];
}

function withSampleLabels(samples) {
  const result = samples.map(sample => ({ ...sample, displayName: sample.name }));
  for (const group of groups(result, item => item.name)) {
    if (group.length > 1) for (const sample of group) sample.displayName = contextualName(sample);
  }
  // Restore structural distinctions only where abbreviation loses information.
  for (const group of groups(result, item => item.displayName)) {
    if (group.length > 1) for (const sample of group) sample.displayName = contextualName(sample, true);
  }
  for (const group of groups(result, item => item.displayName)) {
    if (group.length > 1) for (const sample of group) sample.displayName = pathParts(sample).join('/');
  }
  for (const sample of result) sample.statusLabel = shorten(sample.displayName);
  const statusGroups = groups(result, item => item.statusLabel);
  const used = new Set(statusGroups.filter(group => group.length === 1).map(group => group[0].statusLabel));
  const collisions = statusGroups.filter(group => group.length > 1).flat();
  collisions.sort((a, b) => (a.relativePath || a.id).localeCompare(b.relativePath || b.id, 'en'));
  let counter = 0;
  for (const sample of collisions) {
    // Number across all collision groups: adding the suffix itself reduces
    // available width and can otherwise make two separate groups collide.
    let label;
    do {
      const suffix = ` [${++counter}]`;
      label = shorten(sample.displayName, 30 - width(suffix)) + suffix;
    } while (used.has(label));
    sample.statusLabel = label;
    used.add(label);
  }
  return result;
}

module.exports = { withSampleLabels, width };

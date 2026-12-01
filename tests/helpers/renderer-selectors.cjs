'use strict';

function matches(element, selector) {
  const match = /^(?:([a-z]+))?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(selector);
  if (!match || !selector) throw new Error(`Unsupported fixture selector: ${selector}`);
  const [, tag, className, attribute, expected] = match;
  if (tag && element.tagName.toLowerCase() !== tag) return false;
  if (className && !element.classList.contains(className)) return false;
  if (!attribute) return true;
  const value = attribute.startsWith('data-')
    ? element.dataset[attribute.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())]
    : element.attributes[attribute];
  return expected === undefined ? value !== undefined : value === expected;
}

function query(element, selector) {
  if (selector.startsWith(':scope > ')) return element.children.filter(child => matches(child, selector.slice(9)));
  const selectors = selector.split(',').map(value => value.trim());
  const walk = node => node.children.flatMap(child => [child, ...walk(child)]);
  return walk(element).filter(child => selectors.some(value => matches(child, value)));
}

function closest(element, selector) {
  const selectors = selector.split(',').map(value => value.trim());
  for (let node = element; node; node = node.parentElement) {
    if (selectors.some(value => matches(node, value))) return node;
  }
  return null;
}

module.exports = {closest, query};

#!/usr/bin/env node
// Usage from web: node scripts/pen-blueprint.mjs GtBsN [depth]
import { readFileSync } from 'node:fs';

const [, , id, depth = '2'] = process.argv;
if (!id || !/^\d+$/.test(depth)) {
  console.error('Usage: node scripts/pen-blueprint.mjs NODE_ID [depth]');
  process.exit(2);
}

const design = JSON.parse(readFileSync(new URL('../../Pen Design/RAFIQ.pen', import.meta.url), 'utf8'));

function findNode(nodes) {
  for (const node of nodes ?? []) {
    if (node.id === id) return node;
    const match = findNode(node.children);
    if (match) return match;
  }
}

function blueprint({ children, ...properties }, remaining) {
  if (remaining && children) {
    properties.children = children.map(child => blueprint(child, remaining - 1));
  }
  return properties;
}

const node = findNode(design.children) ?? findNode(design.pages);
if (!node) {
  console.error('Unknown Pen node: ' + id);
  process.exit(1);
}

console.log(JSON.stringify(blueprint(node, Number(depth)), (_, value) => {
  if (typeof value !== 'string' || !value.startsWith('$')) return value;
  return design.variables?.[value.slice(1)]?.value ?? value;
}, 2));

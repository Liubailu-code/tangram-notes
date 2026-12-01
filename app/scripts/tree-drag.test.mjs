import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dragSource = readFileSync(resolve(root, 'src/drag.ts'), 'utf8');
assert.ok(dragSource.includes('isNodeDragActive'), 'drag.ts exports active node drag guard');
assert.ok(dragSource.includes('snapshotDragTarget'), 'drag.ts exports drag target snapshot helper');
console.log(JSON.stringify({ suite: 'tree-drag.test.mjs', passed: 2 }));

import assert from 'node:assert/strict';
import { formatSearchSnippet } from '../server/search.mjs';

const highlighted = formatSearchSnippet('  SQLite   <em>事务</em>  与 <script> 边界  ');
assert.equal(highlighted, 'SQLite <em>事务</em> 与 &lt;script&gt; 边界');

const fallback = formatSearchSnippet(null, '这是一段仅通过向量通道召回的长笔记正文内容，用于验证回退摘要截取。', 18);
assert.equal(fallback, '这是一段仅通过向量通道召回的长笔记正文…');

assert.equal(formatSearchSnippet('', '   '), null);
console.log(JSON.stringify({ suite: 'search-highlight.test.mjs', passed: 3 }));

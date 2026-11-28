// 确保所有 .ps1 都带 UTF-8 BOM —— PS 5.1 读无 BOM 的 UTF-8 会按 ANSI 解码，
// 中文注释会吞掉后续字符，导致 "The Try statement is missing its Catch or Finally block"。
// 这个脚本在构建/启动前跑一次，避免再次踩坑。
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

import { fileURLToPath } from "node:url";

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith(".ps1")) out.push(p);
  }
  return out;
}

const root = process.argv[2] || resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let fixed = 0;
for (const f of walk(root)) {
  const buf = readFileSync(f);
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) continue;
  writeFileSync(f, Buffer.concat([BOM, buf]));
  console.log("+ BOM:", f);
  fixed++;
}
console.log(`检查完成：${fixed} 个文件补了 BOM`);

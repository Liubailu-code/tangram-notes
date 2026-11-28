// 导出写盘（infra 层）：FilePlan -> 磁盘。唯一接触文件系统的地方。
// 导出的东西必须能被 Obsidian / Typora 直接打开，图用相对路径。

import { mkdirSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { slug } from "./export-plan.mjs";

export function writeExport(plan, { outDir, assetStore, copyAssets = true }) {
  const stamp = new Date().toISOString().slice(0, 10);
  const folder = `${stamp}-${slug(plan.root.title) || "export"}`;
  const dir = join(outDir, folder);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });

  const written = [];
  for (const f of plan.files) {
    const p = join(dir, f.name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.content, "utf8");
    written.push({ name: f.name, bytes: Buffer.byteLength(f.content) });
  }

  let copied = 0;
  const missing = [];
  if (copyAssets && assetStore) {
    for (const a of plan.assets) {
      const hash = a.assetId.replace(/^sha256:/, "");
      const ext = assetStore.findExt(hash) || ".bin";
      const src = assetStore.resolve(hash, ext);
      if (existsSync(src)) {
        copyFileSync(src, join(dir, a.name));
        copied++;
      } else {
        missing.push(a.name);
      }
    }
  }

  return {
    dir,
    files: written,
    assetsCopied: copied,
    assetsMissing: missing,
    bytes: written.reduce((s, f) => s + f.bytes, 0),
  };
}

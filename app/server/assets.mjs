// AssetStore：内容寻址的二进制资产仓库（ADR-0002 / ADR-0006）
//
// 数据库里只存 hash，路径由 resolve() 现算 —— 路径绝不入库。
// 目录结构 assets/<h[0..2]>/<h[2..4]>/<hash><ext>，换 S3/R2 时 key 完全不变。

import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync, statSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { contentHash, ulid } from "./lib/ids.mjs";

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
};

export class AssetStore {
  constructor(rootDir) {
    this.root = rootDir;
    mkdirSync(join(rootDir, "assets"), { recursive: true });
    mkdirSync(join(rootDir, "tmp"), { recursive: true });
  }

  /** 内容寻址：同一份字节永远落到同一路径，天然去重 */
  resolve(hash, ext = "") {
    return join(this.root, "assets", hash.slice(0, 2), hash.slice(2, 4), hash + ext);
  }

  /**
   * 存一份字节。返回 {id, hash, mime, bytes, width, height, path, deduped}
   * id 是同 hash 的稳定 id（可理解为"资产身份"），重复导入不会产生第二份文件。
   */
  put(buffer, { mime, ext, width, height } = {}) {
    const hash = contentHash(buffer);
    const e = ext || extFromMime(mime) || ".bin";
    const path = this.resolve(hash, e);
    const deduped = existsSync(path);
    if (!deduped) {
      mkdirSync(dirname(path), { recursive: true });
      const temp = path + "." + ulid() + ".tmp";
      try {
        writeFileSync(temp, buffer, { flush: true });
        renameSync(temp, path);
      } catch (e) {
        try { unlinkSync(temp); } catch {}
        throw e;
      }
    }
    return {
      id: "sha256:" + hash,
      hash,
      mime: mime || MIME_BY_EXT[e] || "application/octet-stream",
      bytes: buffer.length,
      width: width ?? null,
      height: height ?? null,
      path,
      deduped,
    };
  }

  read(hash, ext = "") {
    const p = this.resolve(hash, ext);
    if (!existsSync(p)) return null;
    return readFileSync(p);
  }

  exists(hash, ext = "") {
    return existsSync(this.resolve(hash, ext));
  }

  /** 找一个已存在的扩展名（同一 hash 只可能有一种扩展名，扫父目录即可） */
  findExt(hash) {
    const dir = join(this.root, "assets", hash.slice(0, 2), hash.slice(2, 4));
    if (!existsSync(dir)) return "";
    const f = readdirSync(dir).find((x) => x.startsWith(hash));
    return f ? extname(f) : "";
  }

  /** 资产 GC：只删无引用的孤儿。低频任务，v1 手动触发。 */
  gc(referencedHashes) {
    const ref = new Set(referencedHashes);
    const removed = [];
    const base = join(this.root, "assets");
    if (!existsSync(base)) return { removed, freed: 0 };
    let freed = 0;
    for (const a of readdirSync(base)) {
      const d1 = join(base, a);
      if (!statSync(d1).isDirectory()) continue;
      for (const b of readdirSync(d1)) {
        const d2 = join(d1, b);
        if (!statSync(d2).isDirectory()) continue;
        for (const f of readdirSync(d2)) {
          const hash = f.replace(/\.[^.]+$/, "");
          if (!ref.has(hash)) {
            const p = join(d2, f);
            freed += statSync(p).size;
            unlinkSync(p);
            removed.push(hash);
          }
        }
        if (!readdirSync(d2).length) rmdirSync(d2);
      }
      if (!readdirSync(d1).length) rmdirSync(d1);
    }
    return { removed, freed };
  }

  tmpPath(ext = ".bin") {
    return join(this.root, "tmp", ulid() + ext);
  }
}

function extFromMime(mime) {
  if (!mime) return "";
  const hit = Object.entries(MIME_BY_EXT).find(([, v]) => v === mime);
  return hit ? hit[0] : "";
}

/** 从 PNG/JPEG 头部读尺寸，避免引入图像库 */
export function imageSize(buf) {
  try {
    if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* 读不出来就返回 null，不影响主流程 */ }
  return { width: null, height: null };
}

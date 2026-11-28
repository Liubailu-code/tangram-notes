// 构建脚本：直接调 esbuild 二进制（vite 的 JS API 在本机 sandbox 下 spawn EPERM）
// 用法：node scripts/build.mjs
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = dirname(HERE);
const require = createRequire(import.meta.url);
// Resolve the installed platform binary, retaining direct execution for restricted Windows environments.
const ESBUILD = process.platform === "win32"
  ? require.resolve(`@esbuild/win32-${process.arch}/esbuild.exe`)
  : require.resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
const DIST = join(APP, "dist");

if (!existsSync(ESBUILD)) {
  console.error("找不到 esbuild 二进制：", ESBUILD);
  process.exit(1);
}
mkdirSync(DIST, { recursive: true });

const args = [
  join(APP, "src", "main.tsx"),
  "--bundle",
  "--outfile=" + join(DIST, "app.js"),
  "--format=esm",
  "--target=es2022",
  "--jsx=automatic",
  "--loader:.tsx=tsx",
  "--loader:.ts=ts",
  "--loader:.woff2=file",
  "--loader:.png=file",
  "--define:process.env.NODE_ENV=\"production\"",
  "--log-level=info",
  "--minify",
];

console.log("esbuild", args.join(" "));
const r = spawnSync(ESBUILD, args, { stdio: "inherit", cwd: APP });
if (r.status !== 0) process.exit(r.status ?? 1);

// CSS
const r2 = spawnSync(ESBUILD, [join(APP, "src", "theme.css"), "--bundle", "--outfile=" + join(DIST, "app.css"), "--loader:.css=css", "--minify", "--log-level=info"], { stdio: "inherit", cwd: APP });
if (r2.status !== 0) process.exit(r2.status ?? 1);

// index.html
const html = readFileSync(join(APP, "index.html"), "utf8")
  .replace('src="/src/main.tsx"', 'src="/app.js"')
  .replace("</head>", '  <link rel="stylesheet" href="/app.css" />\n  </head>');
writeFileSync(join(DIST, "index.html"), html);
console.log("✓ 构建完成 ->", DIST);

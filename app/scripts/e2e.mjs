// 端到端验证脚本：造手写图 -> /api/capture -> 等 OCR/抽取 -> 检查 Inbox -> 确认 -> 导出
// 用法：node scripts/e2e.mjs
import { writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const BASE = process.env.BASE || "http://127.0.0.1:5177";
const TMP = resolve(process.env.TANGRAM_TEST_ROOT || ".tmp/e2e");
mkdirSync(TMP, { recursive: true });

const PS = "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

// 用 System.Drawing 生成"手写感"的图片（倾斜 + 手写字体），避免依赖外部素材
const NOTES = [
  {
    file: "note1.png",
    lines: ["Agent 设计要点", "工具调用与上下文管理", "上下文窗口不是记忆", "要靠检索和压缩"],
  },
  {
    file: "note2.png",
    lines: ["Prompt 基础", "角色-任务-约束-示例", "少样本比指令更稳", "输出格式要显式约束"],
  },
  {
    file: "note3.png",
    lines: ["RAG 检索增强", "先召回再重排", "chunk 大小决定召回质量", "混合检索优于单路"],
  },
];

function makeImages() {
  // PS 5.1 读无 BOM 的 UTF-8 会按 ANSI 解码，中文全乱 => 数据走独立 JSON 文件，脚本本身只留 ASCII
  const dataPath = join(TMP, "notes.json");
  writeFileSync(dataPath, JSON.stringify(NOTES), "utf8");
  const script = `
param([string]$OutDir, [string]$DataPath)
Add-Type -AssemblyName System.Drawing
$json = [System.IO.File]::ReadAllText($DataPath, [System.Text.Encoding]::UTF8)
$notes = $json | ConvertFrom-Json
$fontName = 'Microsoft YaHei'
try { $test = New-Object System.Drawing.Font($fontName, 12); $test.Dispose() } catch { $fontName = 'Arial' }
$bmpW = 1000; $bmpH = 620
foreach ($n in $notes) {
  $bmp = New-Object System.Drawing.Bitmap($bmpW, $bmpH)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'AntiAliasGridFit'
  $g.Clear([System.Drawing.Color]::FromArgb(252, 250, 244))
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(226, 232, 240), 1)
  for ($y = 90; $y -lt $bmpH; $y += 70) { $g.DrawLine($pen, 40, $y, $bmpW - 40, $y) }
  $g.DrawLine($pen, 90, 20, 90, $bmpH - 20)
  $g.TranslateTransform(70, 30)
  $g.RotateTransform(-0.6)
  $i = 0
  foreach ($line in $n.lines) {
    $size = 34
    if ($i -eq 0) { $size = 46 }
    $y = 10 + $i * 105
    $font = New-Object System.Drawing.Font($fontName, $size, [System.Drawing.FontStyle]::Bold)
    $col = [System.Drawing.Color]::FromArgb(30, 41, 59)
    $br = New-Object System.Drawing.SolidBrush($col)
    $g.DrawString($line, $font, $br, 20, $y)
    $br.Dispose(); $font.Dispose()
    $i++
  }
  $g.Dispose()
  $bmp.Save((Join-Path $OutDir $n.file), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
Write-Output "ok"
`;
  const p = join(TMP, "mk.ps1");
  writeFileSync(p, script, "ascii");
  execFileSync(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", p, "-OutDir", TMP, "-DataPath", dataPath], {
    stdio: "inherit",
  });
}

const j = (r) => r.json();
const require_dir = (d) => readdirSync(d);

function expect(cond, msg) {
  if (!cond) {
    console.error(`✗ ${msg}`);
    process.exitCode = 1;
  } else {
    console.log(`✓ ${msg}`);
  }
}

async function waitJobs(timeoutMs = 90000) {
  const t0 = Date.now();
  for (;;) {
    const r = await fetch(`${BASE}/api/jobs`).then(j);
    const active = (r.counts?.queued || 0) + (r.counts?.running || 0);
    if (active === 0) return r;
    if (Date.now() - t0 > timeoutMs) throw new Error("作业超时：" + JSON.stringify(r.counts));
    await new Promise((s) => setTimeout(s, 700));
  }
}

async function main() {
  console.log("—— 0. 健康检查 ——");
  const h = await fetch(`${BASE}/api/health`).then(j);
  expect(h.ok && h.replay.ok, `replay 一致性 ${JSON.stringify(h.replay)}`);

  console.log("\n—— 1. 生成手写图 ——");
  if (!existsSync(join(TMP, "note1.png"))) makeImages();
  const files = NOTES.map((n) => join(TMP, n.file));
  for (const f of files) console.log("  ", f);

  console.log("\n—— 2. 上传（多图同一节点）——");
  const b64 = (p) => readFileSync(p).toString("base64");
  const first = await fetch(`${BASE}/api/capture`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      items: [{ kind: "image", data: b64(files[0]), ext: ".png", mime: "image/png" }],
    }),
  }).then(j);
  const nodeId = first.results?.[0]?.nodeId;
  expect(!!nodeId, `第一张图 -> 节点 ${nodeId}, deduped=${first.results?.[0]?.deduped}`);
  for (let i = 1; i < files.length; i++) {
    const r = await fetch(`${BASE}/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [{ kind: "image", data: b64(files[i]), ext: ".png", mime: "image/png", nodeId, role: "supporting" }],
      }),
    }).then(j);
    console.log("   追加图", i + 1, "->", JSON.stringify(r.results?.[0]));
  }

  console.log("\n—— 3. 等 OCR + 抽取 ——");
  const jobs = await waitJobs();
  expect(jobs.counts.done >= 4, `作业完成 ${JSON.stringify(jobs.counts)}`);
  const dead = jobs.jobs.filter((x) => x.status === "dead" || x.status === "failed");
  if (dead.length) console.log("   失败作业:", JSON.stringify(dead.map((d) => ({ kind: d.kind, err: (d.last_error || "").slice(0, 160) }))));

  const node = await fetch(`${BASE}/api/nodes/${nodeId}`).then(j);
  console.log("   标题:", node.node.title);
  console.log("   正文前 160:", JSON.stringify((node.node.body_md || "").slice(0, 160)));
  console.log("   资产数:", node.assets.length, node.assets.map((a) => a.role).join(","));
  expect(node.node.title && !node.node.title.includes("待识别"), "标题已被 OCR/抽取更新");
  expect(node.node.body_md.length > 20, "正文非空");
  expect(node.assets.length === 3, "三张图挂在同一节点");
  expect(node.derivations.some((d) => d.kind === "ocr_text"), "OCR 派生记录存在");

  console.log("\n—— 4. 文本节点 + 关系候选 ——");
  const t1 = await fetch(`${BASE}/api/capture`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ kind: "text", text: "Prompt 工程入门：输出格式要显式约束，少样本示例比指令更稳。" }] }),
  }).then(j);
  const t2 = await fetch(`${BASE}/api/capture`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ kind: "text", text: "上下文压缩策略：摘要、检索、分层记忆。前提是先理解 Prompt 基础。" }] }),
  }).then(j);
  console.log("   text nodes:", t1.results?.[0]?.nodeId, t2.results?.[0]?.nodeId);

  console.log("\n—— 5. 待确认（agent 已给出归类建议）——");
  const inbox = await fetch(`${BASE}/api/inbox`).then(j);
  expect(inbox.total >= 3, `待确认有 ${inbox.total} 条`);
  for (const it of inbox.items) {
    const s = it.suggestion;
    console.log(`   - ${it.node.title}`);
    console.log(`     原文 ${(it.node.raw_text || "").length} 字 · 已总结=${it.node.summarized} · 建议放到「${s?.parentTitle ?? "（无）"}」${s?.reason ? " · " + s.reason : ""}`);
  }
  expect(inbox.items.every((i) => typeof i.node.raw_text === "string"), "每条都带原始数据");
  expect(inbox.items.some((i) => i.suggestion), "至少一条给出了归类建议");
  expect(!inbox.items.some((i) => "candidates" in i), "不再把候选边塞给用户看");

  console.log("\n—— 6. 确认入库（挂到建议的树 + 勾选总结）——");
  const target = inbox.items[0];
  const sugParent = target.suggestion?.parentId ?? null;
  await fetch(`${BASE}/api/inbox/${target.node.id}/accept`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: target.node.title, parentId: sugParent, summarize: true }),
  });
  const after = await fetch(`${BASE}/api/bootstrap`).then(j);
  expect(after.stats.inbox === inbox.total - 1, `待确认 ${inbox.total} -> ${after.stats.inbox}`);
  // 等总结落地
  let summed = null;
  for (let i = 0; i < 60; i++) {
    const d = await fetch(`${BASE}/api/nodes/${target.node.id}`).then(j);
    if (d.node.summarized) { summed = d; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  expect(!!summed, "勾选后总结真的生成了");
  if (summed) {
    console.log("   总结前 100:", JSON.stringify(summed.node.body_md.slice(0, 100)));
    expect(summed.node.body_md.trim().length > 20, "总结非空");
    expect(summed.node.raw_text.length > 0, "原文仍在（总结没有把原始数据吃掉）");
    expect(summed.node.body_md !== summed.node.raw_text, "展示的内容和原始数据是两份");
    if (sugParent) {
      const anc = await fetch(`${BASE}/api/nodes/${target.node.id}/ancestors`).then(j);
      expect(anc.ancestors.some((a) => a.id === sugParent), "已挂到建议的位置下面");
    }
  }

  console.log("\n—— 7. 搜索（三路融合）——");
  const totalNodes = (await fetch(`${BASE}/api/bootstrap`).then(j)).stats.nodes;
  for (const q of ["Agent", "上下文", "检索", "Prompt"]) {
    const s = await fetch(`${BASE}/api/search?q=${encodeURIComponent(q)}`).then(j);
    console.log(`   "${q}" -> ${s.hits.length} 命中 ${s.hits.slice(0, 3).map((x) => x.node.title).join(" | ")}`);
    expect(s.hits.length > 0, `搜索 "${q}" 有结果`);
    expect(s.hits.length < totalNodes, `搜索 "${q}" 没有把全库 ${totalNodes} 个节点都算命中`);
  }
  const nonsense = await fetch(`${BASE}/api/search?q=${encodeURIComponent("量子纠缠拓扑排序")}`).then(j);
  console.log(`   "量子纠缠拓扑排序" -> ${nonsense.hits.length} 命中`);
  expect(nonsense.hits.length === 0, "不存在的词不返回结果（伪嵌入不刷全库）");
  // 中文单字必须能命中（FTS 单字切分方案的核心验收点）
  const oneChar = await fetch(`${BASE}/api/search?q=${encodeURIComponent("检")}`).then(j);
  console.log(`   "检"（单字）-> ${oneChar.hits.length} 命中`);
  expect(oneChar.hits.length > 0, "单字中文能命中（单字切分生效）");

  console.log("\n—— 8. 树结构（多领域树 + 拖拽挂载）——");
  const stamp = Date.now().toString(36).slice(-5);
  // parentId 直接建出 part_of —— 树是数据的原生结构，不再靠事后补边
  const chapter = await fetch(`${BASE}/api/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: `测试领域-${stamp}`, level: 2, status: "active", origin: "human" }),
  }).then(j);
  const chapterId = chapter.id;
  if (!chapterId) throw new Error("创建领域树失败：" + JSON.stringify(chapter));

  const members = [];
  for (let i = 1; i <= 3; i++) {
    const leaf = await fetch(`${BASE}/api/nodes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: `领域小节-${stamp}-${i}`,
        body_md: `这是第 ${i} 小节，用来验证树结构由 node.create 的 parentId 建立。`,
        level: 0,
        status: "active",
        origin: "human",
        parentId: chapterId,
      }),
    }).then(j);
    members.push(leaf);
  }

  const trees = await fetch(`${BASE}/api/trees`).then(j);
  const asTree = trees.trees.find((t) => t.id === chapterId);
  console.log(`   共 ${trees.total} 棵树，未归类 ${trees.looseTotal}`);
  expect(!!asTree, `新领域出现在树列表里（size=${asTree?.size}）`);
  expect(asTree?.size === 4, `树规模 = 自己 + 3 个孩子（实际 ${asTree?.size}）`);

  const treeView = await fetch(`${BASE}/api/trees/${chapterId}`).then(j);
  console.log("   展开:", treeView.nodes.map((n) => "  ".repeat(n.depth) + n.title).join(" / "));
  expect(treeView.nodes.length === 4, `展开得到 4 个节点（实际 ${treeView.nodes.length}）`);
  expect(treeView.nodes.filter((n) => n.depth === 1).length === 3, "三个孩子都在第 1 层");
  expect(treeView.nodes.every((n) => n.depth <= 1), "深度正确，没有串层");

  // 拖拽挂载：把 3 号孩子挂到 1 号孩子下面，再挪回来
  const move1 = await fetch(`${BASE}/api/nodes/${members[2].id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId: members[0].id }),
  }).then(j);
  expect(Array.isArray(move1.events) && move1.events.length > 0, `挂载产生事件 ${JSON.stringify(move1.events)}`);
  let v2 = await fetch(`${BASE}/api/trees/${chapterId}`).then(j);
  expect(v2.nodes.find((n) => n.id === members[2].id)?.depth === 2, "挂载后变成第 2 层");

  // 环检测：不能把祖先挂到自己的子孙下面
  const cyc = await fetch(`${BASE}/api/nodes/${chapterId}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId: members[2].id }),
  });
  const cycBody = await cyc.json();
  expect(cyc.status === 422 && cycBody.error?.code === "would_cycle", `环检测拦截 ${cycBody.error?.code}`);

  // 挂回章节根下（这条 part_of 边之前软删过，验证能复活而不是撞 UNIQUE）
  const back = await fetch(`${BASE}/api/nodes/${members[2].id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId: chapterId }),
  }).then(j);
  expect(Array.isArray(back.events) && back.events.length > 0, `挂回成功 ${JSON.stringify(back.events)}`);
  v2 = await fetch(`${BASE}/api/trees/${chapterId}`).then(j);
  expect(v2.nodes.find((n) => n.id === members[2].id)?.depth === 1, "挂回后回到第 1 层");

  console.log("\n—— 9. 导出（按树收集子树）——");

  const plan = await fetch(`${BASE}/api/export/plan`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ root: chapterId, edgeStyle: "relative", split: true, includeAssets: true }),
  }).then(j);
  if (!plan.files) throw new Error("导出计划失败：" + JSON.stringify(plan).slice(0, 300));
  console.log("   计划文件:", plan.files.map((f) => f.name).join(", "));
  expect(
    plan.files.length === members.length + 1,
    `导出计划含 ${plan.files.length} 个文件（index + ${members.length} 个子节点，无关节点不应卷入）`
  );
  const run = await fetch(`${BASE}/api/export/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ root: chapterId, edgeStyle: "relative", split: true, includeAssets: true }),
  }).then(j);
  console.log("   已写入:", run.dir);
  expect(existsSync(run.dir), "导出目录存在");
  expect(run.assetsCopied === plan.assets.length, `复制了 ${run.assetsCopied}/${plan.assets.length} 张图`);

  const indexMd = join(run.dir, "index.md");
  if (existsSync(indexMd)) {
    const s = readFileSync(indexMd, "utf8");
    console.log("   index.md 前 200 字:", JSON.stringify(s.slice(0, 200)));
    expect(s.includes("id: "), "frontmatter 含 id（往返依据）");
    expect(s.includes("## 目录"), "index 含目录");
  }
  // 图片必须是真图片，不能是 .bin（Markdown 预览器会破图）
  const assetFiles = existsSync(join(run.dir, "assets")) ? require_dir(join(run.dir, "assets")) : [];
  console.log("   图片文件:", assetFiles.join(", "));
  expect(assetFiles.every((f) => /\.(png|jpe?g|webp|gif)$/i.test(f)), "导出的图片扩展名正确");

  console.log("\n—— 10. 最终一致性 ——");
  const fh = await fetch(`${BASE}/api/health`).then(j);
  expect(fh.replay.ok, `重放一致 ${JSON.stringify(fh.replay)}`);
  console.log("   stats:", JSON.stringify(fh.db));

  console.log(process.exitCode ? "\n❌ 有用例失败" : "\n✅ 全部通过");
}

main().catch((e) => {
  console.error("E2E 异常:", e);
  process.exit(1);
});

"use strict";

const $ = (id) => document.getElementById(id);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const THEME_KEY = "tangram-console-theme";
const NOTES_LAYOUT_KEY = "tangram-notes-layout";
const MAX_IMAGE_COUNT = 3;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;

const STATE_LABELS = {
  active: "进行中",
  queued: "排队中",
  running: "处理中",
  succeeded: "已归档",
  failed: "失败",
};

const SINK_LABELS = {
  markdown_vault: "Markdown / Obsidian",
  siyuan: "思源笔记",
  joplin: "Joplin",
  memos: "Memos",
};

const GROUP_REASONS = {
  semantic_split: "按主题自动拆分",
  merged_capture: "合并归档",
  manual_split: "手动拆分",
  manual_merge: "手动合并",
  "structured organizer": "结构化整理",
};

const VIEW_META = {
  overview: {
    title: "工作台概览",
    subtitle: "记录灵感，查看归档进度和最近收录",
  },
  jobs: {
    title: "任务队列",
    subtitle: "搜索历史收录，筛选任务状态或重试失败项",
  },
  notes: {
    title: "归档笔记",
    subtitle: "按目录与标签浏览已归档的知识条目，随时检查路径或移动分类",
  },
  settings: {
    title: "配置中心",
    subtitle: "查看笔记后端、AI 和转写服务的配置，检查连接",
  },
  integrations: {
    title: "接入指南",
    subtitle: "获取 HTTP Webhook、手机快捷指令与 AstrBot 聊天机器人接入模板",
  },
};

const AI_PRESETS = {
  off: {url: "", model: "", hint: "已关闭 AI，使用纯本地无 AI 规整归档"},
  deepseek: {url: "https://api.deepseek.com", model: "deepseek-chat"},
  openai: {url: "https://api.openai.com/v1", model: "gpt-4o-mini"},
  siliconflow: {url: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3"},
  ollama: {url: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b"},
};

const CAPTURE_TEMPLATES = {
  idea: "## 灵感速记\n\n- 核心想法：\n- 适用场景：\n- 下一步行动：\n",
  excerpt: "## 文章摘录\n\n来源链接：\n\n> 关键摘录内容\n\n### 个人思考\n- \n",
  meeting: "## 会议纪要\n\n- 主题：\n- 结论：\n- 待办事项：\n  - [ ] \n",
};

let session = null;
let currentSetup = null;
let currentView = "overview";
let captureMode = "text";
let activeJob = null;
let activeJobData = null;
let generation = 0;

let pageItems = [];
let counts = {};
let folders = [];
let tagsByCount = [];
let filterTimer = null;
let quickJob = null;
let submitting = false;
const offsets = {jobs: 0, notes: 0};
const NOTES_LIMIT = 24;
let taxonomy = {paths: [], tags: []};
let jobStateFilter = "";
let jobSearchQuery = "";
let jobSort = "newest";
let jobLimit = 50;

let notesFolderFilter = "";
let notesTagFilter = "";
let notesSearchQuery = "";
let notesLayout = "grid";

let autoPollEnabled = true;
let pollTimer = null;

let selectedImages = [];
let selectedAudio = null;
let activeSnippet = "curl";

/* ==========================================================================
   Theme Management (Light / Dark / System)
   ========================================================================== */

function readThemePref() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  } catch {
    return "system";
  }
}

function saveThemePref(pref) {
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {
    /* ignore storage restrictions */
  }
}

function systemPrefersDark() {
  return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
}

function applyTheme(pref) {
  const resolved = pref === "system" ? (systemPrefersDark() ? "dark" : "light") : pref;
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.dataset.theme = resolved;
  for (const btn of $$("[data-theme-choice]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.themeChoice === pref));
  }
}

function initTheme() {
  const initial = readThemePref();
  applyTheme(initial);

  for (const btn of $$("[data-theme-choice]")) {
    btn.addEventListener("click", () => {
      const choice = btn.dataset.themeChoice || "system";
      saveThemePref(choice);
      applyTheme(choice);
    });
  }

  $("unlock-theme-toggle")?.addEventListener("click", () => {
    const next = document.documentElement.classList.contains("dark") ? "light" : "dark";
    saveThemePref(next);
    applyTheme(next);
  });

  if (window.matchMedia) {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (readThemePref() === "system") applyTheme("system");
    };
    if (typeof media.addEventListener === "function") media.addEventListener("change", onChange);
  }
}

/* ==========================================================================
   Utilities & Safe DOM Helpers
   ========================================================================== */

function el(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (text !== "" && text !== null && text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

function message(id, value = "", error = false, warn = false) {
  const element = $(id);
  if (!element) return;
  element.textContent = value;
  element.dataset.error = String(Boolean(error));
  element.dataset.warn = String(Boolean(warn && !error));
  element.hidden = !value;
}

function toast(text, tone = "info") {
  const region = $("toast-region");
  if (!region || !text) return;
  const item = el("div", text, "toast");
  item.dataset.tone = tone;
  region.append(item);
  setTimeout(() => {
    item.remove();
  }, 3200);
}

async function copyText(text, successMsg = "已复制到剪贴板") {
  if (!text) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const temp = document.createElement("textarea");
      temp.value = text;
      temp.className = "sr-copy-buffer";
      temp.setAttribute("readonly", "");
      document.body.append(temp);
      temp.select();
      const copied = document.execCommand("copy");
      temp.remove();
      if (!copied) throw new Error();
    }
    toast(successMsg, "success");
  } catch {
    toast("复制失败，请手动选中复制", "error");
  }
}

function parseTags(raw) {
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
    } catch {
      /* ignore malformed JSON */
    }
  }
  return [];
}

function toDate(value) {
  if (!value) return null;
  const d = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isFinite(d.getTime()) ? d : null;
}

function formatDateFull(value) {
  const date = toDate(value);
  return date
    ? new Intl.DateTimeFormat("zh-CN", {dateStyle: "short", timeStyle: "short"}).format(date)
    : "—";
}

function formatRelativeTime(value) {
  const date = toDate(value);
  if (!date) return "—";
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return formatDateFull(value);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function resolveFolder(job) {
  const explicit = (job.document_path || "").trim().replace(/^\/+|\/+$/g, "");
  if (explicit) return explicit;
  const docId = (job.document_id || "").trim().replace(/^\/+/, "");
  const slash = docId.lastIndexOf("/");
  if (slash > 0) return docId.slice(0, slash);
  return currentSetup?.sink === "markdown_vault" ? "Inbox" : "未分类";
}

function resolveTitle(job, fallback = "未命名收录") {
  if (job.document_title && String(job.document_title).trim()) return String(job.document_title).trim();
  const docId = (job.document_id || "").trim();
  if (docId.endsWith(".md")) {
    const base = docId.slice(docId.lastIndexOf("/") + 1, -3);
    const cleaned = base.replace(/-[a-f0-9-]{8,12}$/i, "").trim();
    if (cleaned) return cleaned;
  }
  return fallback;
}

async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/* ==========================================================================
   Session & HTTP Client
   ========================================================================== */

function stopPolling() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePolling() {
  stopPolling();
  if (!session || !autoPollEnabled || document.hidden) return;
  const pending = counts.queued || counts.running || quickJob?.pending || isPending(activeJobData);
  pollTimer = setTimeout(() => refresh({silent: true}), pending ? 2500 : 30000);
}

function isPending(job) {
  return job?.state === "queued" || job?.state === "running";
}

function lock() {
  stopPolling();
  session?.controller.abort();
  session = null;
  currentSetup = null;
  activeJob = null;
  activeJobData = null;
  generation += 1;
  clearTimeout(filterTimer);
  pageItems = [];
  counts = {};
  folders = [];
  tagsByCount = [];
  offsets.jobs = offsets.notes = 0;
  jobStateFilter = jobSearchQuery = notesFolderFilter = notesTagFilter = notesSearchQuery = "";
  $("job-search").value = $("notes-search").value = "";
  for (const pill of $$("[data-state-filter]")) pill.setAttribute("aria-pressed", String(!pill.dataset.stateFilter));
  $("settings-form").reset();
  $("refresh").disabled = false;
  resetReceipt();
  taxonomy = {paths: [], tags: []};
  clearComposer("all");
  if ($("detail").open) $("detail").close();
  $("results").replaceChildren();
  $("recent-feed").replaceChildren();
  $("notes-grid").replaceChildren();
  for (const id of ["notice", "quick-result", "detail-result", "check-result", "check-ai-result", "ov-check-result", "settings-result"]) {
    message(id);
  }
  $("console").hidden = true;
  $("lock").hidden = true;
  $("route").hidden = true;
  $("unlock-wrap").hidden = false;
  $("token").type = "password";
  $("token").value = "";
  $("token").focus();
}

const ERRORS = {
  "new service key required": "服务地址已更改，请填写新地址对应的密钥。",
  "invalid AI configuration": "请检查 AI 地址、模型和密钥。远程接口需使用 HTTPS。",
  "invalid sink configuration": "请核对所选笔记后端的地址、令牌和笔记本 ID。",
  "vault unavailable": "无法打开笔记目录，请检查路径和写入权限。",
  "invalid configuration value": "配置项包含不支持的字符，请检查输入。",
  "could not save local configuration": "无法保存配置，请检查配置文件的写入权限。",
  "sink configuration invalid": "后台配置无效，请检查笔记后端和 AI 设置。",
  "worker is starting": "后台服务正在启动，请稍后再试。",
  "sink unavailable": "笔记后端不可用，请检查服务是否启动、地址和授权是否正确。",
  "storage unavailable": "无法连接任务数据库，请检查数据库状态。",
  "AI is not fully configured": "请先配置并保存模型地址、名称和密钥。",
  "AI endpoint unavailable": "无法连接模型，请检查服务地址、模型名称和密钥。",
  "unsupported video URL": "请粘贴完整的 HTTPS 视频链接，支持 B 站 BV、av 和 b23.tv 短链。",
  "invalid destination path": "请输入有效的目标目录，各级目录用 / 分隔。",
  "invalid capture payload": "请检查输入格式和长度，正文最多 20000 字。",
  "only JPEG, PNG and WebP are accepted": "图片格式有误，请使用 JPEG、PNG 或 WebP 文件。",
  "only WAV, Ogg and MP3 audio are accepted": "请使用有效的 WAV、Ogg 或 MP3 文件。",
  "audio cannot be combined with pictures or video": "语音备注中不能包含 B 站视频，请分开收录。",
  "job not found": "找不到这条任务，请刷新后重试。",
  asset_read_error: "读取附件失败，请检查暂存目录权限后重试。",
  missing_image_asset: "暂存图片已缺失，请按原顺序重新提交相同文字和图片，再重试原任务。",
  missing_audio_asset: "暂存语音已缺失，请重新提交相同文字和原音频，再重试原任务。",
  invalid_asset_reference: "附件记录异常，请核对任务数据库和暂存目录是否来自同一份备份。",
  invalid_image: "无法读取图片，请检查文件是否损坏。",
  image_pixel_limit: "单张图片超过 1600 万像素，请缩小后重新提交。",
  video_processing_disabled: "已保存视频链接，未开启视频转写。",
  video_no_transcript: "已保存视频链接，未找到字幕或转写内容。",
  video_unavailable: "已保存视频链接，视频转写服务不可用。",
  audio_transcription_disabled: "语音转写未配置，请先启用转写服务。",
  audio_no_transcript: "未识别出语音内容，请检查录音后重新提交。",
  invalid_audio_provider: "请检查语音转写服务地址，云端转写需要 HTTPS。",
  invalid_audio_response: "语音服务未返回预期的转写文本，请检查接口和模型。",
  audio_provider_unavailable: "暂时无法连接语音服务，请检查网络和接口地址后重试。",
  audio_provider_rejected: "语音服务拒绝请求，请检查模型名称、密钥与额度。",
  local_audio_invalid_or_too_long: "音频无效或时长超限，请检查格式或裁剪后重新提交。",
  local_audio_unavailable: "无法连接本地语音转写服务，请检查 voice-media 是否已启动。",
  local_audio_model_unavailable: "离线模型未就绪，请检查模型缓存。",
  image_analysis_unavailable: "截图已保存，图片识别未完成。请确认模型支持图片。",
  summary_unavailable: "已保存原文，AI 整理未完成。请检查模型连接。",
  web_clip_unavailable: "网页剪藏失败，已保留原始链接。",
  move_destination_not_found: "目标目录不存在，请先在笔记库中创建该目录。",
  move_destination_ambiguous: "思源中存在多个同名目录，请改用唯一的目标路径。",
  move_destination_conflict: "目标目录已有同名文档，请换一个目录。",
  move_note_not_found: "找不到原笔记，请确认文件位置和当前笔记后端。",
  move_unavailable: "暂时无法移动笔记，请检查笔记库连接。",
  regroup_assets_unavailable: "原图已过期或缺失，无法重新分组。",
  markdown_note_conflict: "已有同名笔记，请检查目标文件后重试。",
  markdown_asset_conflict: "附件文件冲突，请核对笔记库的 assets 目录。",
  siyuan_path_conflict: "思源中已存在同名文档，请检查目标目录。",
  lease_expired: "任务处理超时，请检查后台服务后重试。",
  processing_error: "后台处理失败，请检查服务日志后重试。",
};

function explain(codes) {
  return codes.split(",").map((code) => Object.hasOwn(ERRORS, code) ? ERRORS[code] : code).join(" ");
}

async function request(path, method = "GET", body = null) {
  const current = session;
  if (!current) throw new DOMException("No session", "AbortError");
  const result = await fetch(path, {
    method,
    signal: AbortSignal.any ? AbortSignal.any([current.controller.signal, AbortSignal.timeout(30000)])
                            : current.controller.signal,
    cache: "no-store",
    redirect: "error",
    headers: {
      ...(current.token ? {"X-Internal-Token": current.token} : {}),
      ...(body !== null ? {"Content-Type": "application/json"} : {}),
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  }).catch((error) => {
    if (error.name === "AbortError") throw error;
    throw new Error("连接中断或请求超时，请检查服务是否运行。");
  });
  if (session !== current) throw new DOMException("Session closed", "AbortError");
  if (result.status === 401 || result.status === 403) {
    lock();
    message("unlock-notice", "令牌无效或权限不足，请检查个人访问令牌。", true);
    throw new DOMException("Session closed", "AbortError");
  }
  if (!result.ok) {
    let detail = "";
    try {
      const data = await result.json();
      if (typeof data?.detail === "string") detail = data.detail;
    } catch {
      /* ignore non-JSON error body */
    }
    if (Object.hasOwn(ERRORS, detail)) throw new Error(ERRORS[detail]);
    if (result.status === 409) throw new Error("当前任务状态已变化，无法执行该操作。");
    if (result.status === 413) throw new Error("上传内容超过大小限制（单次最大 5 MiB）。");
    if (result.status === 422) throw new Error(detail ? `参数校验失败：${detail}` : "输入格式不符合要求，请检查后再试。");
    if (result.status === 501) throw new Error("当前笔记后端不支持该操作。");
    throw new Error(detail || "请求未完成，请稍后重试。");
  }
  const data = await result.json();
  if (session !== current) throw new DOMException("Session closed", "AbortError");
  return data;
}

/* ==========================================================================
   Navigation & Mobile Drawer
   ========================================================================== */

function closeMobileSidebar() {
  $("mobile-menu-btn").setAttribute("aria-expanded", "false");
  $("sidebar")?.setAttribute("data-open", "false");
  if ($("sidebar-backdrop")) $("sidebar-backdrop").hidden = true;
}

function openMobileSidebar() {
  $("mobile-menu-btn").setAttribute("aria-expanded", "true");
  $("sidebar")?.setAttribute("data-open", "true");
  if ($("sidebar-backdrop")) $("sidebar-backdrop").hidden = false;
}

function switchView(viewName) {
  if (!VIEW_META[viewName]) return;
  const changed = currentView !== viewName;
  currentView = viewName;
  for (const name of Object.keys(VIEW_META)) {
    const section = $("view-" + name);
    if (section) section.hidden = name !== viewName;
  }
  for (const btn of $$(".nav-item[data-view]")) {
    if (btn.dataset.view === viewName) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }
  $("page-title").textContent = VIEW_META[viewName].title;
  $("page-subtitle").textContent = VIEW_META[viewName].subtitle;
  $("jump-capture").hidden = viewName === "overview";
  closeMobileSidebar();

  if (changed) {
    window.scrollTo(0, 0);
    refresh();
  }
  if (viewName === "integrations") renderIntegrations();
}

/* ==========================================================================
   Multi-Modal Quick Capture Composer
   ========================================================================== */

function setCaptureMode(mode) {
  captureMode = mode;
  $("quick-video-url").disabled = mode !== "video";
  $("submit-capture").disabled = submitting || (mode === "audio" && currentSetup?.asr_mode === "disabled");
  for (const tab of $$("[data-capture-mode]")) {
    tab.setAttribute("aria-selected", String(tab.dataset.captureMode === mode));
  }
  for (const name of ["text", "video", "audio"]) {
    const panel = $("mode-panel-" + name);
    if (panel) panel.hidden = name !== mode;
  }
}

function updateTextCounter() {
  const len = $("quick-text").value.length;
  $("text-counter").textContent = `${len} / 20000`;
}

function clearImages() {
  for (const item of selectedImages) URL.revokeObjectURL(item.url);
  selectedImages = [];
  $("quick-image").value = "";
  renderImagePreviews();
}

function addImageFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return 0;
  const before = selectedImages.length;
  const acceptedTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
  let currentBytes = selectedImages.reduce((sum, item) => sum + item.file.size, 0);

  for (const file of files) {
    if (selectedImages.length >= MAX_IMAGE_COUNT) {
      toast(`单次最多添加 ${MAX_IMAGE_COUNT} 张截图`, "error");
      break;
    }
    if (file.type && !acceptedTypes.has(file.type)) {
      toast(`已跳过 ${file.name}：仅支持 JPEG / PNG / WebP`, "error");
      continue;
    }
    if (currentBytes + file.size > MAX_IMAGE_BYTES) {
      toast("图片总大小不能超过 5 MiB", "error");
      continue;
    }
    currentBytes += file.size;
    selectedImages.push({file, url: URL.createObjectURL(file)});
  }
  $("quick-image").value = "";
  renderImagePreviews();
  return selectedImages.length - before;
}

function renderImagePreviews() {
  const grid = $("image-preview-grid");
  const totalBytes = selectedImages.reduce((sum, item) => sum + item.file.size, 0);
  $("image-quota").textContent = selectedImages.length
    ? `${selectedImages.length} / ${MAX_IMAGE_COUNT} 张 · ${formatBytes(totalBytes)}`
    : `0 / ${MAX_IMAGE_COUNT} 张`;

  grid.replaceChildren();
  grid.hidden = selectedImages.length === 0;

  selectedImages.forEach((item, index) => {
    const card = el("div", "", "img-thumb");
    const img = document.createElement("img");
    img.src = item.url;
    img.alt = item.file.name || `截图 ${index + 1}`;

    const removeBtn = el("button", "×", "img-remove-btn");
    removeBtn.type = "button";
    removeBtn.title = "移除图片";
    removeBtn.setAttribute("aria-label", "移除图片");
    removeBtn.addEventListener("click", () => {
      URL.revokeObjectURL(item.url);
      selectedImages.splice(index, 1);
      renderImagePreviews();
    });

    const meta = el("div", "", "img-thumb-meta");
    meta.append(
      el("span", item.file.name || `截图 ${index + 1}`, "img-thumb-name"),
      el("span", formatBytes(item.file.size)),
    );
    card.append(img, removeBtn, meta);
    grid.append(card);
  });
}

function clearAudio() {
  if (selectedAudio) {
    URL.revokeObjectURL(selectedAudio.url);
    selectedAudio = null;
  }
  $("quick-audio").value = "";
  $("audio-player").removeAttribute("src");
  $("audio-player").load();
  $("audio-preview-card").hidden = true;
  $("audio-quota").textContent = "未选择";
}

function setAudioFile(file) {
  if (!file) return;
  const lower = (file.name || "").toLowerCase();
  const validExt = lower.endsWith(".wav") || lower.endsWith(".ogg") || lower.endsWith(".mp3");
  const validMime = ["audio/wav", "audio/x-wav", "audio/ogg", "audio/mpeg", "audio/mp3"].includes(file.type);
  if (!validExt && !validMime) {
    toast("仅支持 WAV / Ogg / MP3 格式语音文件", "error");
    return;
  }
  if (file.size > MAX_AUDIO_BYTES) {
    toast("语音文件不能超过 5 MiB", "error");
    return;
  }
  clearAudio();
  const url = URL.createObjectURL(file);
  selectedAudio = {file, url};
  $("audio-file-name").textContent = `${file.name} (${formatBytes(file.size)})`;
  $("audio-player").src = url;
  $("audio-preview-card").hidden = false;
  $("audio-quota").textContent = formatBytes(file.size);
}

function clearComposer(mode) {
  if (mode === "text" || mode === "all") {
    $("quick-text").value = "";
    updateTextCounter();
    clearImages();
  }
  if (mode === "video" || mode === "all") {
    $("quick-video-url").value = "";
    $("quick-video-note").value = "";
  }
  if (mode === "audio" || mode === "all") {
    $("quick-audio-note").value = "";
    clearAudio();
  }
}

function resetReceipt() {
  quickJob = null;
  $("quick-detail").hidden = true;
  message("quick-result");
}

function showReceipt(job) {
  if (job.id !== quickJob?.id) return;
  quickJob.pending = isPending(job);
  const status = STATE_LABELS[job.state] || job.state;
  const prefix = quickJob.duplicate
    ? (job.state === "failed" ? "已找到失败的同一任务，请在详情中重试 · " : "相同内容已收录 · ") : "";
  const title = job.document_title ? "《" + job.document_title + "》" : "";
  const hint = job.error || job.warning;
  message("quick-result", prefix + status + title + (hint ? " · " + explain(hint) : ""),
    job.state === "failed", Boolean(hint));
  $("quick-detail").hidden = false;
}

function resumeReceipt(result) {
  if (result.id !== quickJob?.id) return;
  quickJob.duplicate = false;
  showReceipt(result);
}

// Refresh the visible receipt and the open dialog even if a filter excludes
// the job. Never replace an editable move form in a completed dialog.
async function refreshPending() {
  const openId = $("detail").open && isPending(activeJobData) ? activeJob : null;
  const ids = new Set([quickJob?.pending && quickJob.id, openId].filter(Boolean));
  await Promise.all(Array.from(ids, async (id) => {
    const job = await request("/api/v1/admin/jobs/" + encodeURIComponent(id));
    if (quickJob?.id === id && quickJob.pending) showReceipt(job);
    if (openId === id && activeJob === id && $("detail").open && isPending(activeJobData)) {
      renderDetail(job, Number($("move-note-index").value) || 1);
      if (!isPending(job)) message("detail-result");
    }
  }));
}

/* ==========================================================================
   Rendering: Overview Stats, Recent Feed, Task Queue, Notes Explorer
   ========================================================================== */

function updateStatsAndBadges() {
  counts.all = counts.queued + counts.running + counts.succeeded + counts.failed;
  const active = counts.queued + counts.running;
  const finished = counts.succeeded + counts.failed;
  const rate = finished > 0 ? Math.round((counts.succeeded / finished) * 100) : null;

  $("stat-total").textContent = String(counts.all);
  $("stat-total-sub").textContent = `共归档 ${counts.notes} 篇笔记`;
  $("stat-succeeded").textContent = String(counts.succeeded);
  $("stat-rate").textContent = rate === null ? "暂无已结束任务" : `归档成功率 ${rate}%`;
  $("stat-active").textContent = String(active);
  $("stat-active-sub").textContent = active > 0
    ? `${counts.running} 处理中 · ${counts.queued} 排队中`
    : "队列空闲";
  $("stat-failed").textContent = String(counts.failed);
  $("stat-failed-sub").textContent = counts.failed > 0
    ? "查看失败原因并重试"
    : "暂无失败任务";

  $("pill-active").textContent = String(active);
  $("pill-all").textContent = String(counts.all);
  $("pill-queued").textContent = String(counts.queued);
  $("pill-running").textContent = String(counts.running);
  $("pill-succeeded").textContent = String(counts.succeeded);
  $("pill-failed").textContent = String(counts.failed);

  const jobsBadge = $("nav-jobs-badge");
  if (counts.failed > 0) {
    jobsBadge.textContent = String(counts.failed);
    jobsBadge.dataset.tone = "danger";
    jobsBadge.hidden = false;
  } else if (active > 0) {
    jobsBadge.textContent = String(active);
    jobsBadge.dataset.tone = "normal";
    jobsBadge.hidden = false;
  } else {
    jobsBadge.hidden = true;
  }

  const notesBadge = $("nav-notes-badge");
  notesBadge.textContent = String(counts.notes);
  notesBadge.hidden = counts.notes === 0;
}

function renderRecentFeed() {
  const feed = $("recent-feed");
  const recent = pageItems.slice(0, 6);
  feed.replaceChildren(...recent.map((job) => {
    const li = document.createElement("li");
    const btn = el("button", "", "activity-item");
    btn.type = "button";
    btn.addEventListener("click", () => openJob(job.id));

    const copy = el("div", "", "activity-copy");
    copy.append(
      el("span", resolveTitle(job), "activity-title"),
      el("span", job.state === "succeeded" ? "/" + resolveFolder(job) : (job.document_path ? "/" + job.document_path : job.id), "activity-sub"),
    );

    const right = el("div", "", "activity-right");
    const badge = el("span", STATE_LABELS[job.state] || job.state, "badge");
    badge.dataset.state = job.state;
    right.append(badge, el("span", formatRelativeTime(job.created_at), "activity-time"));

    btn.append(copy, right);
    li.append(btn);
    return li;
  }));
  $("recent-empty").hidden = recent.length > 0;
}

function renderJobsTable(total) {
  const items = pageItems;
  const failed = items.filter((job) => job.state === "failed").length;
  $("batch-retry").hidden = !failed;
  $("batch-retry").querySelector("span").textContent = `重试本页失败项 (${failed})`;
  const rows = items.map((job) => {
    const row = document.createElement("tr");
    const tags = parseTags(job.document_tags);

    // Cell 1: Identity, path, tags
    const cellMain = row.insertCell();
    const wrap = el("div", "", "job-cell");
    const titleLine = el("div", "", "job-title-line");
    const titleBtn = el("button", resolveTitle(job), "job-btn");
    titleBtn.type = "button";
    titleBtn.addEventListener("click", () => openJob(job.id));
    titleLine.append(titleBtn);

    if (job.group_count && job.group_count > 1) {
      titleLine.append(el("span", `${job.group_count} 篇`, "group-pill"));
    }
    wrap.append(titleLine, el("span", job.state === "succeeded" ? "/" + resolveFolder(job) : (job.document_path ? "/" + job.document_path : job.id), "sub-path"));

    if (tags.length) {
      const tagRow = el("div", "", "row-tags");
      for (const tag of tags.slice(0, 5)) {
        const tagBtn = el("button", "#" + tag, "tag tag-btn");
        tagBtn.type = "button";
        tagBtn.addEventListener("click", () => {
          $("job-search").value = tag;
          jobSearchQuery = tag;
          filterHistory();
        });
        tagRow.append(tagBtn);
      }
      wrap.append(tagRow);
    }
    cellMain.append(wrap);

    // Cell 2: State badge
    const cellState = row.insertCell();
    const badge = el("span", STATE_LABELS[job.state] || job.state, "badge");
    badge.dataset.state = job.state;
    cellState.append(badge);

    // Cell 3: Time
    const cellTime = row.insertCell();
    cellTime.className = "col-time secondary";
    cellTime.textContent = formatRelativeTime(job.created_at);
    cellTime.title = formatDateFull(job.created_at);

    // Cell 4: Quick Actions
    const cellOps = row.insertCell();
    cellOps.className = "col-ops";
    const ops = el("div", "", "row-ops");

    if (job.state === "failed") {
      const retryBtn = el("button", "重试", "btn btn-outline btn-xs");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", async () => {
        retryBtn.disabled = true;
        try {
          await request("/api/v1/admin/jobs/" + encodeURIComponent(job.id) + "/retry", "POST");
          toast("任务已重新排队", "success");
          await refresh({silent: true});
        } catch (error) {
          if (error.name !== "AbortError") toast(error.message, "error");
        } finally {
          retryBtn.disabled = false;
        }
      });
      ops.append(retryBtn);
    }

    const detailBtn = el("button", "详情", "btn btn-ghost btn-xs");
    detailBtn.type = "button";
    detailBtn.addEventListener("click", () => openJob(job.id));
    ops.append(detailBtn);
    cellOps.append(ops);

    return row;
  });

  $("results").replaceChildren(...rows);
  $("empty").hidden = rows.length !== 0;
  $("count").textContent = `共 ${total} 条任务`;
  renderPager("jobs", total, jobLimit);

  const hints = [];
  if (jobStateFilter) hints.push(`状态：${STATE_LABELS[jobStateFilter]}`);
  if (jobSearchQuery.trim()) hints.push(`关键词：“${jobSearchQuery.trim()}”`);
  $("jobs-active-filter-hint").textContent = hints.length ? hints.join(" · ") : "展示全部状态";
}

/* ==========================================================================
   Rendering: Archived Notes Explorer
   ========================================================================== */

function populateFolderDatalist() {
  const folderSet = new Set(taxonomy.paths || []);
  for (const job of pageItems) {
    if (job.state === "succeeded") folderSet.add(resolveFolder(job));
  }
  const datalist = $("folder-suggestions");
  datalist.replaceChildren(...Array.from(folderSet).sort().map((folder) => {
    const opt = document.createElement("option");
    opt.value = folder;
    return opt;
  }));
}

function renderNotesView() {
  const folderCounts = new Map(folders);
  const tagCounts = new Map(tagsByCount);

  // Render Folder List
  const folderList = $("folder-list");
  const folderItems = [];
  const allBtn = el("button", "", "folder-btn");
  allBtn.type = "button";
  allBtn.setAttribute("aria-pressed", String(!notesFolderFilter));
  allBtn.append(el("span", "全部目录", "folder-name"), el("span", String(counts.notes), "pill-count"));
  allBtn.addEventListener("click", () => {
    notesFolderFilter = "";
    filterHistory();
  });
  const allLi = document.createElement("li");
  allLi.append(allBtn);
  folderItems.push(allLi);

  const sortedFolders = Array.from(folderCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [folder, count] of sortedFolders) {
    const li = document.createElement("li");
    const btn = el("button", "", "folder-btn");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(notesFolderFilter === folder));
    btn.append(el("span", "/" + folder, "folder-name"), el("span", String(count), "pill-count"));
    btn.addEventListener("click", () => {
      notesFolderFilter = notesFolderFilter === folder ? "" : folder;
      filterHistory();
    });
    li.append(btn);
    folderItems.push(li);
  }
  folderList.replaceChildren(...folderItems);

  // Render Tag Cloud
  const tagCloud = $("tag-cloud");
  const sortedTags = Array.from(tagCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  tagCloud.replaceChildren(...sortedTags.slice(0, 40).map(([tag, count]) => {
    const btn = el("button", count > 0 ? `#${tag} (${count})` : `#${tag}`, "tag tag-btn");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(notesTagFilter === tag));
    btn.addEventListener("click", () => {
      notesTagFilter = notesTagFilter === tag ? "" : tag;
      filterHistory();
    });
    return btn;
  }));
  $("tag-cloud-empty").hidden = sortedTags.length > 0;

  // Active Filter Chips
  const activeBox = $("notes-active-filters");
  activeBox.replaceChildren();
  const chips = [];
  if (notesFolderFilter) {
    const c = el("button", `目录: /${notesFolderFilter} ×`, "chip-btn");
    c.type = "button";
    c.addEventListener("click", () => { notesFolderFilter = ""; filterHistory(); });
    chips.push(c);
  }
  if (notesTagFilter) {
    const c = el("button", `标签: #${notesTagFilter} ×`, "chip-btn");
    c.type = "button";
    c.addEventListener("click", () => { notesTagFilter = ""; filterHistory(); });
    chips.push(c);
  }
  activeBox.append(...chips);
  activeBox.hidden = chips.length === 0;


  const grid = $("notes-grid");
  grid.dataset.layout = notesLayout;

  grid.replaceChildren(...pageItems.map((job) => {
    const card = el("article", "", "note-card");
    const tags = parseTags(job.document_tags);
    const folder = resolveFolder(job);
    const folderPath = "/" + folder;

    const top = el("div", "", "note-card-top");
    top.append(el("span", folderPath, "note-folder-badge"));
    if (job.group_count && job.group_count > 1) {
      top.append(el("span", `第 ${job.note_index} / ${job.group_count} 篇`, "group-pill"));
    }

    const titleBtn = el("button", resolveTitle(job, "未命名笔记"), "note-card-title");
    titleBtn.type = "button";
    titleBtn.addEventListener("click", () => openJob(job.id, job.note_index));

    const bodyGroup = el("div", "", "job-cell");
    bodyGroup.append(top, titleBtn);

    if (tags.length) {
      const tagRow = el("div", "", "row-tags");
      for (const tag of tags.slice(0, 6)) {
        const t = el("button", "#" + tag, "tag tag-btn");
        t.type = "button";
        t.addEventListener("click", () => {
          notesTagFilter = tag;
          filterHistory();
        });
        tagRow.append(t);
      }
      bodyGroup.append(tagRow);
    }

    const foot = el("div", "", "note-card-foot");
    const timeEl = el("span", formatRelativeTime(job.created_at));
    timeEl.title = formatDateFull(job.created_at);
    const actions = el("div", "", "row-ops");

    const copyBtn = documentCopyButton(job.document_id);

    const openBtn = el("button", currentSetup.sink_supports_move ? "详情 / 移动" : "详情", "btn btn-outline btn-xs");
    openBtn.type = "button";
    openBtn.addEventListener("click", () => openJob(job.id, job.note_index));

    actions.append(copyBtn, openBtn);
    foot.append(timeEl, actions);

    card.append(bodyGroup, foot);
    return card;
  }));

  $("notes-empty").hidden = pageItems.length > 0;
}

/* ==========================================================================
   Settings, AI Presets & Diagnostics
   ========================================================================== */

function selectSinkUI(sink) {
  const valid = ["markdown_vault", "siyuan", "joplin", "memos"].includes(sink) ? sink : "markdown_vault";
  $("setting-sink").value = valid;
  for (const btn of $$("[data-sink-choice]")) {
    btn.setAttribute("aria-checked", String(btn.dataset.sinkChoice === valid));
  }
  for (const panel of $$("[data-sink-panel]")) {
    panel.hidden = panel.dataset.sinkPanel !== valid;
    for (const input of $$("input", panel)) input.disabled = panel.hidden;
  }
}

function detectAIPreset(baseUrl) {
  const cleaned = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!cleaned) return "off";
  for (const [key, preset] of Object.entries(AI_PRESETS)) {
    if (key !== "off" && preset.url.replace(/\/+$/, "") === cleaned) return key;
  }
  return "custom";
}

function highlightAIPreset(presetKey) {
  for (const btn of $$("[data-ai-preset]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.aiPreset === presetKey));
  }
}

function populateSettingsForm(setup) {
  const values = setup.settings || {};
  const sink = values.note_sink || setup.sink || "markdown_vault";
  selectSinkUI(sink);

  $("setting-vault").value = values.vault_path || setup.vault_path || "data/vault";
  $("setting-ai-url").value = values.ai_base_url || "";
  $("setting-ai-key").value = "";
  $("setting-ai-model").value = values.ai_model || "";
  $("setting-siyuan-url").value = values.siyuan_base_url || "";
  $("setting-siyuan-token").value = "";
  $("setting-siyuan-notebook").value = values.siyuan_default_notebook_id || "";
  $("setting-joplin-url").value = values.joplin_base_url || "http://127.0.0.1:41184";
  $("setting-joplin-token").value = "";
  $("setting-joplin-notebook").value = values.joplin_notebook_id || "";
  $("setting-memos-url").value = values.memos_base_url || "";
  $("setting-memos-token").value = "";

  $("badge-ai-key").hidden = !values.ai_api_key_configured;
  $("badge-siyuan-token").hidden = !values.siyuan_api_token_configured;
  $("badge-joplin-token").hidden = !values.joplin_api_token_configured;
  $("badge-memos-token").hidden = !values.memos_api_token_configured;

  highlightAIPreset(detectAIPreset(values.ai_base_url || ""));
}

function applySetupState(setup, keepView = false) {
  currentSetup = setup;
  const routeLabel = setup.route === "full" ? "Full" : "Lite";
  const sinkLabel = SINK_LABELS[setup.sink] || setup.sink || "Markdown / Obsidian";
  const vaultLabel = setup.sink === "markdown_vault" ? (setup.vault_path || "/notes（Full 数据卷）") : "由笔记后端管理";
  const aiLabel = setup.ai_enabled ? "已配置" : "未启用";
  const aiModelLabel = setup.ai_model || setup.settings?.ai_model || "—";
  const callbackLabel = setup.callback_ready ? "已配置" : "未配置";
  const targetLabel = setup.check_target === "postgres" ? "PostgreSQL 存储" : `${sinkLabel} 后端`;

  $("route").textContent = routeLabel;
  $("route").hidden = false;
  $("setup-route").textContent = routeLabel;
  $("sink").textContent = sinkLabel;
  $("vault-path").textContent = vaultLabel;
  $("ai-status").textContent = aiLabel;
  $("ai-model-display").textContent = aiModelLabel;
  $("callback-status").textContent = setup.callback_ready ? "已配置" : "未配置";
  $("media-status").textContent = setup.media_enabled ? "已开启" : "未开启";
  $("target").textContent = targetLabel;

  // Sidebar & Overview mirrors
  $("side-sink").textContent = sinkLabel;
  $("side-ai").textContent = setup.ai_enabled ? (aiModelLabel !== "—" ? aiModelLabel : "已启用") : "未启用";
  $("ov-sink").textContent = sinkLabel;
  $("ov-ai").textContent = setup.ai_enabled ? "已配置" : "未启用";
  $("ov-im").textContent = callbackLabel;
  $("ov-store").textContent = setup.route === "full" ? "PostgreSQL" : "SQLite WAL";
  $("ov-vault").textContent = vaultLabel;

  const imPill = $("im-ready-pill");
  if (imPill) {
    imPill.textContent = setup.callback_ready ? "已配置回调" : "未配置回调";
    imPill.dataset.tone = setup.callback_ready ? "ok" : "";
  }

  const isFull = setup.route === "full";
  const editable = !isFull && setup.settings_editable !== false;
  $("settings-form").hidden = !editable;
  $("full-mode-banner").hidden = editable;
  $("deployment-title").textContent = `${routeLabel} 容器配置`;
  $("deployment-command").textContent = isFull
    ? "docker compose -f deploy/compose.full.yml up -d agent-api agent-worker"
    : "docker compose up -d note-agent";
  $("check-ai").hidden = isFull || !setup.ai_enabled;
  $("ov-check-ai-btn").hidden = isFull || !setup.ai_enabled;
  $("ov-check-btn").textContent = isFull ? "检查数据库连接" : "检查笔记后端";
  $("check").textContent = isFull ? "检查 PostgreSQL 连接" : "检查笔记后端连接";
  $("video-hint").textContent = setup.media_enabled
    ? "已配置视频转写。无法获取字幕或音轨时，仍会保留视频链接。"
    : "当前将保存链接和备注。如需字幕或音轨转写，请启用 Full 的媒体服务。";
  $("audio-status").textContent = {cloud: "云端", local: "本地离线"}[setup.asr_mode] || "未配置";
  const audioDisabled = setup.asr_mode === "disabled";
  $("audio-hint").textContent = audioDisabled
    ? "尚未配置转写。请在 .env 设置 ASR_BASE_URL、ASR_API_KEY 和 ASR_MODEL，并重启服务。Full 也支持本地离线转写。"
    : (setup.asr_mode === "cloud" ? "录音将发送到已配置的云端转写服务。" : "使用本地离线转写服务。");
  $("audio-dropzone").hidden = audioDisabled;
  $("quick-audio-note").closest(".field-block").hidden = audioDisabled;
  setCaptureMode(captureMode);
  message("config-notice", setup.configuration_error
    ? "后台处理已暂停。请检查配置中心的笔记后端和 AI 设置，修正后再继续归档。" : "", true);
  if (editable) populateSettingsForm(setup);
  for (const id of ["ov-check-result", "check-result", "check-ai-result"]) message(id);

  $("unlock-wrap").hidden = true;
  $("console").hidden = false;
  $("lock").hidden = setup.auth_mode === "local";

  renderIntegrations();
  if (!keepView) switchView("overview");
}

async function runSinkCheck(buttonId, resultId) {
  const btn = $(buttonId);
  btn.disabled = true;
  message(resultId, "正在检测连接…");
  const started = performance.now();
  try {
    await request("/setup/check", "POST");
    const ms = Math.max(1, Math.round(performance.now() - started));
    message(resultId, `连接正常（耗时 ${ms} ms）`);
    toast(currentSetup.route === "full" ? "PostgreSQL 连接正常" : "笔记后端连接正常", "success");
  } catch (error) {
    if (error.name !== "AbortError") {
      message(resultId, `连接检查未通过：${error.message}`, true);
      toast("后端连接检查未通过", "error");
    }
  } finally {
    btn.disabled = false;
  }
}

async function runAICheck(buttonId, resultId) {
  const btn = $(buttonId);
  btn.disabled = true;
  message(resultId, "正在向 AI 模型发送连通探测…");
  try {
    const res = await request("/setup/check-ai", "POST");
    message(resultId, `AI 接口可用 · 模型 ${res.model}（响应 ${res.latency_ms} ms）`);
    toast("AI 模型连通正常", "success");
  } catch (error) {
    if (error.name !== "AbortError") {
      message(resultId, `AI 连通性检查未通过：${error.message}`, true);
      toast("AI 连通性检查未通过", "error");
    }
  } finally {
    btn.disabled = false;
  }
}

/* ==========================================================================
   Integrations & Snippets
   ========================================================================== */

function buildSnippets() {
  const origin = window.location.origin;
  return {
    curl: `curl -X POST "${origin}/api/v1/ingest" \\\n  -H "Content-Type: application/json" \\\n  -H "X-Internal-Token: <YOUR_INTERNAL_API_TOKEN>" \\\n  -d '{"text": "今天在技术文章里看到的一段启发…"}'`,
    powershell: `$headers = @{ "X-Internal-Token" = "<YOUR_INTERNAL_API_TOKEN>" }\n$body = @{ text = "随手记录一条本地笔记" } | ConvertTo-Json\nInvoke-RestMethod -Method Post -Uri "${origin}/api/v1/ingest" -Headers $headers -ContentType "application/json" -Body $body`,
    json: JSON.stringify({text: "想收藏的摘录或链接"}, null, 2),
    query: `curl -X GET "${origin}/api/v1/jobs/<JOB_ID>" \\\n  -H "X-Internal-Token: <YOUR_INTERNAL_API_TOKEN>"`,
  };
}

function renderIntegrations() {
  const url = `${window.location.origin}/api/v1/ingest`;
  $("api-ingest-url").textContent = url;
  $("im-command").textContent = currentSetup?.route === "full"
    ? "docker compose -f deploy/compose.full.yml --profile im up -d astrbot agent-api agent-worker"
    : "docker compose --profile im up -d";
  const snippets = buildSnippets();
  $("snippet-code").textContent = snippets[activeSnippet] || snippets.curl;
  for (const tab of $$("[data-snippet]")) {
    tab.setAttribute("aria-selected", String(tab.dataset.snippet === activeSnippet));
  }
}

/* ==========================================================================
   Task Detail & Correction Dialog
   ========================================================================== */

function fieldPair(name, value, className = "") {
  return [el("dt", name), el("dd", value ?? "—", className)];
}

function documentCopyButton(documentId) {
  const path = documentId?.endsWith(".md");
  const button = el("button", path ? "复制路径" : "复制文档 ID", "btn btn-ghost btn-xs");
  button.type = "button";
  button.disabled = !documentId;
  button.addEventListener("click", () => copyText(documentId, path ? "已复制笔记相对路径" : "已复制文档 ID"));
  return button;
}

function syncMovePath() {
  const index = Number($("move-note-index").value);
  const selected = activeJobData?.documents?.find((note) => note.note_index === index);
  $("move-path").value = selected?.path || activeJobData?.document_path || "";
}

function renderDetail(job, noteIndex = 1) {
  activeJobData = job;
  $("detail-title").textContent = job.document_title || "任务详情";
  const badge = $("detail-badge");
  badge.textContent = STATE_LABELS[job.state] || job.state;
  badge.dataset.state = job.state;
  badge.hidden = false;
  $("detail-id-code").textContent = job.id;

  // Warning / Error Callouts
  const callouts = $("detail-callouts");
  callouts.replaceChildren();
  if (job.warning) {
    const w = el("p", `处理提示：${explain(job.warning)}`, "notice");
    w.dataset.warn = "true";
    callouts.append(w);
  }
  if (job.error) {
    const e = el("p", `失败原因：${explain(job.error)}`, "notice");
    e.dataset.error = "true";
    callouts.append(e);
  }
  if (job.control_error) {
    const c = el("p", `纠错错误：${explain(job.control_error)}`, "notice");
    c.dataset.error = "true";
    callouts.append(c);
  }
  callouts.hidden = callouts.children.length === 0;

  // Metadata Grid
  const docs = Array.isArray(job.documents) ? job.documents : [];
  const fields = [
    ...fieldPair("当前状态", STATE_LABELS[job.state] || job.state),
    ...fieldPair("收录时间", formatDateFull(job.created_at)),
    ...fieldPair("尝试次数", String(job.attempts ?? 0)),
    ...fieldPair("归档篇数", String(docs.length)),
  ];
  if (job.group_reason) {
    fields.push(...fieldPair("分组方式", GROUP_REASONS[job.group_reason] || job.group_reason));
  }
  if (job.image_count > 0 || job.has_audio) {
    const mediaParts = [];
    if (job.image_count > 0) mediaParts.push(`${job.image_count} 张图片`);
    if (job.has_audio) mediaParts.push("1 段语音");
    fields.push(...fieldPair("附件信息", mediaParts.join(" · ")));
  }
  $("detail-fields").replaceChildren(...fields);

  // Documents List
  $("documents").replaceChildren(...docs.map((note) => {
    const li = document.createElement("li");
    const head = el("div", "", "doc-item-head");
    const title = el("span", `${docs.length > 1 ? `[#${note.note_index}] ` : ""}${note.title || "未命名笔记"}`, "doc-item-title");
    head.append(title, documentCopyButton(note.document_id));
    const location = note.document_id?.endsWith(".md") ? note.document_id : (note.path ? "/" + note.path : note.document_id);
    li.append(head, el("span", location, "sub-path"));

    const tags = parseTags(note.tags);
    if (tags.length) {
      const tagBox = el("div", "", "tag-list");
      tagBox.append(...tags.map((t) => el("span", "#" + t, "tag")));
      li.append(tagBox);
    }
    return li;
  }));
  $("no-documents").hidden = docs.length > 0;

  // Correction Controls (Move / Split / Merge)
  const canCorrect = job.state === "succeeded" && Boolean(job.document_id);
  const corrBox = $("detail-corrections");
  corrBox.hidden = !canCorrect;

  if (canCorrect) {
    const sinkSupportsMove = currentSetup?.sink_supports_move !== false;
    $("move-form").hidden = !sinkSupportsMove;
    $("move-path").disabled = !sinkSupportsMove;
    $("move-submit").disabled = !sinkSupportsMove;
    $("move-hint").textContent = sinkSupportsMove
      ? "请选择或输入笔记库中已有的目录，例如 Tech/AI。"
      : `当前后端（${SINK_LABELS[currentSetup?.sink] || currentSetup?.sink}）暂不支持目录移动。`;

    const noteSelectWrap = $("move-note-select-wrap");
    const noteSelect = $("move-note-index");
    if (docs.length > 1) {
      noteSelect.replaceChildren(...docs.map((note) => {
        const opt = document.createElement("option");
        opt.value = String(note.note_index);
        opt.textContent = `#${note.note_index} ${note.title || "笔记"}`;
        return opt;
      }));
      noteSelect.value = String(noteIndex);
      noteSelectWrap.hidden = false;
    } else {
      noteSelect.replaceChildren();
      noteSelectWrap.hidden = true;
    }

    syncMovePath();
    const imageCount = Number(job.image_count || 0);
    const groupCount = Number(job.group_count || 1);
    const canSplit = job.can_regroup && groupCount < imageCount;
    const canMerge = job.can_regroup && groupCount > 1;
    $("btn-split").hidden = !canSplit;
    $("btn-merge").hidden = !canMerge;
    $("regroup-row").hidden = !(canSplit || canMerge);
    corrBox.hidden = !sinkSupportsMove && !(canSplit || canMerge);
  }

  $("retry").hidden = job.state !== "failed";
}

async function openJob(id, noteIndex = 1) {
  activeJob = id;
  message("detail-result");
  try {
    const job = await request("/api/v1/admin/jobs/" + encodeURIComponent(id));
    if (activeJob !== id) return;
    renderDetail(job, noteIndex);
    if (isPending(job)) schedulePolling();
    if (!$("detail").open) $("detail").showModal();
  } catch (error) {
    if (error.name !== "AbortError") message("notice", error.message, true);
  }
}

async function submitCorrection(payload, successLabel) {
  const id = activeJob;
  if (!id || isPending(activeJobData)) return;
  message("detail-result", "正在提交整理指令…");
  $("detail-corrections").inert = true;
  try {
    const result = await request(`/api/v1/admin/jobs/${encodeURIComponent(id)}/command`, "POST", payload);
    resumeReceipt(result);
    if (activeJob === id) {
      renderDetail({...activeJobData, state: result.state, control_error: null});
      message("detail-result", successLabel);
    }
    await refresh({silent: true});
  } catch (error) {
    if (activeJob === id && error.name !== "AbortError") message("detail-result", error.message, true);
  } finally {
    $("detail-corrections").inert = false;
  }
}

/* ==========================================================================
   Data Loading
   ========================================================================== */

async function loadTaxonomy() {
  if (!session || currentSetup?.route === "full") return;
  try {
    const data = await request("/api/v1/admin/taxonomy");
    taxonomy = {
      paths: Array.isArray(data.paths) ? data.paths : [],
      tags: Array.isArray(data.tags) ? data.tags : [],
    };
    populateFolderDatalist();
  } catch {
    /* optional endpoint */
  }
}

function renderPager(view, total, limit) {
  const offset = offsets[view];
  $(view + "-pager").hidden = total <= limit;
  $(view + "-prev").disabled = offset === 0;
  $(view + "-next").disabled = offset + limit >= total;
  $(view + "-page").textContent = `第 ${1 + Math.floor(offset / limit)} / ${Math.ceil(total / limit)} 页`;
}

function filterHistory(delay = 0) {
  clearTimeout(filterTimer);
  offsets[currentView] = 0;
  generation += 1;
  if (delay) filterTimer = setTimeout(() => refresh(), delay);
  else refresh();
}

function historyQuery() {
  if (currentView === "jobs") {
    return {view: "jobs", state: jobStateFilter, search: jobSearchQuery,
      sort: jobSort, limit: jobLimit, offset: offsets.jobs};
  }
  if (currentView === "notes") {
    return {view: "notes", folder: notesFolderFilter, tag: notesTagFilter,
      search: notesSearchQuery, limit: NOTES_LIMIT, offset: offsets.notes};
  }
  return {limit: 6};
}

async function refresh({silent = false} = {}) {
  if (!session) return false;
  clearTimeout(filterTimer);
  filterTimer = null;
  stopPolling();
  const latest = ++generation;
  const query = historyQuery();
  if (!silent) $("refresh").disabled = true;
  try {
    const data = await request("/api/v1/admin/history", "POST", query);
    if (latest !== generation) return false;
    if (query.offset && !data.items.length) {
      offsets[query.view] = Math.max(0, Math.ceil(data.total / query.limit) - 1) * query.limit;
      return refresh({silent});
    }
    message("notice");
    pageItems = data.items;
    counts = data.counts;
    updateStatsAndBadges();
    if (currentView === "jobs") renderJobsTable(data.total);
    else if (currentView === "notes") {
      folders = data.folders;
      tagsByCount = data.tags;
      $("notes-count").textContent = `${data.total} 篇笔记`;
      renderNotesView();
      renderPager("notes", data.total, NOTES_LIMIT);
    } else renderRecentFeed();
    populateFolderDatalist();
    const now = new Intl.DateTimeFormat("zh-CN", {timeStyle: "medium"}).format(new Date());
    $("last-sync").textContent = `更新于 ${now}`;
    await refreshPending();
    return true;
  } catch (error) {
    if (latest === generation && error.name !== "AbortError") {
      message("notice", `同步失败，${error.message}`, true);
    }
    return false;
  } finally {
    if (latest === generation) {
      $("refresh").disabled = false;
      schedulePolling();
    }
  }
}

/* ==========================================================================
   Event Wiring & Bootstrap
   ========================================================================== */

function initEvents() {
  // Unlock form
  $("toggle-token-visibility")?.addEventListener("click", () => {
    const input = $("token");
    input.type = input.type === "password" ? "text" : "password";
    input.focus();
  });

  $("unlock").addEventListener("submit", async (event) => {
    event.preventDefault();
    const btn = $("unlock").querySelector("button[type=submit]");
    const token = $("token").value.trim();
    if (!token || btn.disabled) return;
    btn.disabled = true;
    message("unlock-notice");
    session = {token, controller: new AbortController()};
    $("token").value = "";
    try {
      const setup = await request("/setup");
      applySetupState(setup);
      await Promise.all([refresh(), loadTaxonomy()]);
    } catch (error) {
      if (error.name !== "AbortError") {
        lock();
        message("unlock-notice", error.message, true);
      }
    } finally {
      btn.disabled = false;
    }
  });

  $("lock").addEventListener("click", lock);

  // Navigation & mobile drawer
  for (const btn of $$(".nav-item[data-view]")) {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  }
  for (const btn of $$("[data-goto]")) {
    btn.addEventListener("click", () => switchView(btn.dataset.goto));
  }
  $("jump-capture").addEventListener("click", () => {
    switchView("overview");
    setCaptureMode("text");
    $("quick-text").focus();
  });
  $("mobile-menu-btn").addEventListener("click", openMobileSidebar);
  $("sidebar-backdrop").addEventListener("click", closeMobileSidebar);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && $("sidebar").dataset.open === "true") {
      closeMobileSidebar();
      $("mobile-menu-btn").focus();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPolling();
    else if (session && autoPollEnabled) refresh({silent: true});
  });
  for (const view of ["jobs", "notes"]) {
    for (const direction of ["prev", "next"]) {
      $(view + "-" + direction).addEventListener("click", async () => {
        const step = view === "jobs" ? jobLimit : NOTES_LIMIT;
        const next = offsets[view] + (direction === "prev" ? -step : step);
        offsets[view] = Math.max(0, next);
        $(view + "-pager").inert = true;
        if (await refresh()) window.scrollTo(0, 0);
        $(view + "-pager").inert = false;
      });
    }
  }

  // Topbar sync controls
  $("refresh").addEventListener("click", () => {
    message("notice");
    refresh();
    loadTaxonomy();
  });

  $("auto-poll-toggle").addEventListener("click", () => {
    autoPollEnabled = !autoPollEnabled;
    $("auto-poll-toggle").setAttribute("aria-pressed", String(autoPollEnabled));
    if (autoPollEnabled) {
      refresh({silent: true});
      toast("已开启自动同步");
    } else {
      stopPolling();
      toast("已暂停自动同步");
    }
  });

  // Stat cards click-through
  for (const card of $$("[data-stat-filter]")) {
    card.addEventListener("click", () => {
      const filter = card.dataset.statFilter || "";
      $("job-search").value = jobSearchQuery = "";
      setJobStateFilter(filter);
      switchView("jobs");
    });
  }

  // Composer mode tabs
  for (const tab of $$("[data-capture-mode]")) {
    tab.addEventListener("click", () => setCaptureMode(tab.dataset.captureMode));
  }

  // Composer templates & text counter
  $("quick-text").addEventListener("input", updateTextCounter);
  for (const chip of $$("[data-template]")) {
    chip.addEventListener("click", () => {
      const tpl = CAPTURE_TEMPLATES[chip.dataset.template];
      if (!tpl) return;
      const box = $("quick-text");
      box.value = box.value.trim() ? `${box.value.trim()}\n\n${tpl}` : tpl;
      updateTextCounter();
      box.focus();
    });
  }

  // Paste screenshot directly into composer
  document.addEventListener("paste", (event) => {
    if (!session || submitting || $("detail").open || currentView !== "overview" || captureMode !== "text") return;
    const files = Array.from(event.clipboardData?.files || []).filter((f) => f.type.startsWith("image/"));
    if (files.length) {
      event.preventDefault();
      const count = addImageFiles(files);
      if (count) toast(`已从剪贴板添加 ${count} 张截图`, "success");
    }
  });

  // Image dropzone
  const imgZone = $("image-dropzone");
  const imgInput = $("quick-image");
  imgZone.addEventListener("click", () => imgInput.click());
  imgZone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      imgInput.click();
    }
  });
  imgInput.addEventListener("change", () => addImageFiles(imgInput.files));
  for (const evt of ["dragenter", "dragover"]) {
    imgZone.addEventListener(evt, (e) => {
      e.preventDefault();
      imgZone.dataset.dragover = "true";
    });
  }
  for (const evt of ["dragleave", "drop"]) {
    imgZone.addEventListener(evt, (e) => {
      e.preventDefault();
      imgZone.dataset.dragover = "false";
    });
  }
  imgZone.addEventListener("drop", (e) => addImageFiles(e.dataTransfer?.files));

  // Audio dropzone
  const audioZone = $("audio-dropzone");
  const audioInput = $("quick-audio");
  audioZone.addEventListener("click", () => audioInput.click());
  audioZone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      audioInput.click();
    }
  });
  audioInput.addEventListener("change", () => setAudioFile(audioInput.files?.[0]));
  for (const evt of ["dragenter", "dragover"]) {
    audioZone.addEventListener(evt, (e) => {
      e.preventDefault();
      audioZone.dataset.dragover = "true";
    });
  }
  for (const evt of ["dragleave", "drop"]) {
    audioZone.addEventListener(evt, (e) => {
      e.preventDefault();
      audioZone.dataset.dragover = "false";
    });
  }
  audioZone.addEventListener("drop", (e) => setAudioFile(e.dataTransfer?.files?.[0]));
  $("clear-audio").addEventListener("click", clearAudio);
  $("clear-composer").addEventListener("click", () => clearComposer(captureMode));
  $("quick-detail").addEventListener("click", () => {
    if (quickJob) openJob(quickJob.id);
  });

  // Ctrl/Cmd + Enter submission across composer inputs
  for (const id of ["quick-text", "quick-video-url", "quick-video-note", "quick-audio-note"]) {
    $(id).addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        $("quick-capture").requestSubmit();
      }
    });
  }

  // Composer submit
  $("quick-capture").addEventListener("submit", async (event) => {
    event.preventDefault();
    if ($("submit-capture").disabled || submitting) return;
    const mode = captureMode;
    const owner = session;
    submitting = true;
    $("quick-capture").inert = true;
    $("submit-capture").disabled = true;
    resetReceipt();
    message("quick-result", "正在提交收录…");
    try {
      const payload = {};
      if (mode === "text") {
        const text = $("quick-text").value.trim();
        const images = await Promise.all(selectedImages.map((item) => fileToBase64(item.file)));
        if (!text && !images.length) throw new Error("请填写文字内容或至少添加一张截图。");
        payload.text = text;
        payload.images = images;
      } else if (mode === "video") {
        const url = $("quick-video-url").value.trim();
        const text = $("quick-video-note").value.trim();
        if (!url) throw new Error("请粘贴有效的 B 站视频链接（bilibili.com/video/... 或 b23.tv/...）。");
        payload.url = url;
        payload.text = text;
      } else if (mode === "audio") {
        if (!selectedAudio) throw new Error("请先选择一个 WAV / Ogg / MP3 语音文件。");
        payload.audio = await fileToBase64(selectedAudio.file);
        payload.text = $("quick-audio-note").value.trim();
      }

      if (session !== owner) return;
      const result = await request("/api/v1/admin/capture", "POST", payload);
      clearComposer(mode);
      quickJob = {id: result.id, duplicate: result.duplicate};
      showReceipt(result);
      // Once the job is durable the composer is free for the next capture.
      refresh({silent: true});
    } catch (error) {
      if (error.name !== "AbortError") message("quick-result", error.message, true);
    } finally {
      submitting = false;
      $("quick-capture").inert = false;
      setCaptureMode(captureMode);
      if (currentView === "overview" && mode === captureMode && session === owner) {
        $(mode === "text" ? "quick-text" : mode === "video" ? "quick-video-url" : "audio-dropzone").focus();
      }
    }
  });

  // Queue filters & search
  function setJobStateFilter(state) {
    jobStateFilter = state;
    for (const pill of $$("[data-state-filter]")) {
      pill.setAttribute("aria-pressed", String(pill.dataset.stateFilter === state));
    }
    offsets.jobs = 0;
    if (currentView === "jobs") filterHistory();
  }

  for (const pill of $$("[data-state-filter]")) {
    pill.addEventListener("click", () => setJobStateFilter(pill.dataset.stateFilter || ""));
  }
  $("job-search").addEventListener("input", (e) => {
    jobSearchQuery = e.target.value;
    filterHistory(200);
  });
  $("job-sort").addEventListener("change", (e) => {
    jobSort = e.target.value;
    filterHistory();
  });
  $("job-limit").addEventListener("change", (e) => {
    jobLimit = Number(e.target.value) || 50;
    filterHistory();
  });
  $("reset-job-filters").addEventListener("click", () => {
    jobSearchQuery = "";
    $("job-search").value = "";
    setJobStateFilter("");
  });

  // Keyboard "/" focuses search on Jobs or Notes view
  document.addEventListener("keydown", (event) => {
    if (!session || $("detail").open || event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (currentView === "jobs") {
      event.preventDefault();
      $("job-search").focus();
    } else if (currentView === "notes") {
      event.preventDefault();
      $("notes-search").focus();
    }
  });

  // Batch retry failed jobs
  $("batch-retry").addEventListener("click", async () => {
    if ($("refresh").disabled || filterTimer) return;
    const failed = pageItems.filter((j) => j.state === "failed");
    if (!failed.length || !window.confirm(`重新处理本页的 ${failed.length} 项失败任务？将使用当前生效的配置。`)) return;
    const btn = $("batch-retry");
    btn.disabled = true;
    let okCount = 0;
    for (const job of failed) {
      try {
        resumeReceipt(await request(`/api/v1/admin/jobs/${encodeURIComponent(job.id)}/retry`, "POST"));
        okCount += 1;
      } catch (error) {
        if (error.name === "AbortError") break;
      }
    }
    btn.disabled = false;
    toast(`已重新排队 ${okCount} / ${failed.length} 项失败任务`, okCount > 0 ? "success" : "error");
    await refresh();
  });

  // Notes Explorer controls
  try {
    const savedLayout = localStorage.getItem(NOTES_LAYOUT_KEY);
    if (savedLayout === "list" || savedLayout === "grid") notesLayout = savedLayout;
  } catch { /* ignore */ }
  for (const btn of $$("[data-notes-layout]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.notesLayout === notesLayout));
    btn.addEventListener("click", () => {
      notesLayout = btn.dataset.notesLayout || "grid";
      try { localStorage.setItem(NOTES_LAYOUT_KEY, notesLayout); } catch { /* ignore */ }
      for (const b of $$("[data-notes-layout]")) {
        b.setAttribute("aria-pressed", String(b.dataset.notesLayout === notesLayout));
      }
      $("notes-grid").dataset.layout = notesLayout;
    });
  }
  $("notes-search").addEventListener("input", (e) => {
    notesSearchQuery = e.target.value;
    filterHistory(200);
  });
  $("refresh-taxonomy").addEventListener("click", async () => {
    const [updated] = await Promise.all([refresh({silent: true}), loadTaxonomy()]);
    if (updated) toast("归档列表已刷新", "success");
  });

  // Settings: Sink selector cards & AI presets
  for (const opt of $$("[data-sink-choice]")) {
    opt.addEventListener("click", () => selectSinkUI(opt.dataset.sinkChoice));
  }
  for (const chip of $$("[data-ai-preset]")) {
    chip.addEventListener("click", () => {
      const key = chip.dataset.aiPreset;
      highlightAIPreset(key);
      if (key === "custom") {
        $("setting-ai-url").focus();
        return;
      }
      const preset = AI_PRESETS[key];
      if (!preset) return;
      $("setting-ai-url").value = preset.url;
      $("setting-ai-model").value = preset.model;
      $("setting-ai-key").value = key === "ollama" ? "ollama" : "";
    });
  }
  $("setting-ai-url").addEventListener("input", () => {
    highlightAIPreset(detectAIPreset($("setting-ai-url").value));
  });
  $("reset-settings").addEventListener("click", () => {
    if (currentSetup) populateSettingsForm(currentSetup);
    message("settings-result", "已还原为当前生效的配置值。");
  });

  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const btn = event.currentTarget.querySelector("button[type=submit]");
    btn.disabled = true;
    message("settings-result", "正在保存配置…");
    try {
      const previous = currentSetup.settings;
      const sink = $("setting-sink").value;
      for (const [field, saved, configured] of [
        ["ai", previous.ai_base_url, previous.ai_api_key_configured],
        ["siyuan", previous.siyuan_base_url, previous.siyuan_api_token_configured],
        ["joplin", previous.joplin_base_url, previous.joplin_api_token_configured],
        ["memos", previous.memos_base_url, previous.memos_api_token_configured],
      ]) {
        if (field !== "ai" && field !== sink) continue;
        const url = $("setting-" + field + "-url").value.trim().replace(/\/+$/, "");
        const key = $("setting-" + field + (field === "ai" ? "-key" : "-token"));
        if (configured && url && url !== saved.replace(/\/+$/, "") && !key.value.trim()) {
          key.focus();
          throw new Error("服务地址已更改，请填写新地址对应的密钥。");
        }
      }
      await request("/setup/config", "POST", {
        note_sink: sink,
        ai_base_url: $("setting-ai-url").value.trim(),
        ai_api_key: $("setting-ai-key").value,
        ai_model: $("setting-ai-model").value.trim(),
        ...(sink === "markdown_vault" && {vault_path: $("setting-vault").value.trim()}),
        ...(sink === "siyuan" && {
          siyuan_base_url: $("setting-siyuan-url").value.trim(),
          siyuan_api_token: $("setting-siyuan-token").value,
          siyuan_default_notebook_id: $("setting-siyuan-notebook").value.trim(),
        }),
        ...(sink === "joplin" && {
          joplin_base_url: $("setting-joplin-url").value.trim(),
          joplin_api_token: $("setting-joplin-token").value,
          joplin_notebook_id: $("setting-joplin-notebook").value.trim(),
        }),
        ...(sink === "memos" && {
          memos_base_url: $("setting-memos-url").value.trim(),
          memos_api_token: $("setting-memos-token").value,
        }),
      });
      applySetupState(await request("/setup"), true);
      message("settings-result", "配置已保存并生效，后续新任务将使用最新配置。");
      toast("本机配置已保存", "success");
      loadTaxonomy();
    } catch (error) {
      if (error.name !== "AbortError") {
        message("settings-result", error.message, true);
      }
    } finally {
      btn.disabled = false;
    }
  });

  // Connectivity diagnostics
  $("check").addEventListener("click", () => runSinkCheck("check", "check-result"));
  $("ov-check-btn").addEventListener("click", () => runSinkCheck("ov-check-btn", "ov-check-result"));
  $("check-ai").addEventListener("click", () => runAICheck("check-ai", "check-ai-result"));
  $("ov-check-ai-btn").addEventListener("click", () => runAICheck("ov-check-ai-btn", "ov-check-result"));

  // Integrations snippet switcher & copy
  for (const tab of $$("[data-snippet]")) {
    tab.addEventListener("click", () => {
      activeSnippet = tab.dataset.snippet || "curl";
      renderIntegrations();
    });
  }
  $("copy-ingest-url").addEventListener("click", () => copyText($("api-ingest-url").textContent, "已复制接口地址"));
  $("copy-snippet").addEventListener("click", () => copyText($("snippet-code").textContent, "已复制代码示例"));

  // Detail dialog events
  $("close").addEventListener("click", () => $("detail").close());
  $("close-foot").addEventListener("click", () => $("detail").close());
  $("detail").addEventListener("close", () => {
    activeJob = null;
    activeJobData = null;
  });
  $("detail").addEventListener("click", (event) => {
    if (event.target === $("detail")) $("detail").close();
  });
  $("copy-detail-id").addEventListener("click", () => {
    if (activeJob) copyText(activeJob, "已复制任务 ID");
  });

  $("move-note-index").addEventListener("change", syncMovePath);
  $("move-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const path = $("move-path").value.trim().replace(/^\/+|\/+$/g, "");
    if (!path) {
      message("detail-result", "请输入目标目录路径，例如 Inbox 或 Tech/AI。", true);
      return;
    }
    const payload = {command: "move", path};
    if (!$("move-note-select-wrap").hidden) {
      payload.note_index = Number($("move-note-index").value) || 1;
    }
    $("move-submit").disabled = true;
    await submitCorrection(payload, `已提交移动到 /${path}`);
    $("move-submit").disabled = false;
  });

  $("btn-split").addEventListener("click", async () => {
    $("btn-split").disabled = true;
    await submitCorrection({command: "split"}, "已提交拆分为多篇指令");
    $("btn-split").disabled = false;
  });

  $("btn-merge").addEventListener("click", async () => {
    $("btn-merge").disabled = true;
    await submitCorrection({command: "merge"}, "已提交合并为一篇指令");
    $("btn-merge").disabled = false;
  });

  $("retry").addEventListener("click", async () => {
    const id = activeJob;
    if (!id) return;
    $("retry").disabled = true;
    message("detail-result");
    try {
      resumeReceipt(await request("/api/v1/admin/jobs/" + encodeURIComponent(id) + "/retry", "POST"));
      if (activeJob === id) {
        $("detail").close();
        toast("任务已重新排队", "success");
      }
      await refresh();
    } catch (error) {
      if (activeJob === id && error.name !== "AbortError") {
        message("detail-result", error.message, true);
      }
    } finally {
      $("retry").disabled = false;
    }
  });
}

async function bootstrapLocal() {
  try {
    const response = await fetch("/setup", {cache: "no-store", redirect: "error"});
    if (!response.ok) return;
    const setup = await response.json();
    if (setup.auth_mode === "local") {
      session = {token: "", controller: new AbortController()};
      applySetupState(setup);
      await Promise.all([refresh(), loadTaxonomy()]);
    }
  } catch {
    /* token mode keeps unlock screen */
  }
}

initTheme();
initEvents();
bootstrapLocal();

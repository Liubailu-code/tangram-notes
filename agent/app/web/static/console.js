"use strict";

const $ = (id) => document.getElementById(id);
const THEME_KEY = "tangram-console-theme";
const labels = {queued: "排队中", running: "处理中", succeeded: "已归档", failed: "失败"};
const reasons = {
  semantic_split: "按主题自动拆分", merged_capture: "合并归档",
  manual_split: "手动拆分", manual_merge: "手动合并",
  "structured organizer": "结构化整理",
};
let session = null;
let activeJob = null;
let generation = 0;
let currentSetup = null;

function readSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "dark" || saved === "light" ? saved : null;
  } catch {
    return null;
  }
}

function saveTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* ignore restricted storage */
  }
}

function systemTheme() {
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.dataset.theme = theme;
  const toggle = $("theme-toggle");
  if (toggle) {
    const label = isDark ? "切换到浅色模式" : "切换到深色模式";
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  }
}

function initTheme() {
  applyTheme(readSavedTheme() || systemTheme());
  const toggle = $("theme-toggle");
  if (toggle) {
    toggle.addEventListener("click", () => {
      const next = document.documentElement.classList.contains("dark") ? "light" : "dark";
      saveTheme(next);
      applyTheme(next);
    });
  }
  if (window.matchMedia) {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event) => {
      if (!readSavedTheme()) applyTheme(event.matches ? "dark" : "light");
    };
    if (typeof media.addEventListener === "function") media.addEventListener("change", onChange);
  }
}

function message(id, value = "", error = false) {
  const element = $(id);
  element.textContent = value;
  element.dataset.error = String(error);
  element.hidden = !value;
}

function lock() {
  if (currentSetup?.auth_mode === "local") return;
  session?.controller.abort();
  session = null;
  activeJob = null;
  if ($("detail").open) $("detail").close();
  for (const id of ["results", "detail-fields", "documents"]) $(id).replaceChildren();
  for (const id of ["route", "setup-route", "sink", "vault-path", "ai-status", "callback-status", "target", "detail-title", "count"]) $(id).textContent = "";
  for (const id of ["notice", "quick-result", "detail-result", "check-result"]) message(id);
  $("quick-text").value = "";
  $("quick-image").value = "";
  $("console").hidden = $("lock").hidden = $("route").hidden = true;
  $("unlock").hidden = false;
  if ($("unlock-wrap")) $("unlock-wrap").hidden = false;
  $("token").value = "";
  $("token").focus();
}

async function request(path, method = "GET", body = null) {
  const current = session;
  const result = await fetch(path, {
    method, signal: current.controller.signal, cache: "no-store", redirect: "error",
    headers: {"X-Internal-Token": current.token, ...(body ? {"Content-Type": "application/json"} : {})},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (session !== current) throw new DOMException("Session closed", "AbortError");
  if (result.status === 401 || result.status === 403) {
    lock();
    message("notice", "令牌无效，请检查个人访问令牌。", true);
    throw new DOMException("Session closed", "AbortError");
  }
  if (!result.ok) {
    if (result.status === 409) throw new Error("任务状态已变化，当前不能重试。");
    throw new Error("请求未完成，请稍后重试。");
  }
  return result.json();
}

async function imageBase64(file) {
  if (!file) return "";
  if (file.size > 5 * 1024 * 1024) throw new Error("截图不能超过 5 MiB。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

async function watchQuick(id) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const job = await request("/api/v1/admin/jobs/" + encodeURIComponent(id));
    message("quick-result", `状态：${labels[job.state] || job.state}` +
      (job.document_path ? `，路径：/${job.document_path}` : ""));
    if (["succeeded", "failed"].includes(job.state)) {
      if (job.error) message("quick-result", `处理失败：${job.error}`, true);
      await refresh();
      return;
    }
  }
  message("quick-result", "任务仍在处理中，可在任务列表查看。", false);
}

function showDate(value) {
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return value && Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("zh-CN", {dateStyle: "short", timeStyle: "short"}).format(date)
    : "—";
}

function node(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function renderList(items) {
  const rows = items.map((job) => {
    const row = document.createElement("tr");
    const title = node("button", job.document_title || "未命名收录", "job");
    title.type = "button";
    title.addEventListener("click", () => openJob(job.id));
    const identity = row.insertCell();
    identity.append(title, node("span", job.document_path ? "/" + job.document_path : job.id, "sub"));
    const badge = node("span", labels[job.state] || job.state, "badge");
    badge.dataset.state = job.state;
    row.insertCell().append(badge);
    const time = row.insertCell();
    time.className = "time secondary";
    time.textContent = showDate(job.created_at);
    return row;
  });
  $("results").replaceChildren(...rows);
  $("empty").hidden = rows.length !== 0;
  $("count").textContent = rows.length + " 项任务";
}

async function refresh() {
  const latest = ++generation;
  const state = $("state").value;
  $("refresh").disabled = true;
  try {
    const {items} = await request("/dashboard?limit=50" + (state ? "&state=" + encodeURIComponent(state) : ""));
    if (latest === generation) renderList(items);
  } catch (error) {
    if (latest === generation && error.name !== "AbortError") message("notice", error.message, true);
  } finally {
    if (latest === generation) $("refresh").disabled = false;
  }
}

function field(name, value, className) {
  return [node("dt", name), node("dd", value ?? "—", className)];
}

function renderDetail(job) {
  $("detail-title").textContent = job.document_title || "任务详情";
  const fields = [
    ...field("状态", labels[job.state] || job.state),
    ...field("收录时间", showDate(job.created_at)),
    ...field("任务 ID", job.id, "mono"),
    ...field("尝试次数", job.attempts),
  ];
  if (job.group_reason) fields.push(...field("分组结果", reasons[job.group_reason] || job.group_reason));
  if (job.warning) fields.push(...field("处理提示", job.warning));
  if (job.error) fields.push(...field("失败原因", job.error));
  if (job.control_error) fields.push(...field("纠错错误", job.control_error));
  $("detail-fields").replaceChildren(...fields);
  $("documents").replaceChildren(...job.documents.map((note) => {
    const item = node("li", note.title || "未命名笔记");
    item.append(node("span", note.path ? "/" + note.path : note.document_id, "sub"));
    if (note.tags.length) {
      const tags = document.createElement("div");
      tags.className = "tag-list";
      tags.append(...note.tags.map((tag) => node("span", tag, "tag")));
      item.append(tags);
    }
    return item;
  }));
  $("no-documents").hidden = job.documents.length !== 0;
  const canRetry = job.state === "failed";
  $("retry").hidden = !canRetry;
  if ($("retry").parentElement) $("retry").parentElement.hidden = !canRetry;
}

async function openJob(id) {
  activeJob = id;
  message("detail-result");
  try {
    const job = await request("/api/v1/admin/jobs/" + encodeURIComponent(id));
    if (activeJob !== id) return;
    renderDetail(job);
    if (!$("detail").open) $("detail").showModal();
  } catch (error) {
    if (error.name !== "AbortError") message("notice", error.message, true);
  }
}

function view(setup) {
  $("jobs").hidden = setup;
  $("setup").hidden = !setup;
  $("jobs-tab").setAttribute("aria-pressed", String(!setup));
  $("setup-tab").setAttribute("aria-pressed", String(setup));
}

function showConsole(setup, keepView = false) {
  currentSetup = setup;
  $("route").textContent = $("setup-route").textContent = setup.route === "full" ? "Full" : "Lite";
  $("sink").textContent = {markdown_vault: "Markdown Vault", siyuan: "思源笔记", joplin: "Joplin", memos: "Memos"}[setup.sink] || setup.sink;
  $("vault-path").textContent = setup.vault_path || "由远端笔记后端管理";
  $("ai-status").textContent = setup.ai_enabled ? "已启用" : "未启用（仍可无 AI 归档）";
  $("callback-status").textContent = setup.callback_ready ? "已配置" : "未配置（仅控制台可用）";
  $("target").textContent = setup.check_target === "postgres" ? "PostgreSQL" : "笔记后端";
  const values = setup.settings || {};
  $("setting-sink").value = values.note_sink || setup.sink || "markdown_vault";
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
  $("unlock").hidden = true;
  if ($("unlock-wrap")) $("unlock-wrap").hidden = true;
  $("console").hidden = $("route").hidden = false;
  $("lock").hidden = setup.auth_mode === "local";
  $("settings-form").hidden = setup.route === "full";
  if (!keepView) view(false);
}

initTheme();

$("unlock").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("unlock").querySelector("button");
  const token = $("token").value.trim();
  if (!token || button.disabled) return;
  button.disabled = true;
  message("notice");
  session = {token, controller: new AbortController()};
  $("token").value = "";
  try {
    const setup = await request("/setup");
    showConsole(setup);
    $("state").value = "";
    await refresh();
  } catch (error) {
    if (error.name !== "AbortError") {
      lock();
      message("notice", error.message, true);
    }
  } finally { button.disabled = false; }
});

$("lock").addEventListener("click", lock);
$("state").addEventListener("change", refresh);
$("refresh").addEventListener("click", () => { message("notice"); refresh(); });
$("jobs-tab").addEventListener("click", () => view(false));
$("setup-tab").addEventListener("click", () => view(true));
$("close").addEventListener("click", () => $("detail").close());
$("detail").addEventListener("close", () => { activeJob = null; });
$("detail").addEventListener("click", (event) => {
  if (event.target === $("detail")) $("detail").close();
});

$("quick-text").addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    $("quick-capture").requestSubmit();
  }
});

$("quick-capture").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type=submit]");
  if (button.disabled) return;
  button.disabled = true;
  message("quick-result", "正在提交…");
  try {
    const image = await imageBase64($("quick-image").files[0]);
    const text = $("quick-text").value.trim();
    if (!text && !image) throw new Error("请填写文字或选择截图。");
    const result = await request("/api/v1/admin/capture", "POST", {text, images: image ? [image] : []});
    $("quick-text").value = "";
    $("quick-image").value = "";
    message("quick-result", `已提交：${result.id}，正在处理…`);
    await refresh();
    await watchQuick(result.id);
  } catch (error) {
    if (error.name !== "AbortError") message("quick-result", error.message, true);
  } finally { button.disabled = false; }
});

$("check").addEventListener("click", async () => {
  $("check").disabled = true;
  message("check-result", "正在检查…");
  try {
    await request("/setup/check", "POST");
    message("check-result", "连接正常");
  } catch (error) {
    if (error.name !== "AbortError") message("check-result", "连接检查未通过", true);
  } finally { $("check").disabled = false; }
});

$("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  message("settings-result", "正在保存…");
  try {
    const result = await request("/setup/config", "POST", {
      note_sink: $("setting-sink").value,
      vault_path: $("setting-vault").value.trim(),
      ai_base_url: $("setting-ai-url").value.trim(),
      ai_api_key: $("setting-ai-key").value,
      ai_model: $("setting-ai-model").value.trim(),
      siyuan_base_url: $("setting-siyuan-url").value.trim(),
      siyuan_api_token: $("setting-siyuan-token").value,
      siyuan_default_notebook_id: $("setting-siyuan-notebook").value.trim(),
      joplin_base_url: $("setting-joplin-url").value.trim(),
      joplin_api_token: $("setting-joplin-token").value,
      joplin_notebook_id: $("setting-joplin-notebook").value.trim(),
      memos_base_url: $("setting-memos-url").value.trim(),
      memos_api_token: $("setting-memos-token").value,
    });
    showConsole({route: "lite", auth_mode: currentSetup?.auth_mode || "local", sink: result.settings.note_sink,
      vault_path: result.settings.vault_path, ai_enabled: Boolean(result.settings.ai_base_url),
      callback_ready: Boolean(currentSetup?.callback_ready), check_target: "sink", settings: result.settings}, true);
    message("settings-result", "配置已保存，后续任务会使用新设置。");
  } catch (error) {
    if (error.name !== "AbortError") message("settings-result", error.message, true);
  } finally { button.disabled = false; }
});

async function bootstrapLocal() {
  try {
    const response = await fetch("/setup", {cache: "no-store", redirect: "error"});
    if (!response.ok) return;
    const setup = await response.json();
    if (setup.auth_mode === "local") {
      session = {token: "", controller: new AbortController()};
      showConsole(setup);
      await refresh();
    }
  } catch { /* token mode keeps the unlock form */ }
}

bootstrapLocal();

$("retry").addEventListener("click", async () => {
  const id = activeJob;
  if (!id) return;
  $("retry").disabled = true;
  message("detail-result");
  try {
    await request("/api/v1/admin/jobs/" + encodeURIComponent(id) + "/retry", "POST");
    if (activeJob === id) {
      $("detail").close();
      message("notice", "任务已重新排队。");
    }
    await refresh();
  } catch (error) {
    if (activeJob === id && error.name !== "AbortError") message("detail-result", error.message, true);
  } finally { $("retry").disabled = false; }
});

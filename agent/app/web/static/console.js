"use strict";

const $ = (id) => document.getElementById(id);
const labels = {queued: "排队中", running: "处理中", succeeded: "已归档", failed: "失败"};
const reasons = {
  semantic_split: "按主题自动拆分", merged_capture: "合并归档",
  manual_split: "手动拆分", manual_merge: "手动合并",
  "structured organizer": "结构化整理",
};
let session = null;
let activeJob = null;
let generation = 0;

function message(id, value = "", error = false) {
  const element = $(id);
  element.textContent = value;
  element.dataset.error = String(error);
  element.hidden = !value;
}

function lock() {
  session?.controller.abort();
  session = null;
  activeJob = null;
  if ($("detail").open) $("detail").close();
  for (const id of ["results", "detail-fields", "documents"]) $(id).replaceChildren();
  for (const id of ["route", "setup-route", "sink", "target", "detail-title", "count"]) $(id).textContent = "";
  for (const id of ["notice", "detail-result", "check-result"]) message(id);
  $("console").hidden = $("lock").hidden = $("route").hidden = true;
  $("unlock").hidden = false;
  $("token").value = "";
  $("token").focus();
}

async function request(path, method = "GET") {
  const current = session;
  const result = await fetch(path, {
    method, signal: current.controller.signal, cache: "no-store", redirect: "error",
    headers: {"X-Internal-Token": current.token},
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

function field(name, value) {
  return [node("dt", name), node("dd", value ?? "—")];
}

function renderDetail(job) {
  $("detail-title").textContent = job.document_title || "任务详情";
  const fields = [
    ...field("状态", labels[job.state] || job.state),
    ...field("收录时间", showDate(job.created_at)),
    ...field("任务 ID", job.id),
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
    if (note.tags.length) item.append(node("span", note.tags.join("、"), "sub"));
    return item;
  }));
  $("no-documents").hidden = job.documents.length !== 0;
  $("retry").hidden = job.state !== "failed";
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
    $("route").textContent = $("setup-route").textContent = setup.route === "full" ? "Full" : "Lite";
    $("sink").textContent = {markdown_vault: "Markdown Vault", siyuan: "思源笔记"}[setup.sink] || setup.sink;
    $("target").textContent = setup.check_target === "postgres" ? "PostgreSQL" : "笔记后端";
    $("unlock").hidden = true;
    $("console").hidden = $("route").hidden = $("lock").hidden = false;
    $("state").value = "";
    view(false);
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

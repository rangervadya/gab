"use strict";
const $ = id => document.getElementById(id);
const view = $("view");
const editor = $("editor");
const form = $("entry");
const sections = {
  overview: {title: "Обзор", action: "+ Новая задача"},
  tasks: {title: "Задачи", action: "+ Новая задача", states: {todo: "К выполнению", doing: "В работе", done: "Готово"}},
  plans: {title: "Планы", action: "+ Новый план", states: {planned: "Запланировано", active: "В процессе", done: "Завершено"}},
  team: {title: "Команда", action: "+ Сотрудник", states: {active: "Работает", away: "Отсутствует", inactive: "Неактивен"}},
  finance: {title: "Финансы", action: "+ Операция", states: {income: "Приход", expense: "Расход", budget: "Бюджет"}},
};
const money = new Intl.NumberFormat("ru-RU", {style: "currency", currency: "RUB"});
const displayDate = value => new Date(value + "T12:00:00").toLocaleDateString("ru-RU");
const today = new Date();
$("today").textContent = today.toLocaleDateString("ru-RU", {weekday: "long", day: "numeric", month: "long"});
const month = String(today.getFullYear()) + "-" + String(today.getMonth() + 1).padStart(2, "0");
let records = [];
let user = null;
let assignees = [];
let latestNotice = [];
let reports = null;
let reportError = false;
const movingTasks = new Set();
let editing = null;
let editingCategory = "tasks";
let loading = true;
let saving = false;

function el(parent, tag, text = "", className) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  parent.append(item);
  return item;
}

function section() {
  const name = location.hash.slice(1);
  if (!Object.prototype.hasOwnProperty.call(sections, name)) return "overview";
  if (user?.role === "developer" && (name === "team" || name === "finance")) return "overview";
  return name;
}

async function api(path = "", options) {
  const response = await fetch("/api/company-panel" + path, options);
  if (response.status === 401) {
    location.replace("/workspace/login");
    throw new Error("Сессия истекла.");
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    throw new Error(typeof data?.detail === "string" ? data.detail : "Не удалось выполнить запрос.");
  }
  return data;
}

function showRecords(parent, items) {
  if (!items.length) el(parent, "p", "Пока нет записей", "empty");
  for (const row of items) {
    const {title, status, due, owner, amount, description} = row.data;
    const financial = row.category === "finance" && user?.role === "director";
    const container = financial ? el(parent, "div", "", "finance-operation") : parent;
    const card = el(container, "button", "", "record");
    card.type = "button";
    el(card, "strong", title);
    const meta = [sections[row.category].states[status], owner, due && displayDate(due),
      amount != null && money.format((status === "expense" ? -amount : amount) / 100)].filter(Boolean);
    el(card, "span", meta.join(" · "), "meta");
    if (row.data.photo_ids?.length) el(card, "span", "Фото: " + row.data.photo_ids.length, "meta");
    if (description) el(card, "span", description.slice(0, 130) + (description.length > 130 ? "…" : ""), "detail");
    card.onclick = () => openEditor(row.category, row);
    if (financial) {
      const remove = el(container, "button", "Удалить", "finance-remove");
      remove.type = "button";
      remove.setAttribute("aria-label", "Удалить операцию: " + title);
      remove.onclick = () => removeFinance(row, remove);
    }
  }
}

const financeRemoving = new Set();

async function removeFinance(row, button, fromEditor = false) {
  if (user?.role !== "director" || row.category !== "finance" || saving || financeRemoving.has(row.id)) return;
  if (!window.confirm("Удалить операцию «" + row.data.title + "» из финансов?")) return;
  financeRemoving.add(row.id);
  if (fromEditor) saving = true;
  button.disabled = true;
  try {
    await api("/finance/" + row.id + "/" + row.version, {method: "DELETE"});
    records = records.filter(record => record.id !== row.id);
    if (fromEditor) {
      saving = false;
      closeEditor();
    }
    $("message").textContent = "Операция удалена.";
    render();
  } catch (error) {
    $(fromEditor ? "form-message" : "message").textContent = error.message;
  } finally {
    financeRemoving.delete(row.id);
    if (fromEditor) saving = false;
    button.disabled = false;
  }
}

function teamReport(tasks) {
  const panel = el(view, "section", "", "today-panel");
  const heading = el(panel, "div", "", "section-head");
  el(heading, "h2", "Команда сегодня");
  el(heading, "span", "Московское время", "meta");

  const staff = new Map();
  function person(name) {
    const key = name.trim().replace(/\s+/g, " ").toLocaleLowerCase("ru-RU");
    if (!staff.has(key)) staff.set(key, {name: name.trim() || "Без ответственного", done: 0, doing: 0, overdue: 0});
    return staff.get(key);
  }

  for (const row of records) {
    if (row.category === "team" && row.data.status !== "inactive") person(row.data.title);
  }
  const clock = new Intl.DateTimeFormat("en-CA", {year: "numeric", month: "2-digit", day: "2-digit",
    timeZone: "Europe/Moscow"}).formatToParts(new Date());
  const parts = Object.fromEntries(clock.map(part => [part.type, part.value]));
  const todayKey = [parts.year, parts.month, parts.day].join("-");

  for (const row of tasks) {
    if (row.data.status === "done") continue;
    const developer = person(row.data.owner || "");
    if (row.data.status === "doing") developer.doing++;
    if (row.data.due && row.data.due < todayKey) developer.overdue++;
  }
  for (const row of reports || []) person(row.owner || "").done += row.total;

  if (reportError) el(panel, "p", "Не удалось загрузить закрытые задачи. Обновите страницу.", "empty");
  else if (!reports) el(panel, "p", "Загружаем сводку…", "empty");
  if (!staff.size) el(panel, "p", "Добавьте сотрудников или назначьте ответственного за задачу.", "empty");
  const cards = el(panel, "div", "", "today-grid");
  for (const item of staff.values()) {
    const card = el(cards, "article", "", "today-card");
    el(card, "h3", item.name);
    const numbers = el(card, "dl", "", "today-counts");
    for (const [label, value] of [["Готово", reports ? item.done : "—"], ["В работе", item.doing], ["Просрочено", item.overdue]]) {
      const field = el(numbers, "div");
      el(field, "dt", label);
      el(field, "dd", value);
    }
    if (!reports || item.name === "Без ответственного") continue;
    const note = item.done >= 3 ? "Колонка «Готово» просит передышку."
      : item.done === 2 ? "Дубль! Колонка «Готово» пополнилась."
      : item.done === 1 ? "Разминка удалась: первая задача закрыта."
      : "Колонка «Готово» ждёт первую карточку.";
    el(card, "p", note, "today-note");
  }
}

async function refreshReport() {
  reportError = false;
  try {
    reports = await api("/today");
  } catch {
    reports = null;
    reportError = true;
  }
  render();
}

async function moveTask(row, status) {
  if (row.data.status === status || movingTasks.has(row.id)) return;
  movingTasks.add(row.id);
  render();
  try {
    const updated = await api("/tasks/" + row.id, {
      method: "PUT", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({...row.data, status, version: row.version}),
    });
    records = records.map(item => item.id === row.id ? updated : item);
    $("message").textContent = "Задача перенесена в «" + sections.tasks.states[status] + "».";
    await refreshReport();
    refreshNotifications();
  } catch (error) {
    $("message").textContent = error.message;
  } finally {
    movingTasks.delete(row.id);
    render();
  }
}

function showBoard(tasks) {
  const board = el(view, "div", "", "board");
  let dragged = null;
  let highlighted = null;
  function highlight(column) {
    if (highlighted === column) return;
    if (highlighted) highlighted.classList.remove("task-drop-active");
    highlighted = column;
    if (column) column.classList.add("task-drop-active");
  }
  for (const [status, label] of Object.entries(sections.tasks.states)) {
    const items = tasks.filter(row => row.data.status === status);
    const column = el(board, "section", "", "column");
    column.ondragover = event => {
      if (!dragged || dragged.data.status === status) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      highlight(column);
    };
    column.ondragleave = event => {
      if (highlighted === column && !column.contains(event.relatedTarget)) highlight(null);
    };
    column.ondrop = event => {
      if (!dragged || dragged.data.status === status) return;
      event.preventDefault();
      const row = dragged;
      dragged = null;
      highlight(null);
      moveTask(row, status);
    };
    const title = el(column, "h3", label);
    el(title, "span", items.length);
    if (!items.length) showRecords(column, items);
    for (const row of items) {
      const block = el(column, "div", "", "board-task");
      showRecords(block, [row]);
      const card = block.querySelector(".record");
      if (!movingTasks.has(row.id)) {
        card.draggable = true;
        card.ondragstart = event => {
          dragged = row;
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", "company-task");
          card.classList.add("task-dragging");
        };
        card.ondragend = () => {
          dragged = null;
          highlight(null);
          card.classList.remove("task-dragging");
        };
      }
      if (status !== "done") {
        const finish = el(block, "button", "✓ Готово", "finish-task");
        finish.type = "button";
        finish.setAttribute("aria-label", "Закрыть задачу: " + row.data.title);
        finish.disabled = movingTasks.has(row.id);
        finish.onclick = () => moveTask(row, "done");
      }
    }
  }
}

function showMetrics() {
  const operations = records.filter(row => row.category === "finance" && row.data.due?.startsWith(month));
  const sum = status => operations.filter(row => row.data.status === status).reduce((total, row) => total + row.data.amount, 0);
  const budget = operations.filter(row => row.data.status === "budget")
    .sort((a, b) => b.data.due.localeCompare(a.data.due))[0];
  const items = [
    ["Бюджет в этом месяце", budget ? money.format(budget.data.amount / 100) : "—", "#finance"],
    ["Задачи в работе", records.filter(r => r.category === "tasks" && r.data.status === "doing").length, "#tasks"],
    ["Приход в этом месяце", money.format(sum("income") / 100), "#finance"],
    ["Расход в этом месяце", money.format(sum("expense") / 100), "#finance"],
    ["Сотрудники в работе", records.filter(r => r.category === "team" && r.data.status === "active").length, "#team"],
  ];
  const metrics = el(view, "div", "", "metrics");
  for (const [label, value, link] of items) {
    const tile = el(metrics, "a", "", "metric");
    tile.href = link;
    el(tile, "span", label, "meta");
    el(tile, "strong", value);
  }
}

function render() {
  const current = section();
  $("page-title").textContent = sections[current].title;
  $("new").textContent = sections[current].action;
  $("new").disabled = loading;
  $("new").hidden = user?.role === "developer" && current === "plans";
  for (const link of $("navigation").querySelectorAll("a")) {
    if (link.hash === "#" + current) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  financeCharts.destroy();
  view.replaceChildren();
  if (loading) return;
  if (user?.role === "director" && current === "overview") showMetrics();
  if (user?.role === "director" && current === "finance") {
    financeCharts.render(view, records, (container, month) => {
      const area = el(container, "section", "", "list");
      el(area, "h3", "Операции за месяц");
      showRecords(area, records.filter(row => row.category === "finance" && row.data.due?.startsWith(month + "-")));
    });
    return;
  }
  if (current === "overview" || current === "tasks") {
    teamReport(records.filter(row => row.category === "tasks"));
    if (current === "overview") {
      const header = el(view, "div", "", "section-head");
      el(header, "h2", "Доска задач");
      el(header, "a", "Все задачи").href = "#tasks";
    }
    showBoard(records.filter(row => row.category === "tasks"));
  } else {
    showRecords(el(view, "section", "", "list"), records.filter(row => row.category === current));
  }
}

function openEditor(category, row = null) {
  editing = row;
  editingCategory = category;
  form.reset();
  $("form-message").textContent = "";
  $("editor-title").textContent = row ? "Редактирование" : sections[category].action.slice(2);
  const own = user?.role === "developer";
  const planOnly = own && category === "plans";
  $("archive").hidden = !row || planOnly;
  $("archive").textContent = category === "finance" ? "Удалить операцию" : "Убрать из списка";
  const fields = form.elements;
  const data = row?.data || {};
  fields.status.replaceChildren();
  for (const [value, label] of Object.entries(sections[category].states)) {
    el(fields.status, "option", label).value = value;
  }
  if (data.status) fields.status.value = data.status;
  fields.title.value = data.title || "";
  $("title-label").firstChild.nodeValue = category === "team" ? "Имя сотрудника" : "Название";
  fields.owner.value = data.owner || (own ? user.display_name : "");
  for (const name of ["title", "owner", "due", "description"]) fields[name].readOnly = planOnly;
  fields.owner.readOnly = own;
  $("owner-label").hidden = category === "tasks";
  $("assignee-label").hidden = category !== "tasks";
  const createAccount = category === "team" && !row && user?.role === "director";
  $("team-account-fields").hidden = !createAccount;
  fields.employee_login.disabled = !createAccount;
  fields.employee_password.disabled = !createAccount;
  const selection = fields.assignee;
  selection.replaceChildren();
  const originalOwner = data.owner || (own ? user.display_name : "");
  el(selection, "option", originalOwner || "Не назначен").value = "";
  for (const person of assignees) el(selection, "option", person.display_name).value = person.username;

  $("task-photo-label").hidden = category !== "tasks" || !!row;
  const photoList = $("task-photo-list");
  photoList.replaceChildren();
  photoList.hidden = category !== "tasks" || !data.photo_ids?.length;
  for (const id of data.photo_ids || []) {
    const url = "/api/company-panel/tasks/" + row.id + "/photos/" + id;
    const link = el(photoList, "a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const image = el(link, "img");
    image.src = url;
    image.alt = "Фото к задаче";
    image.loading = "lazy";
  }
  fields.due.value = data.due || "";
  fields.description.value = data.description || "";
  fields.amount.value = data.amount == null ? "" : (data.amount / 100).toFixed(2);
  $("amount-label").hidden = category !== "finance";
  fields.amount.required = category === "finance";
  fields.due.required = category === "finance";
  $("due-label").firstChild.nodeValue = category === "finance" ? "Дата операции" : "Срок";
  $("due-label").hidden = category === "team";
  $("owner-label").firstChild.nodeValue = category === "team" ? "Должность" : "Ответственный";
  if (editor.showModal) editor.showModal();
  else editor.setAttribute("open", "");
  fields.title.focus();
}

function closeEditor() {
  if (saving) return;
  if (editor.close) editor.close();
  else editor.removeAttribute("open");
}

async function applyChange(action, changeRecords) {
  if (saving) return;
  saving = true;
  const buttons = Array.from(form.querySelectorAll("button"));
  buttons.forEach(button => { button.disabled = true; });
  try {
    const result = await action();
    changeRecords(result);
    saving = false;
    closeEditor();
    form.elements.employee_password.value = "";
    if (result?.credentials) showNewAccount(result.credentials);
    $("message").textContent = user.role === "developer" && result?.category === "tasks" &&
      personKey(result.data.owner) !== personKey(user.display_name) ? "Задача передана другому исполнителю." : "Сохранено.";
    await refreshReport();
    refreshNotifications();
  } catch (error) {
    $("form-message").textContent = error.message;
  } finally {
    saving = false;
    buttons.forEach(button => { button.disabled = false; });
  }
}

const newAccount = $("new-account");
function clearCredentials() {
  $("generated-login").value = "";
  $("generated-password").value = "";
  $("copy-account-message").textContent = "";
}
function showNewAccount(credentials) {
  $("generated-login").value = credentials.username;
  $("generated-password").value = credentials.password;
  if (newAccount.showModal) newAccount.showModal();
  else newAccount.setAttribute("open", "");
}
$("new-account-close").onclick = () => {
  if (newAccount.close) newAccount.close();
  else newAccount.removeAttribute("open");
  clearCredentials();
};
newAccount.addEventListener("close", clearCredentials);
$("copy-new-account").onclick = async () => {
  const login = $("generated-login").value;
  const password = $("generated-password").value;
  try {
    await navigator.clipboard.writeText(`Логин: ${login}\nПароль: ${password}`);
    if (newAccount.open) $("copy-account-message").textContent = "Данные скопированы.";
  } catch {
    if (newAccount.open) $("copy-account-message").textContent = "Выделите и скопируйте данные вручную.";
  }
};

const personKey = value => (value || "").trim().replace(/\s+/g, " ").toLocaleLowerCase("ru-RU");
function readPhoto(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",", 2)[1]);
    reader.onerror = () => reject(new Error("Не удалось прочитать фото."));
    reader.readAsDataURL(file);
  });
}

form.onsubmit = event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  let amount = null;
  if (editingCategory === "finance") {
    const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(values.amount.trim());
    if (!match) {
      $("form-message").textContent = "Введите сумму, например 1250,50.";
      return;
    }
    amount = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  }
  const suffix = editing ? "/" + editing.id : "";
  const files = editingCategory === "tasks" && !editing ? Array.from($("task-photos").files) : [];
  if (files.length > 3 || files.some(file => file.size > 2000000)) {
    $("form-message").textContent = "Можно прикрепить до 3 фотографий, каждая до 2 МБ.";
    return;
  }
  applyChange(async () => api("/" + editingCategory + suffix, {
    method: editing ? "PUT" : "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({...values, due: values.due || null, amount, version: editing?.version,
      photos: await Promise.all(files.map(readPhoto))}),
  }), row => {
    const {credentials, ...record} = row;
    records = records.filter(item => item.id !== record.id);
    if (user.role === "director" || record.category !== "tasks" || personKey(record.data.owner) === personKey(user.display_name)) {
      records.unshift(record);
    }
    if (record.category === "team") api("/assignees").then(result => { assignees = result; }).catch(() => {});
  });
};

$("archive").onclick = () => {
  if (!editing) return;
  const {category, id, version} = editing;
  if (category === "finance") {
    removeFinance(editing, $("archive"), true);
    return;
  }
  applyChange(() => api("/" + category + "/" + id + "/" + version, {method: "DELETE"}),
    () => { records = records.filter(item => item.id !== id); });
};
$("close").onclick = closeEditor;
editor.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
$("new").onclick = () => openEditor(section() === "overview" ? "tasks" : section());
const noticeDialog = $("notifications");
const noticeList = $("notifications-list");
const noticeButton = $("notifications-button");
const readButton = $("notifications-read");

async function refreshNotifications(showErrors = false) {
  try {
    latestNotice = await api("/notifications");
    const count = latestNotice.filter(item => item.unread).length;
    $("notification-count").hidden = count === 0;
    $("notification-count").textContent = count;
    noticeList.replaceChildren();
    if (!latestNotice.length) el(noticeList, "p", "Пока нет обновлений по задачам и планам.", "empty");
    for (const item of latestNotice) {
      const row = el(noticeList, "article", "", item.unread ? "notification unread" : "notification");
      const action = item.task_assigned ? "назначена задача" : item.category === "tasks" ? (item.status === "done" ? "задача закрыта" : item.status === "todo" ? "к выполнению" : "в работе") :
        (item.status === "done" ? "план завершён" : "план в работе");
      el(row, "strong", (item.owner || "Без ответственного") + " · " + action);
      el(row, "p", item.title);
      el(row, "time", new Date(item.created_at).toLocaleString("ru-RU", {timeZone: "Europe/Moscow"}), "meta");
    }
    readButton.hidden = !count;
  } catch (error) {
    if (showErrors) {
      noticeList.replaceChildren();
      el(noticeList, "p", error.message, "empty");
    }
  }
}

noticeButton.onclick = () => {
  if (noticeDialog.showModal) noticeDialog.showModal();
  else noticeDialog.setAttribute("open", "");
  refreshNotifications(true);
};
$("notifications-close").onclick = () => {
  if (noticeDialog.close) noticeDialog.close();
  else noticeDialog.removeAttribute("open");
};
readButton.onclick = async () => {
  readButton.disabled = true;
  try {
    await api("/notifications/read", {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({through: latestNotice[0].id})});
    await refreshNotifications(true);
  } catch (error) {
    el(noticeList, "p", error.message);
  } finally {
    readButton.disabled = false;
  }
};
$("logout").onclick = async () => {
  try {
    await api("/logout", {method: "POST"});
    await companyPush.signout();
    location.replace("/workspace/login");
  } catch (error) {
    $("message").textContent = error.message;
  }
};

window.addEventListener("hashchange", () => {
  render();
  if (user && location.hash === "#notifications" && !noticeDialog.open) noticeButton.click();
});
render();
Promise.all([api("/me"), api(), api("/assignees")]).then(([me, data, people]) => {
  assignees = people;
  user = me;
  records = data;
  loading = false;
  $("user-name").textContent = me.display_name;
  $("logout").hidden = false;
  noticeButton.disabled = false;
  companyPush.init(api);
  if (location.hash === "#notifications") noticeButton.click();
  for (const item of document.querySelectorAll("[data-director]")) item.hidden = me.role !== "director";
  $("message").textContent = "";
  render();
  refreshReport();
  refreshNotifications();
  setInterval(() => { if (!document.hidden) refreshNotifications(); }, 30000);
}).catch(error => { $("message").textContent = error.message; });

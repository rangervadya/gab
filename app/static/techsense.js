"use strict";
const el = id => document.getElementById(id);
const root = "/api/techsense";
const statuses = {
  new: "Новая", review: "Требуется проверка", verified: "Проверена",
  fit: "Подходит", unfit: "Не подходит", working: "В работе", archived: "Архив"
};
const selected = new Set();
let tab = "search", page = 1, pages = 0, items = [], shown = [], company = null;
let lastSearch = null;
let searchResult = null;
let searchPage = 1;
let autoEmail = true;
let loadingEmails = false;
const industryNames = {
  25: "Металлообработка", 28: "Машины и оборудование", 41: "Строительство",
  43: "Специализированные строительные работы", 46: "Оптовая торговля",
  47: "Розничная торговля", 52: "Складирование и логистика",
  68: "Недвижимость", 71: "Архитектура и инженерная деятельность", 81: "Обслуживание зданий"
};
const money = new Intl.NumberFormat("ru-RU");
const formData = form => Object.fromEntries(new FormData(form));
const option = (label, value) => new Option(label, value);

async function api(path, method = "GET", payload) {
  const response = await fetch(root + path, {
    method, headers: payload ? {"Content-Type": "application/json"} : {},
    body: payload ? JSON.stringify(payload) : undefined
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(typeof error.detail === "string" ? error.detail : "Ошибка запроса " + response.status);
  }
  return response.headers.has("Content-Disposition") ? response.blob() : response.json();
}

function action(element, handler, target = "message", event = "click") {
  element.addEventListener(event, async input => {
    input.preventDefault();
    const button = input.submitter || (element.tagName === "BUTTON" ? element : null);
    if (button) button.disabled = true;
    el(target).textContent = "";
    try {
      await handler(input);
    } catch (error) {
      el(target).textContent = error.message;
    } finally {
      if (button && button.id !== "next" && button.id !== "prev") button.disabled = false;
    }
  });
}

function display(value) {
  if (Array.isArray(value)) return value.map(display).join(", ");
  if (value && typeof value === "object") return JSON.stringify(value);
  return value === null || value === undefined || value === "" ? "—" : String(value);
}

function count() {
  el("selected").textContent = "Выбрано " + selected.size;
}

function render() {
  const f = formData(el("filters"));
  shown = items.filter(item => {
    const contains = (value, query) => String(value || "").toLowerCase().includes(query.trim().toLowerCase());
    return (!f.q || contains(item.name, f.q) || contains(item.inn, f.q)) &&
      (!f.city || contains([item.city, item.address].filter(Boolean).join(" "), f.city)) &&
      (!f.okved || item.okved === f.okved || item.okved?.startsWith(f.okved + ".")) &&
      contains(item.industry, f.industry) &&
      (!f.status || item.status_manual === f.status) &&
      (!f.year || String(item.year) === f.year) &&
      (!f.min_revenue || item.revenue != null && item.revenue >= Number(f.min_revenue)) &&
      (!f.max_revenue || item.revenue != null && item.revenue <= Number(f.max_revenue)) &&
      (!f.employees || item.employees != null && Number(item.employees) >= Number(f.employees)) &&
      (!el("with-email").checked || hasEmail(item)) &&
      (!f.website || item.website);
  });
  if (f.sort === "revenue") shown.sort((a, b) => (b.revenue ?? -1) - (a.revenue ?? -1));
  el("rows").replaceChildren();
  for (const item of shown) {
    const row = el("rows").insertRow();
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = selected.has(item.inn);
    checkbox.setAttribute("aria-label", "Выбрать " + item.name);
    checkbox.onchange = () => {
      if (checkbox.checked) selected.add(item.inn);
      else selected.delete(item.inn);
      count();
    };
    row.insertCell().append(checkbox);
    const title = row.insertCell();
    const link = document.createElement("button");
    link.textContent = display(item.name);
    link.onclick = () => openCard(item);
    const info = document.createElement("small");
    info.textContent = "ИНН " + item.inn + " · Регион " + display(item.region);
    title.append(link, info);
    const emailCell = row.insertCell();
    emailCell.className = "email-cell";
    emailCell.textContent = hasEmail(item) ? display(item.emails) :
      item.contacts_checked ? "Нет в Checko" : "Не проверен";
    row.insertCell().textContent = display(item.okved);
    row.insertCell().textContent = item.revenue == null ? "—" : money.format(item.revenue) + " ₽";
    row.insertCell().textContent = item.assessment?.recommended_services?.[0] || item.service;
    row.insertCell().textContent = (item.favorite ? "★ " : "") + statuses[item.status_manual];
  }
  if (!shown.length) {
    const empty = el("rows").insertRow().insertCell();
    empty.colSpan = 7;
    empty.textContent = "Компании не найдены";
  }
  count();
  el("prev").disabled = page <= 1;
  el("next").disabled = page >= pages;
  el("pagination").textContent = pages ? "Страница " + page + " из " + pages + " · Показано " + shown.length : "";
  el("load-emails").disabled = loadingEmails || !items.some(needsEmail);
}

function hasEmail(item) {
  return [item.emails].flat().some(value => typeof value === "string" && value.trim().length > 0);
}

function needsEmail(item) {
  return !hasEmail(item) && !item.contacts_checked;
}

async function loadEmails() {
  if (loadingEmails) return;
  const batch = items.filter(needsEmail).slice(0, 10);
  if (!batch.length) return;
  loadingEmails = true;
  const resultPage = tab === "search" ? searchResult : null;
  let checked = 0;
  try {
    render();
    for (const item of batch) {
      el("message").textContent = "Проверка email в Checko: " + (checked + 1) + " из " + batch.length;
      const updated = await api("/companies/" + item.inn + "/enrich?mode=company", "POST");
      items = items.map(row => row.inn === updated.inn ? updated : row);
      if (resultPage) resultPage.items = resultPage.items.map(row => row.inn === updated.inn ? updated : row);
      checked++;
      render();
    }
    el("message").textContent = "Проверено компаний: " + checked;
  } catch (error) {
    el("message").textContent = "Проверено компаний: " + checked + ". " + error.message;
  } finally {
    loadingEmails = false;
    render();
    await loadSettings();
  }
}

async function loadIndustries() {
  const select = el("industry-group");
  const current = select.value;
  const rows = await api("/industries");
  select.replaceChildren(option("Все отрасли", "*"));
  for (const {code, count} of rows) {
    const label = code ? code + (industryNames[code] ? " · " + industryNames[code] : "") : "ОКВЭД не указан";
    select.append(option(label + " (" + count + ")", code || "none"));
  }
  select.value = [...select.options].some(item => item.value === current) ? current : "*";
}

async function loadPage(fetchSearch = false) {
  if (tab === "search") {
    if (lastSearch && fetchSearch) {
      searchResult = await api("/search", "POST", {...lastSearch, page});
      searchPage = page;
    }
    if (searchResult) {
      const result = searchResult;
      items = result.items;
      pages = result.pages;
      el("message").textContent = result.cached ? "Результаты из кэша Checko" : "Результаты сохранены в базе";
      await loadSettings();
    }
  } else {
    const f = formData(el("filters"));
    const params = new URLSearchParams({page, favorite: tab === "favorites", with_email: el("with-email").checked});
    for (const [key, value] of Object.entries(f)) {
      if (value) params.set(key, key === "website" ? "true" : value);
    }
    if (tab === "saved" && el("industry-group").value !== "*")
      params.set("industry_group", el("industry-group").value);
    const result = await api("/companies?" + params);
    items = result.items;
    pages = Math.ceil(result.total / 100);
  }
  render();
  if (tab === "search" && fetchSearch && autoEmail) await loadEmails();
}

async function loadSettings() {
  const settings = await api("/settings");
  el("quota").textContent = "Запросы модуля сегодня: " + settings.used + " из " + settings.limit +
    ". Другие разделы используют общую квоту аккаунта Checko.";
  const form = el("settings-form");
  form.elements.daily_limit.value = settings.limit;
  form.elements.categories.value = JSON.stringify(settings.categories, null, 2);
  const control = el("category");
  control.replaceChildren(option("Выбрать", ""));
  for (const [label, codes] of Object.entries(settings.categories)) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const code of codes) group.append(option(code, code));
    control.append(group);
  }
}

function historyList(target, rows) {
  target.replaceChildren();
  const names = {search: "Поиск", checko: "Запрос Checko", enrich: "Обновление данных", edit: "Ручная оценка", assessment: "Оценка Qwen"};
  for (const row of rows) {
    const item = document.createElement("li");
    item.textContent = new Date(row.created_at).toLocaleString("ru-RU") + " · " +
      (names[row.kind] || row.kind) + " · " + display(row.detail);
    target.append(item);
  }
  if (!rows.length) target.textContent = "Записей пока нет";
}

function openCard(item) {
  const changed = company?.inn !== item.inn || !el("card").open;
  company = item;
  el("company-name").textContent = display(item.name);
  const detail = el("details");
  detail.replaceChildren();
  const fields = {
    full_name: "Полное название", inn: "ИНН", ogrn: "ОГРН", region: "Регион", address: "Адрес",
    registered: "Дата регистрации", status: "Статус юрлица", opf: "ОКОПФ", okved: "Основной ОКВЭД",
    industry: "Вид деятельности", extra_okved: "Дополнительные ОКВЭД", employees: "Сотрудники",
    year: "Год отчётности", revenue: "Выручка, ₽", profit: "Прибыль, ₽", website: "Сайт",
    emails: "Email", phones: "Телефоны", source: "Источник", checked_at: "Дата проверки", service: "По профилю ОКВЭД"
  };
  const info = {...item};
  if (item.assessment?.reason) {
    fields.ai = "Гипотеза Qwen";
    info.ai = item.assessment.recommended_services.join(", ") + "\n" + item.assessment.reason +
      "\nУверенность модели: " + Math.round(item.assessment.confidence * 100) + "%. Требуется ручная проверка.";
  }
  for (const [key, label] of Object.entries(fields)) {
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = label;
    if (key === "source" && /^https:\/\/checko\.ru\/company\/[0-9]+$/.test(info[key])) {
      const link = document.createElement("a");
      link.href = info[key];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Карточка Checko";
      dd.append(link);
    } else dd.textContent = display(info[key]);
    detail.append(dt, dd);
  }
  if (changed) {
    const form = el("edit").elements;
    form.status.value = item.status_manual;
    form.notes.value = item.notes || "";
    form.city.value = item.city_manual || "";
    form.website.value = item.website_manual || "";
    form.email.value = item.email_manual || "";
    form.favorite.checked = item.favorite;
    el("card-events").replaceChildren();
    el("card-message").textContent = "";
  }
  if (!el("card").open) el("card").showModal();
}

function refreshItem(data) {
  items = items.map(item => item.inn === data.inn ? data : item);
  openCard(data);
  render();
}

for (const id of ["filters", "edit"]) {
  const select = el(id).elements.status;
  if (id === "filters") select.append(option("Все", ""));
  for (const [value, label] of Object.entries(statuses)) select.append(option(label, value));
}
for (const [value, label] of Object.entries(statuses)) el("bulk-status").append(option(label, value));
document.querySelectorAll("[data-tab]").forEach(button => action(button, async () => {
  tab = button.dataset.tab;
  page = tab === "search" ? searchPage : 1;
  document.querySelectorAll("[data-tab]").forEach(item => item.setAttribute("aria-current", String(item === button)));
  for (const id of ["search", "history", "settings"]) el(id).hidden = id !== tab;
  el("results").hidden = ["history", "settings"].includes(tab);
  el("industry-groups").hidden = tab !== "saved";
  if (tab === "history") historyList(el("events"), await api("/history"));
  else if (tab === "settings") await loadSettings();
  else {
    if (tab === "saved") await loadIndustries();
    if (tab === "search" && !lastSearch) { items = []; pages = 0; }
    await loadPage();
  }
}));

const modes = {
  inn: ["ИНН компании", "1650000000", "Введите 10 цифр ИНН юридического лица. Регион определяется по карточке."],
  name: ["Название компании", "Например, Татнефть", "Введите минимум 4 символа. Сверьте ИНН, если найдено несколько совпадений."],
  okved: ["Код ОКВЭД", "71.12", "Введите код или выберите направление. 71.12 — инженерные компании."],
  "reg-date": ["Дата регистрации", "2025-01-15", "Введите дату в формате ГГГГ-ММ-ДД."]
};
function setMode(mode) {
  const form = el("search-form").elements;
  if (form.by.value !== mode) form.query.value = "";
  form.by.value = mode;
  const [label, example, hint] = modes[mode];
  el("query-label").textContent = label;
  el("query-hint").textContent = hint;
  form.query.placeholder = example;
  form.query.inputMode = mode === "inn" ? "numeric" : "text";
  form.query.maxLength = mode === "inn" ? 10 : 160;
  form.query.pattern = mode === "inn" ? "[0-9]{10}" : "";
  if (mode !== "inn") form.query.removeAttribute("pattern");
  el("region-field").hidden = mode === "inn";
  form.region.disabled = mode === "inn";
  el("search-options").hidden = mode === "inn";
  el("category-field").hidden = mode !== "okved";
  for (const [key, hide] of Object.entries({
    okved: mode === "okved" || mode === "inn", opf: mode === "name" || mode === "inn",
    additional: mode !== "okved", active: mode === "inn"
  })) {
    form[key].disabled = hide;
    if (key !== "active") el(key + "-field").hidden = hide;
  }
  for (const button of document.querySelectorAll("[data-mode]"))
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
}
for (const button of document.querySelectorAll("[data-mode]"))
  button.onclick = () => setMode(button.dataset.mode);
setMode("inn");

el("category").onchange = () => {
  if (!el("category").value) return;
  el("search-form").elements.by.value = "okved";
  el("search-form").elements.query.value = el("category").value;
};
action(el("search-form"), async () => {
  const f = formData(el("search-form"));
  const {auto_email, ...fields} = f;
  autoEmail = !!auto_email;
  lastSearch = {...fields, active: !!f.active, additional: !!f.additional};
  page = 1;
  await loadPage(true);
}, "message", "submit");
el("load-emails").onclick = () => loadEmails().catch(error => { el("message").textContent = error.message; });
el("with-email").onchange = async () => {
  try {
    if (tab === "search") render();
    else { page = 1; await loadPage(); }
  } catch (error) { el("message").textContent = error.message; }
};
el("industry-group").onchange = async () => {
  page = 1;
  try { await loadPage(); }
  catch (error) { el("message").textContent = error.message; }
};
action(el("filters"), async () => {
  if (tab === "search") render();
  else { page = 1; await loadPage(); }
}, "message", "submit");
for (const [id, delta] of [["prev", -1], ["next", 1]]) action(el(id), async () => {
  const previous = page;
  page += delta;
  try { await loadPage(true); } catch (error) { page = previous; render(); throw error; }
});
action(el("pick-all"), () => { for (const item of shown) selected.add(item.inn); render(); });
action(el("clear"), () => { selected.clear(); render(); });
function selection() {
  if (!selected.size || selected.size > 500) throw new Error("Выберите от 1 до 500 компаний");
  return [...selected];
}
action(el("bulk-apply"), async () => {
  const inns = selection();
  const status = el("bulk-status").value;
  const result = await api("/companies", "PATCH", {inns, status});
  items = items.map(item => selected.has(item.inn) ? {...item, status_manual: status} : item);
  render();
  el("message").textContent = "Обновлено компаний: " + result.updated;
});
for (const button of document.querySelectorAll("[data-export]")) action(button, async () => {
  const format = button.dataset.export;
  const blob = await api("/export/" + format, "POST", {inns: selection()});
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "techsense-companies." + format;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
action(el("settings-form"), async () => {
  const f = formData(el("settings-form"));
  await api("/settings", "PUT", {daily_limit: Number(f.daily_limit), categories: JSON.parse(f.categories)});
  await loadSettings();
  el("message").textContent = "Настройки сохранены";
}, "message", "submit");
el("close").onclick = () => el("card").close();
action(el("edit"), async () => {
  const current = company;
  const f = formData(el("edit"));
  await api("/companies", "PATCH", {inns: [current.inn], ...f, favorite: !!f.favorite});
  if (company === current && el("card").open) {
    refreshItem({...current, notes: f.notes, status_manual: f.status, favorite: !!f.favorite,
      city: f.city, city_manual: f.city, website: f.website || current.website, website_manual: f.website,
      emails: f.email || current.emails, email_manual: f.email});
    el("card-message").textContent = "Оценка сохранена";
  }
}, "card-message", "submit");
for (const button of document.querySelectorAll("[data-enrich]")) action(button, async () => {
  const inn = company.inn;
  const result = await api("/companies/" + inn + "/enrich?mode=" + button.dataset.enrich, "POST");
  if (company.inn === inn && el("card").open) refreshItem(result);
  await loadSettings();
}, "card-message");
action(el("ai"), async () => {
  const inn = company.inn;
  const assessment = await api("/companies/" + inn + "/analyze", "POST");
  if (company.inn === inn && el("card").open) refreshItem({...company, assessment});
}, "card-message");
action(el("company-history"), async () => {
  const inn = company.inn;
  const rows = await api("/history?inn=" + inn);
  if (company.inn === inn) historyList(el("card-events"), rows);
}, "card-message");

document.querySelector('[data-tab="search"]').setAttribute("aria-current", "true");
render();
loadSettings().catch(error => { el("message").textContent = error.message; });

"use strict";
const form = document.getElementById("tender");
const status = document.getElementById("status");
const historyStatus = document.getElementById("history-status");
const filter = document.getElementById("filter");
const workflowFilter = document.getElementById("workflow-filter");
const workflowStatuses = ["Новая", "В работе", "Отложена", "В архиве"];
const workflowPending = new Set();
let rows = [];

async function request(options) {
  const response = await fetch("/api/techsense/tenders", options);
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Проверьте поля формы");
  return result;
}

function add(parent, tag, text) {
  const child = document.createElement(tag);
  child.textContent = text;
  parent.append(child);
  return child;
}

const hidden = new Set();
const hiding = new Set();
const hideStatus = document.getElementById("hide-status");

function tenderNumber(url) {
  let params;
  try {
    params = new URL(url).searchParams;
  } catch {
    return null;
  }
  const number = params.get("regNumber") || params.get("purchaseNumber") || params.get("searchString");
  return /^[0-9]{1,32}$/.test(number || "") ? number : null;
}

function directTenderUrl(number, fallback = "") {
  const selectedNumber = /^[0-9]{1,32}$/.test(String(number || "")) ? String(number) : tenderNumber(fallback);
  if (!selectedNumber) return "https://zakupki.gov.ru/epz/order/extendedsearch/results.html";
  const url = new URL("https://zakupki.gov.ru/epz/order/notice/view/common-info.html");
  url.searchParams.set("regNumber", selectedNumber);
  return url.href;
}

const assessmentEisLink = document.getElementById("assessment-eis-link");
function updateAssessmentEisLink(number, fallback = form.elements.url.value) {
  const selected = Boolean(/^[0-9]{1,32}$/.test(String(number || "")) || tenderNumber(fallback));
  assessmentEisLink.href = directTenderUrl(number, fallback);
  assessmentEisLink.textContent = selected ? "Открыть эту закупку в ЕИС ↗" : "Открыть поиск ЕИС ↗";
}

form.elements.url.addEventListener("input", () => updateAssessmentEisLink());

function appendHideButton(card, number) {
  if (!/^[0-9]{1,32}$/.test(number || "")) return;
  const button = add(card, "button", "Скрыть закупку");
  button.type = "button";
  button.disabled = hiding.has(number);
  button.onclick = async () => {
    if (hiding.has(number)) return;
    hiding.add(number);
    button.disabled = true;
    hideStatus.textContent = "";
    try {
      const response = await fetch("/api/techsense/tenders/hidden/" + number, {method: "PUT"});
      if (!response.ok) throw new Error("Не удалось скрыть закупку. Повторите попытку.");
      hidden.add(number);
      favorites.delete(number);
      hideStatus.textContent = "Закупка скрыта. В следующих поисках она не появится.";
    } catch (error) {
      hideStatus.textContent = error.message;
      button.insertAdjacentText("afterend", " " + error.message);
    } finally {
      hiding.delete(number);
      if (hidden.has(number)) {
        render();
        renderCandidates();
      } else {
        button.disabled = false;
      }
    }
  };
}

function appendWorkflow(actions, row) {
  const workflow = row.assessment.workflow;
  const disabled = workflowPending.has(row.url);
  const statusLabel = add(actions, "label", "Статус ");
  const stage = add(statusLabel, "select", "");
  for (const value of workflowStatuses) add(stage, "option", value);
  stage.value = workflow.status;
  stage.disabled = disabled;

  const ratingLabel = add(actions, "label", "Моя оценка ");
  const rating = add(ratingLabel, "select", "");
  add(rating, "option", "Без оценки").value = "";
  for (const value of [1, 2, 3, 4, 5]) add(rating, "option", value + " из 5").value = value;
  rating.value = workflow.rating ?? "";
  rating.disabled = disabled;

  const feedback = add(actions, "span", "");
  feedback.setAttribute("role", "status");
  const archive = add(actions, "button", workflow.status === "В архиве" ? "Вернуть в список" : "Убрать в архив");
  archive.type = "button";
  archive.disabled = disabled;

  async function save() {
    if (workflowPending.has(row.url)) return;
    workflowPending.add(row.url);
    stage.disabled = rating.disabled = archive.disabled = true;
    feedback.textContent = "Сохраняем…";
    try {
      const response = await fetch("/api/techsense/tenders/workflow", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({url: row.url, status: stage.value, rating: rating.value ? Number(rating.value) : null}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Не удалось сохранить изменения.");
      rows = rows.map(item => item.url === row.url ? {
        ...item, assessment: {...item.assessment, workflow: result.assessment.workflow},
      } : item);
      historyStatus.textContent = stage.value === "В архиве" ? "Закупка перемещена в архив." : "Статус и оценка сохранены.";
      workflowPending.delete(row.url);
      render();
    } catch (error) {
      stage.value = workflow.status;
      rating.value = workflow.rating ?? "";
      feedback.textContent = error.message;
    } finally {
      workflowPending.delete(row.url);
      stage.disabled = rating.disabled = archive.disabled = false;
    }
  }
  stage.onchange = rating.onchange = save;
  archive.onclick = () => {
    stage.value = workflow.status === "В архиве" ? "Новая" : "В архиве";
    save();
  };
}

function render() {
  const history = document.getElementById("history");
  history.replaceChildren();
  const visible = rows.filter(row => {
    const stage = row.assessment.workflow.status;
    const matchesWorkflow = workflowFilter.value ? stage === workflowFilter.value : stage !== "В архиве";
    return matchesWorkflow && !hidden.has(tenderNumber(row.url)) && (!filter.value || row.assessment.decision === filter.value);
  });
  if (!visible.length) add(history, "p", filter.value ? "Нет оценок с таким решением." : "Оценок пока нет.");
  for (const row of visible) {
    const card = add(history, "article", "");
    card.className = "block";
    const title = add(card, "h3", "");
    const link = add(title, "a", row.title);
    link.href = row.public_url || row.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const {
      decision, direction, source_label, scope, reason, facts, next_step,
      project_details = [], risk_details = [], terms = [], reasons_for = [], reasons_against = [], risks = [], gaps = [], not_found = [], evidence = [],
    } = row.assessment;
    const state = add(card, "p", "");
    state.className = "tender-state";
    add(state, "strong", decision);
    add(state, "span", direction + " · " + source_label);
    const overview = add(card, "dl", "");
    overview.className = "tender-overview";
    const overviewFacts = {"Номер закупки": facts["Номер закупки"], ...facts};
    for (const term of terms) {
      const labels = {
        "Срок подачи заявок": "Приём заявок до",
        "Срок исполнения": "Срок исполнения",
        "Срок действия контракта": "Срок действия контракта",
        "Цена и оплата": "Порядок оплаты",
      };
      const label = labels[term.kind];
      if (label && !overviewFacts[label]) overviewFacts[label] = term.value;
    }
    for (const [label, value] of Object.entries(overviewFacts).filter(([, value]) =>
      value && !/^уточнить в (?:еис|тз)$/i.test(String(value).trim()))) {
      const cell = add(overview, "div", "");
      add(cell, "dt", label);
      add(cell, "dd", value);
    }
    if (scope && scope !== row.title) {
      add(card, "h4", "О чём проект и что нужно сделать");
      add(card, "p", scope);
    }
    if (project_details.length) {
      const list = add(card, "ul", "");
      for (const item of project_details) {
        const entry = add(list, "li", item.finding);
        const source = add(entry, "details", "");
        add(source, "summary", "Фрагмент документа");
        add(source, "blockquote", item.evidence);
      }
    }
    add(card, "h4", "Лицензии и права на ПО");
    const licenseKinds = ["Лицензия участника", "Лицензия исполнителя",
      "Лицензия прямо не требуется", "Права на ПО"];
    const licenseTerms = terms.filter(term => licenseKinds.includes(term.kind));
    if (!licenseTerms.some(term => term.kind !== "Права на ПО")) {
      add(card, "p", "Требование к лицензии на деятельность не подтверждено по изученным материалам.");
    }
    for (const term of licenseTerms) {
      add(card, "p", [term.kind + ": " + term.value, term.impact].filter(Boolean).join(" — "));
      add(card, "blockquote", term.evidence);
    }
    const otherTerms = terms.filter(term => !licenseKinds.includes(term.kind));
    if (otherTerms.length) {
      add(card, "h4", "Условия, которые Qwen нашла в документах");
      const list = add(card, "ul", "");
      for (const term of otherTerms) {
        const detail = [term.kind + ": " + term.value, term.impact].filter(Boolean).join(" — ");
        add(list, "li", detail);
      }
    }
    if (not_found.length) {
      add(card, "h4", "В переданных материалах не найдено");
      const list = add(card, "ul", "");
      for (const item of not_found) add(list, "li", item);
    }
    add(card, "h4", "Краткий вывод");
    add(card, "p", reason);
    add(card, "h4", "Почему нам подходит");
    if (reasons_for.length) {
      const list = add(card, "ul", "");
      for (const item of reasons_for) add(list, "li", item);
    } else if (!evidence.length) {
      add(card, "p", "Подробные совпадения пока не подтверждены цитатами из требований.");
    }
    add(card, "h4", "Почему может не подойти");
    if (reasons_against.length) {
      const list = add(card, "ul", "");
      for (const item of reasons_against) add(list, "li", item);
    } else if (evidence.length) {
      add(card, "p", "В прочитанных выдержках прямых причин отказать не найдено.");
    } else {
      add(card, "p", "Пока нет проверяемых цитат из требований; вывод предварительный.");
    }
    if (risk_details.length) {
      add(card, "h4", "Риски проекта");
      const list = add(card, "ul", "");
      for (const risk of risk_details) {
        const item = add(list, "li", "");
        add(item, "strong", risk.title);
        add(item, "p", risk.impact);
        add(item, "p", "Перед подачей: " + risk.mitigation);
        const details = add(item, "details", "");
        add(details, "summary", "Основание в документах");
        add(details, "blockquote", risk.evidence);
      }
    }
    if (gaps.length) {
      add(card, "h4", "Что важно проверить");
      const list = add(card, "ul", "");
      for (const gap of gaps) add(list, "li", gap);
    }
    if (next_step) add(card, "p", next_step).className = "tender-next";
    if (risks.length || evidence.length) {
      const details = add(card, "details", "");
      add(details, "summary", "Условия, риски и подтверждения из ТЗ");
      if (risks.length) {
        const list = add(details, "ul", "");
        for (const risk of risks) add(list, "li", risk);
      }
      for (const quote of evidence) add(details, "blockquote", quote);
    }
    const actions = add(card, "div", "");
    actions.className = "tender-actions";
    const number = tenderNumber(row.url);
    if (number) {
      const recalculate = add(actions, "button", "Переоценить по ТЗ");
      recalculate.type = "button";
      recalculate.onclick = () => fillFromEIS({
        number, url: row.url, title: row.title, price: facts["Начальная цена"], stage: facts["Статус ЕИС"],
      }, true);
    }
    if (number) {
      const item = {number, url: row.url, title: row.title, price: facts["Начальная цена"], stage: facts["Статус ЕИС"]};
      appendFavoriteButton(actions, item);
    }
    appendWorkflow(actions, row);
    appendHideButton(actions, number);
  }
}

const attachmentInput = document.getElementById("tender-attachment");
const attachmentStatus = document.getElementById("attachment-status");
const removeAttachment = document.getElementById("remove-attachment");
const assessButton = form.querySelector('button[type="submit"]');
let attachmentController;
let attachmentText = "";
let attachmentTruncated = false;
let readingAttachment = false;

function clearAttachment() {
  attachmentController?.abort();
  attachmentText = "";
  attachmentTruncated = false;
  readingAttachment = false;
  attachmentInput.value = "";
  attachmentStatus.textContent = "";
  removeAttachment.hidden = true;
}

removeAttachment.onclick = clearAttachment;
attachmentInput.onchange = async () => {
  attachmentController?.abort();
  attachmentText = "";
  attachmentTruncated = false;
  readingAttachment = false;
  attachmentStatus.textContent = "";
  const file = attachmentInput.files[0];
  removeAttachment.hidden = !file;
  if (!file) return;
  autofillStatus.textContent = "";
  if (file.size > 8000000) {
    attachmentStatus.textContent = "Файл должен быть не больше 8 МБ.";
    return;
  }
  const controller = new AbortController();
  attachmentController = controller;
  readingAttachment = true;
  attachmentStatus.textContent = "Извлекаем текст ТЗ…";
  try {
    const response = await fetch("/api/techsense/tenders/attachment?" + new URLSearchParams({filename: file.name}), {
      method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: file, signal: controller.signal,
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Не удалось прочитать файл.");
    attachmentText = result.text;
    attachmentTruncated = Boolean(result.truncated);
    attachmentStatus.textContent = file.name + " · извлечено " + result.characters.toLocaleString("ru-RU") + " знаков." +
      (attachmentTruncated
        ? " Файл длиннее лимита: Qwen проанализирует первые 120 000 знаков по частям."
        : " Qwen проанализирует весь текст по частям.");
  } catch (error) {
    if (!controller.signal.aborted) attachmentStatus.textContent = error.message;
  } finally {
    if (!controller.signal.aborted) readingAttachment = false;
  }
};

filter.onchange = workflowFilter.onchange = render;
form.onsubmit = async event => {
  event.preventDefault();
  if (assessButton.disabled) return;
  if (attachmentInput.files.length && !attachmentText) {
    status.textContent = readingAttachment ? "Дождитесь извлечения текста ТЗ." : "Замените файл или нажмите «Убрать файл».";
    return;
  }
  assessButton.disabled = true;
  status.textContent = attachmentText
    ? (attachmentTruncated
      ? "Qwen изучает доступные части ТЗ по очереди; файл превышает лимит извлечения…"
      : "Qwen изучает весь текст ТЗ по частям; это может занять несколько минут…")
    : "Qwen читает требования…";
  try {
    const row = await request({method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({...Object.fromEntries(new FormData(form)), attachment_text: attachmentText,
        attachment_truncated: attachmentTruncated})});
    rows = [row, ...rows.filter(item => item.url !== row.url)];
    filter.value = "";
    workflowFilter.value = row.assessment.workflow.status === "В архиве" ? "В архиве" : "";
    render();
    status.textContent = "Оценка сохранена.";
    document.getElementById("saved-assessments").scrollIntoView({block: "start"});
  } catch (error) {
    status.textContent = error.message;
  } finally {
    assessButton.disabled = false;
  }
};

request().then(result => { rows = result; render(); })
  .catch(error => { historyStatus.textContent = error.message; });

const discover = document.getElementById("discover");
const discoverStatus = document.getElementById("discover-status");
const favoriteStatus = document.getElementById("favorite-status");
const favorites = new Map();
const pending = new Set();
let favoritesReady = false;
let favoriteLoad;
let candidates = [];

async function favoriteRequest(number = "", options) {
  const response = await fetch("/api/techsense/tenders/favorites" + (number ? "/" + number : ""), options);
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const detail = typeof result?.detail === "string" ? result.detail : "HTTP " + response.status;
    throw new Error("Избранное: " + detail);
  }
  return result;
}

function renderCandidates() {
  const results = document.getElementById("matches");
  const saved = document.getElementById("favorites");
  results.replaceChildren();
  for (const item of candidates) if (!hidden.has(item.number)) renderCandidate(results, item);
  saved.replaceChildren();
  if (favoritesReady && !favorites.size) add(saved, "p", "Избранных закупок пока нет.");
  for (const item of favorites.values()) if (!hidden.has(item.number)) renderCandidate(saved, item);
}

function renderCandidate(parent, item) {
  const card = add(parent, "article", "");
  card.className = "block";
  const link = add(add(card, "h3", ""), "a", item.title || "Закупка № " + item.number);
  link.href = item.public_url || item.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  add(card, "p", ["№ " + item.number, item.price, item.stage].filter(Boolean).join(" · "));
  if (item.deadline) add(card, "p", "Подача заявок до " + item.deadline);
  add(card, "strong", [item.fit, item.direction].filter(Boolean).join(" · "));
  add(card, "p", item.reason);
  add(card, "p", item.fit_detail?.check || item.check);
  const actions = add(card, "div", "");
  actions.className = "tender-actions";
  appendFavoriteButton(actions, item);
  const choose = add(actions, "button", "Оценить по ТЗ");
  choose.type = "button";
  choose.onclick = () => fillFromEIS(item);
  appendHideButton(actions, item.number);
}

const autofillStatus = document.getElementById("autofill-status");
let autofillController;

async function fillFromEIS(item, reevaluate = false) {
  autofillController?.abort();
  const controller = new AbortController();
  autofillController = controller;
  const {url, title, specification} = form.elements;
  const selectedUrl = directTenderUrl(item.number, item.url);
  const previousUrl = url.value;
  if (previousUrl !== selectedUrl) {
    specification.value = "";
    clearAttachment();
  }
  url.value = selectedUrl;
  title.value = item.title;
  updateAssessmentEisLink(item.number, selectedUrl);
  specification.focus();
  const card = [
    "Карточка ЕИС", "Номер закупки: " + item.number,
    item.title && "Название: " + item.title,
    item.price && "Цена по карточке: " + item.price,
    item.stage && "Статус: " + item.stage,
    item.deadline && "Подача заявок до: " + item.deadline,
  ].filter(Boolean).join("\n");
  const previousText = specification.value;
  if (!previousText.trim()) specification.value = card;
  const original = specification.value;
  autofillStatus.textContent = "Загружаем извещение и приложения ЕИС…";
  try {
    const response = await fetch("/api/techsense/tenders/autofill", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({url: selectedUrl, title: item.title, price: item.price || "", stage: item.stage || ""}),
      signal: controller.signal,
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (url.value !== selectedUrl || specification.value !== original) {
      autofillStatus.textContent = "Поля изменились во время загрузки. Ваш текст сохранён.";
      return;
    }
    if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Не удалось загрузить документы ЕИС.");
    if (result.specification && !original.includes(result.specification)) {
      const updated = original === card ? result.specification : original + "\n\n" + result.specification;
      if (updated.length <= specification.maxLength) {
        specification.value = updated;
      } else {
        autofillStatus.textContent = "В поле недостаточно места для автозаполнения. Ваш текст сохранён.";
        return;
      }
    }
    const summary = result.documents.length ? "Загружено: " + result.documents.join(", ") + "."
      : "ЕИС не вернула читаемые документы. В форме доступны сведения из карточки или извещения.";
    autofillStatus.textContent = [summary, ...result.warnings].join(" ");
    if (reevaluate && result.has_tz && !assessButton.disabled && !readingAttachment) form.requestSubmit();
  } catch (error) {
    if (!controller.signal.aborted) autofillStatus.textContent = "В форме остались сведения из карточки. " + error.message;
  }
}

function appendFavoriteButton(actions, item) {
  const favorite = add(actions, "button", favorites.has(item.number) ? "Убрать из избранного" : "В избранное");
  favorite.type = "button";
  favorite.dataset.tenderFavorite = item.number;
  favorite.disabled = pending.has(item.number);
  const feedback = add(actions, "span", "");
  feedback.setAttribute("role", "status");
  favorite.onclick = () => toggleFavorite(item, feedback);
}

async function toggleFavorite(item, feedback) {
  if (pending.has(item.number)) return;
  pending.add(item.number);
  for (const control of document.querySelectorAll("[data-tender-favorite]")) {
    if (control.dataset.tenderFavorite === item.number) control.disabled = true;
  }
  feedback.textContent = "Сохраняем…";
  favoriteStatus.textContent = "";
  try {
    await favoriteLoad;
    const remove = favorites.has(item.number);
    const result = await favoriteRequest(item.number, remove ? {method: "DELETE"} : {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({
        number: item.number, url: item.url, title: item.title || "", stage: item.stage || "",
        price: item.price || "", deadline: item.deadline || "", matches: item.matches || [],
      }),
    });
    if (remove) favorites.delete(item.number);
    else if (!hidden.has(item.number)) favorites.set(item.number, result.candidate);
    favoriteStatus.textContent = remove ? "Закупка удалена из избранного." : "Закупка добавлена в избранное.";
    discoverStatus.textContent = favoriteStatus.textContent;
    favoritesReady = true;
    renderCandidates();
    render();
  } catch (error) {
    favoriteStatus.textContent = error.message;
    feedback.textContent = error.message;
  } finally {
    pending.delete(item.number);
    for (const control of document.querySelectorAll("[data-tender-favorite]")) {
      if (control.dataset.tenderFavorite === item.number) control.disabled = false;
    }
  }
}

favoriteLoad = favoriteRequest().then(result => {
  for (const row of result) if (!hidden.has(row.candidate.number)) favorites.set(row.candidate.number, row.candidate);
  favoritesReady = true;
  renderCandidates();
  render();
}).catch(error => { favoriteStatus.textContent = error.message; });

function mergeCandidates(items) {
  const combined = new Map(candidates.map(item => [item.number, item]));
  for (const item of items) {
    const previous = combined.get(item.number);
    const better = previous && previous.score > item.score ? previous : item;
    const other = better === item ? previous : item;
    const merged = {...better};
    for (const field of ["title", "price", "stage", "deadline"]) {
      if (!merged[field] && other?.[field]) merged[field] = other[field];
    }
    if (other && /\/common-info\.html\?/.test(other.url) && !/\/common-info\.html\?/.test(merged.url)) {
      merged.url = other.url;
      merged.public_url = other.public_url;
    }
    merged.matches = Array.from(new Set([...(better.matches || []), ...(other?.matches || [])]));
    combined.set(item.number, merged);
  }
  candidates = Array.from(combined.values()).sort((a, b) => b.score - a.score || a.number.localeCompare(b.number));
}

const importForm = document.getElementById("import-eis");
const importStatus = document.getElementById("import-eis-status");
importForm.onsubmit = async event => {
  event.preventDefault();
  const files = Array.from(importForm.elements.pages.files);
  if (!files.length || files.length > 10 || files.some(file => file.size > 5000000)) {
    importStatus.textContent = "Выберите 1–10 HTML-файлов размером до 5 МБ каждый.";
    return;
  }
  const button = importForm.querySelector("button");
  button.disabled = true;
  importStatus.textContent = "Читаем сохранённые страницы…";
  const items = new Map();
  const errors = [];
  let pages = 0;
  try {
    for (const file of files) {
      try {
        const response = await fetch("/api/techsense/tenders/discover", {
          method: "POST", headers: {"Content-Type": "application/octet-stream"}, body: file,
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(result?.items)) {
          throw new Error(typeof result?.detail === "string" ? result.detail : "HTTP " + response.status);
        }
        mergeCandidates(result.items);
        for (const item of result.items) if (!hidden.has(item.number)) items.set(item.number, item);
        pages += 1;
      } catch (error) {
        errors.push(file.name + " — " + error.message);
      }
    }
    renderCandidates();
    if (pages) importForm.reset();
    const summary = pages ? "Страниц прочитано: " + pages + ". Видимых закупок в импорте: " + items.size + "." : "";
    importStatus.textContent = [summary, ...errors].filter(Boolean).join(" ");
  } finally {
    button.disabled = false;
  }
};

discover.onsubmit = async event => {
  event.preventDefault();
  const button = discover.querySelector("button");
  const sources = document.getElementById("eis-searches");
  button.disabled = true;
  discoverStatus.textContent = "Ищем по всему профилю «Техсмысла»…";
  try {
    const response = await fetch("/api/techsense/tenders/discover");
    if (!response.ok) throw new Error("Поиск недоступен. Повторите запрос.");
    const result = await response.json();
    mergeCandidates(result.items);
    renderCandidates();
    if (result.unavailable.length === result.sources.length) {
      discoverStatus.textContent = "ЕИС не вернула читаемую выдачу. Откройте запросы в ЕИС ниже или повторите поиск.";
    } else {
      discoverStatus.textContent = "Найдено закупок — " + candidates.length +
        (result.unavailable.length ? ". ЕИС ответила не на все запросы." : ".");
    }
    sources.replaceChildren();
    for (const source of result.sources) {
      const link = add(add(sources, "li", ""), "a", source.phrase);
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
  } catch (error) {
    discoverStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

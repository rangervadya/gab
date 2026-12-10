"use strict";

const status = document.getElementById("workspaceStatus");
const body = document.getElementById("workspaceBody");
const title = document.getElementById("workspaceTitle");
const buttons = [...document.querySelectorAll("[data-page]")];
let generation = 0;

async function api(path, options = {}) {
  const response = await fetch("/api/crm/workspace/" + path, {
    credentials: "same-origin", ...options,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Запрос не выполнен");
  return data;
}

function element(tag, value, parent) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  parent?.append(node);
  return node;
}

function table(parent, headers, rows) {
  if (!rows.length) {
    element("p", "Нет записей.", parent);
    return;
  }
  const wrap = element("div", null, parent);
  wrap.className = "table-wrap";
  const grid = element("table", null, wrap);
  const header = element("tr", null, element("thead", null, grid));
  for (const label of headers) element("th", label, header);
  const records = element("tbody", null, grid);
  for (const row of rows) {
    const tr = element("tr", null, records);
    for (const value of row) {
      const td = element("td", null, tr);
      if (value instanceof Node) td.append(value);
      else td.textContent = value ?? "—";
    }
  }
}

function dateTime(value) {
  return value ? new Date(value).toLocaleString("ru-RU") : "—";
}

function searchForm(parent, label) {
  const form = element("form", null, parent);
  form.className = "toolbar";
  const input = element("input", null, form);
  input.type = "search";
  input.placeholder = label;
  input.setAttribute("aria-label", label);
  input.className = "mail-input";
  const submit = element("button", "Найти", form);
  submit.className = "button secondary";
  return {form, input};
}

function showRecords(data, parent) {
  const {company, contacts, investors, interactions, messages} = data;
  parent.replaceChildren();
  element("h2", company.company_name, parent);
  const values = (first, other) => [...new Set([first, ...(Array.isArray(other) ? other : [])].filter(Boolean))].join(", ");
  element("p", [company.inn && "ИНН " + company.inn, company.city, company.website].filter(Boolean).join(" · "), parent);
  element("p", [values(company.general_phone, company.phones), values(company.general_email, company.emails)].filter(Boolean).join(" · "), parent);
  if (company.notes) element("p", company.notes, parent);
  element("h3", "Контактные лица", parent);
  table(parent, ["Имя", "Должность", "Телефоны", "Email"], contacts.map(x =>
    [x.full_name, x.position, values(x.phone, x.phones), values(x.email, x.emails)]));
  element("h3", "Инвесторы и объекты", parent);
  const stages = {new:"Новый", email:"Письмо", call:"Звонок", conversation:"Обсуждение",
    qualification:"Квалификация", passed_to_director:"Передан директору", negotiation:"Переговоры",
    deal:"Сделка", refusal:"Отказ", nurture:"Возобновить контакт"};
  const temperature = {hot:"Горячий", warm:"Тёплый", cold:"Холодный", neutral:"Нейтральный", unknown:"Неопределённый"};
  table(parent, ["Имя", "Интерес", "Этап", "Объект", "Следующий шаг"], investors.map(x =>
    [x.name, temperature[x.temperature], stages[x.pipeline_stage], x.asset, x.next_step]));
  element("h3", "Последние письма", parent);
  table(parent, ["Дата", "Направление", "Тема", "Оценка AI"], messages.map(x =>
    [dateTime(x.received_at), x.direction === "inbox" ? "Входящее" : "Исходящее", x.subject, temperature[x.ai_suggested_temperature]]));
  element("h3", "История общения", parent);
  const interactionTypes = {call:"Звонок", email:"Письмо", telegram:"Telegram", meeting:"Встреча", other:"Другое"};
  table(parent, ["Дата", "Тип", "Тема"], interactions.map(x =>
    [dateTime(x.happened_at), interactionTypes[x.interaction_type], x.subject]));
}

async function companies(container, token) {
  const {form, input} = searchForm(container, "Компания или ИНН");
  const list = element("div", null, container);
  const card = element("article", null, container);
  let search = 0;
  let selection = 0;
  async function load() {
    const request = ++search;
    ++selection;
    card.replaceChildren();
    const {items} = await api("companies?q=" + encodeURIComponent(input.value.trim()));
    if (token !== generation || request !== search) return;
    list.replaceChildren();
    table(list, ["Компания", "ИНН", "Город"], items.map(x => {
      const button = element("button", x.company_name);
      button.type = "button";
      button.className = "button secondary";
      button.addEventListener("click", async () => {
        const opened = ++selection;
        try {
          const data = await api("companies/" + x.id);
          if (opened === selection && token === generation) showRecords(data, card);
        } catch (error) { if (token === generation && opened === selection) status.textContent = error.message; }
      });
      return [button, x.inn, x.city];
    }));
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    load().catch(error => { if (token === generation) status.textContent = error.message; });
  });
  await load();
}

async function preferences(container, token) {
  const {form: search, input: query} = searchForm(container, "Поиск email");
  const list = element("div", null, container);
  const form = element("form", null, container);
  form.className = "toolbar";
  const email = element("input", null, form);
  email.type = "email";
  email.required = true;
  email.placeholder = "Email";
  email.setAttribute("aria-label", "Email для запрета рассылки");
  const reason = element("input", null, form);
  reason.maxLength = 1000;
  reason.placeholder = "Причина";
  reason.setAttribute("aria-label", "Причина");
  const submit = element("button", "Добавить в «Не писать»", form);
  submit.className = "button secondary";
  let request = 0;
  async function load() {
    const id = ++request;
    const {items} = await api("email-preferences?q=" + encodeURIComponent(query.value.trim()));
    if (token !== generation || id !== request) return;
    list.replaceChildren();
    table(list, ["Email", "Причина", "Добавлен"], items.map(x =>
      [x.email, x.reason || "—", dateTime(x.created_at)]));
  }
  search.addEventListener("submit", event => {
    event.preventDefault();
    load().catch(error => { if (token === generation) status.textContent = error.message; });
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!confirm("Запретить массовую рассылку на этот email?")) return;
    submit.disabled = true;
    try {
      await api("email-preferences", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({email: email.value, reason: reason.value}),
      });
      if (token !== generation) return;
      form.reset();
      query.value = "";
      status.textContent = "Адрес внесён в список «Не писать».";
      await load();
    } catch (error) { if (token === generation) status.textContent = error.message; }
    finally { submit.disabled = false; }
  });
  await load();
}

async function page(button) {
  const token = ++generation;
  title.textContent = button.textContent;
  for (const tab of buttons) {
    tab.classList.toggle("active", tab === button);
    tab.setAttribute("aria-pressed", String(tab === button));
  }
  status.textContent = "Загрузка…";
  const container = element("div");
  body.replaceChildren(container);
  const selected = button.dataset.page;
  try {
    if (selected === "companies") await companies(container, token);
    else if (selected === "email-preferences") await preferences(container, token);
    else if (selected === "today") {
      const now = new Date();
      const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      const data = await api("today?" + new URLSearchParams({day, before: tomorrow.toISOString()}));
      element("h2", "Задачи и просроченные дела", container);
      table(container, ["Задача", "Срок"], data.tasks.map(x => [x.title, dateTime(x.due_at)]));
      element("h2", "Следующие шаги по инвесторам", container);
      table(container, ["Инвестор", "Действие", "Срок"], data.investors.map(x => [x.name, x.next_step, dateTime(x.next_step_at)]));
      element("p", `Запланированных звонков к этой дате: ${data.scheduled_calls}. Писем к ручной проверке: ${data.mail_review}.`, container);
    } else if (selected === "duplicates") {
      const {items} = await api("duplicates");
      element("p", "Одинаковые реквизиты у разных карточек. Компания и её контакт могут законно использовать один адрес.", container);
      table(container, ["Совпадение", "Значение", "Карточки"], items.map(x =>
        [x.field, x.value, x.records.map(r => `${r.kind} №${r.id}: ${r.name}`).join(" · ")]));
    } else if (selected === "reports") {
      const data = await api("reports");
      element("h2", "Синхронизация", container);
      element("p", `Последний загруженный интервал до: ${dateTime(data.sync.coverage_until)}. Последняя классификация: ${dateTime(data.sync.classified_at)}.`, container);
      element("p", `В очереди классификации: ${data.sync.pending}. Из них с ошибками и повтором: ${data.sync.retries}.`, container);
      element("h2", "Последние рассылки", container);
      const campaigns = element("div", null, container);
      const details = element("article", null, container);
      let selectedCampaign = 0;
      const delivery = {pending:"Не отправлялось", sending:"Отправляется", sent:"Принято SMTP",
        unknown:"Не подтверждено", excluded:"Исключён"};
      table(campaigns, ["Рассылка", "Адресаты", "Принято SMTP", "Не подтверждено", "Исключено", "Адресаты с копией Sent", "Ответившие"], data.items.map(x => {
        const open = element("button", x.name);
        open.type = "button";
        open.className = "button secondary";
        open.addEventListener("click", () => {
          const current = ++selectedCampaign;
          details.replaceChildren();
          element("h3", x.name, details);
          const more = element("button", "Показать ещё");
          more.type = "button";
          const load = async (after = 0) => {
            more.disabled = true;
            try {
              const page = await api(`reports/${x.id}?after=${after}`);
              if (current !== selectedCampaign || token !== generation) return;
              more.remove();
              table(details, ["Адресат", "Email", "Состояние", "Принято SMTP", "Копия Sent", "Ответов", "Ошибка"],
                page.items.map(r => [r.recipient_name,r.email,delivery[r.delivery_state],
                  dateTime(r.sent_at),r.sent_copy ? "Есть" : "—",r.replies,r.error_message]));
              if (page.next_after) {
                more.onclick = () => load(page.next_after);
                details.append(more);
              }
            } catch (error) { if (current === selectedCampaign && token === generation) status.textContent = error.message; }
            finally { more.disabled = false; }
          };
          load();
        });
        return [open, x.recipients, x.smtp, x.unknown, x.excluded, x.sent_copy, x.replies];
      }));
      element("h2", "Интерес к объектам", container);
      table(container, ["Объект", "Инвесторы", "Переговоры", "Сделки"], data.objects.map(x =>
        [x.title, x.investors, x.negotiations, x.deals]));
    } else if (selected === "activity") {
      const {items} = await api("activity");
      const kinds = {investor_reply_feedback:"Ручная оценка ответа", investor_ai_decision:"Решение по оценке AI",
        investor_no_response:"Истёк срок ожидания ответа", investor_mail_matched_manually:"Ручная привязка письма",
        test_email_sent:"Тестовое письмо", draft_recipient_excluded:"Адресат исключён из черновика",
        draft_recipient_restored:"Адресат возвращён в черновик", "Звонок: pending":"Звонок: к обзвону",
        "Звонок: reached":"Звонок: связались", "Звонок: no_answer":"Звонок: не ответил",
        "Звонок: invalid":"Звонок: неверный номер", "Звонок: do_not_call":"Звонок: не звонить"};
      table(container, ["Дата", "Действие", "Рассылка или контакт"], items.map(x => [dateTime(x.created_at), kinds[x.kind] || x.kind, x.label]));
    }
    if (token === generation) status.textContent = "";
  } catch (error) {
    if (token === generation) status.textContent = error.message;
  }
}

for (const button of buttons) button.addEventListener("click", () => page(button));
page(buttons[0]);

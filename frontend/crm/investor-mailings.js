(() => {
  const el = id => document.getElementById(id);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const labels = {neutral:"Нейтральный",unknown_ai:"Неопределённый",unrated:"Не оценён",cold:"Холодный",warm:"Тёплый",hot:"Горячий",awaiting_reply:"Ожидаем ответ",replied:"Ответил",no_response:"Нет ответа",refusal:"Отказ",pending:"Не отправлялось",sending:"Отправляется",sent:"Принято SMTP",unknown:"Результат отправки не подтверждён",excluded:"Исключён"};
  const options = (values, selected) => values.map(v => `<option value="${v}" ${v===selected?"selected":""}>${labels[v]}</option>`).join("");
  async function request(url, options={}) {
    const r = await fetch(url,{...options,credentials:"same-origin",headers:{"Content-Type":"application/json"}});
    const data=await r.json(); if(!r.ok) throw new Error(data.detail || "Ошибка сохранения"); return data;
  }
  const date = value => value ? new Date(value).toLocaleString("ru-RU") : "—";
  const aiLabel = v => labels[v === "unknown" ? "unknown_ai" : v] || "—";
  function recommendation(r) {
    if (!r.ai_suggested_temperature) return "";
    const confidence = r.ai_confidence == null ? "" : ` · ${Math.round(r.ai_confidence * 100)}%`;
    const decision = r.ai_decision === "accept" ? " · Принята" : r.ai_decision === "reject" ? " · Отклонена" : "";
    const buttons = r.ai_classified_at && !r.ai_decision ? `
      <button class="button secondary" type="button" data-ai="accept">Принять</button>
      <button class="button secondary" type="button" data-ai="reject">Отклонить</button>` : "";
    return `<div data-ai-recipient="${Number(r.recipient_id)}" data-ai-message="${Number(r.ai_message_id)}">
      <p><strong>${r.ai_classified_at ? "Рекомендация Qwen" : "Оценка по сроку ожидания"}</strong> · ${aiLabel(r.ai_suggested_temperature)}${confidence}${decision}<br>
      ${escape(r.ai_reason)}${r.ai_next_action ? `<br>${escape(r.ai_next_action)}` : ""}</p>
      ${buttons}<span data-action-result role="status"></span></div>`;
  }
  let generation=0;
  window.loadInvestorMailings = async () => {
    const token=++generation;
    const p=new URLSearchParams({scope:el("investorMailingScope").value,temperature:el("investorMailingTemperature").value,response:el("investorMailingResponse").value,q:el("investorMailingSearch").value.trim()});
    const data=await request(`/api/crm/investor-mailings?${p}`);if(token!==generation)return;
    el("investorMailingCount").textContent=`Адресатов: ${data.total}. Статус «Принято SMTP» не гарантирует доставку во входящие.`;
    el("investorMailingList").innerHTML=data.items.length?data.items.map(r=>`<details class="panel" style="margin:12px 0;padding:14px">
      <summary><strong>${escape(r.name)}</strong> · ${escape(r.email)} · ${labels[r.temperature] || "Не оценён"} · ${labels[r.response_status] || "Ожидаем ответ"}${r.needs_review ? " · Требуется проверка" : ""}</summary>
      <p>Ответов: ${Number(r.reply_count)} · Последний ответ: ${escape(date(r.last_reply_at))}${r.last_reply_subject ? ` · ${escape(r.last_reply_subject)}` : ""}</p>
      ${recommendation(r)}
      <details data-mail-history="${Number(r.recipient_id)}"><summary>История писем</summary><div data-mail-items></div>
        <button class="button secondary" type="button" data-mail-more>Загрузить письма</button><span data-mail-status role="status"></span>
      </details>
      <div class="table-wrap"><table><thead><tr><th>Рассылка</th><th>Тема</th><th>Результат</th><th>Подтверждённая отправка</th></tr></thead><tbody>${r.history.map(h=>`<tr><td>${escape(h.mailing_name)}</td><td>${escape(h.subject)}</td><td>${escape(labels[h.delivery_state] || h.delivery_state)}${h.error_message?`<br>${escape(h.error_message)}`:""}</td><td>${escape(date(h.confirmed_at))}</td></tr>`).join("")}</tbody></table></div>
      <form data-feedback="${Number(r.recipient_id)}">
        <p><label>Интерес <select name="temperature">${options(["unrated","cold","warm","hot"],r.manual_temperature ?? r.temperature)}</select></label>
        <label>Ответ <select name="response_status">${options(["awaiting_reply","replied","no_response","refusal"],r.response_status)}</select></label></p>
        <p><label>Комментарий<br><textarea name="notes" rows="3" maxlength="5000" style="width:100%">${escape(r.notes)}</textarea></label></p>
        <p><label>Следующий контакт <input name="next_step_at" type="datetime-local" value="${escape(r.next_step_at ? localDate(r.next_step_at) : "")}"></label></p>
        <button class="button primary" type="submit">Сохранить оценку</button><span role="status" data-result></span>
      </form></details>`).join(""):"<p>Отправленных писем пока нет. Чтобы увидеть подготовленных адресатов, выберите «Все адресаты, включая черновики».</p>";
  };
  function localDate(value) {const d=new Date(value);if(!Number.isFinite(d.getTime()))return "";return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
  el("investorMailingRefresh").onclick=()=>window.loadInvestorMailings().catch(e=>el("investorMailingCount").textContent=e.message);
  for(const id of ["investorMailingScope","investorMailingTemperature","investorMailingResponse"])el(id).onchange=el("investorMailingRefresh").onclick;
  el("investorMailingList").addEventListener("click", async event => {
    const button = event.target.closest("button[data-ai], button[data-mail-more], button[data-mail-link]");
    if (!button) return;
    button.disabled = true;
    let status;
    try {
      if (button.dataset.ai) {
        const review = button.closest("[data-ai-recipient]");
        status = review.querySelector("[data-action-result]");
        await request(`/api/crm/investor-mailings/${Number(review.dataset.aiRecipient)}/ai-decision`, {
          method: "POST", body: JSON.stringify({message_id: Number(review.dataset.aiMessage), decision: button.dataset.ai})
        });
        await window.loadInvestorMailings();
        return;
      }
      const history = button.closest("[data-mail-history]");
      status = history.querySelector("[data-mail-status]");
      if (button.dataset.mailLink) {
        const choice = button.closest("[data-match-message]");
        const candidate = choice.querySelector("select");
        if (!candidate.value) { status.textContent = "Выберите адресата."; return; }
        await request(`/api/crm/investor-mailings/${Number(candidate.value)}/resolve-mail`, {
          method: "POST", body: JSON.stringify({message_id: Number(choice.dataset.matchMessage)})
        });
        await window.loadInvestorMailings();
        return;
      }
      const params = button.dataset.before ? `?before_id=${Number(button.dataset.before)}` : "";
      const data = await request(`/api/crm/investor-mailings/${Number(history.dataset.mailHistory)}/mail${params}`);
      history.querySelector("[data-mail-items]").insertAdjacentHTML("beforeend", data.items.map(i => `
        <details><summary>${i.direction === "sent" ? "Исходящее" : "Входящее"} · ${escape(date(i.received_at))}
        · ${escape(i.subject || "Без темы")}${i.match_method === "ambiguous" ? " · Требуется проверка" : ""}</summary>
        <p>От: ${escape(i.sender.join(", "))}<br>Кому: ${escape(i.recipients.join(", "))}<br>Папка: ${escape(i.folder)}</p>
        <pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escape(i.body_text)}</pre>
        ${i.candidates?.length ? `<p data-match-message="${Number(i.id)}"><select aria-label="Кампания и адресат"><option value="">Выберите адресата</option>
          ${i.candidates.map(c => `<option value="${Number(c.id)}">${escape(c.email)} · ${escape(c.name)}</option>`).join("")}</select>
          <button class="button secondary" type="button" data-mail-link>Связать письмо</button></p>` : ""}</details>`).join(""));
      if (data.next_before_id) {
        button.dataset.before = data.next_before_id;
        button.textContent = "Загрузить ещё";
      } else {
        button.hidden = true;
      }
      status.textContent = data.items.length ? "" : "Связанных писем пока нет.";
    } catch (error) {
      if (status) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  el("investorMailingList").addEventListener("submit",async event=>{
    const f=event.target.closest("form[data-feedback]");if(!f)return;event.preventDefault();const button=f.querySelector("button"),result=f.querySelector("[data-result]");button.disabled=true;
    try {const data=new FormData(f);await request(`/api/crm/investor-mailings/${Number(f.dataset.feedback)}/feedback`,{method:"POST",body:JSON.stringify({temperature:data.get("temperature"),response_status:data.get("response_status"),notes:data.get("notes"),next_step_at:data.get("next_step_at")?new Date(data.get("next_step_at")).toISOString():null})});result.textContent=" Сохранено";await window.loadInvestorMailings();}
    catch(e){result.textContent=" "+e.message;}finally{button.disabled=false;}
  });
})();

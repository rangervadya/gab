"use strict";

const financeCharts = (() => {
  const formatMoney = new Intl.NumberFormat("ru-RU", {style: "currency", currency: "RUB"});
  const monthFormat = new Intl.DateTimeFormat("ru-RU", {month: "long", year: "numeric", timeZone: "UTC"});
  const charts = [];
  let selectedMonth;

  function append(parent, tag, value = "", className) {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    parent.append(node);
    return node;
  }

  function currentMonth() {
    const fields = new Intl.DateTimeFormat("en", {timeZone: "Europe/Moscow", year: "numeric", month: "2-digit"})
      .formatToParts(new Date());
    const parts = Object.fromEntries(fields.map(item => [item.type, item.value]));
    return parts.year + "-" + parts.month;
  }

  function summarize(records, month) {
    const total = {income: 0, expense: 0};
    let budget = null;
    let budgetDate = "";
    for (const {category, data} of records) {
      if (category !== "finance" || !data.due?.startsWith(month + "-") || !Number.isSafeInteger(data.amount)) continue;
      if (data.status === "budget") {
        if (data.due > budgetDate) {
          budget = data.amount;
          budgetDate = data.due;
        }
      } else if (data.status === "income" || data.status === "expense") {
        total[data.status] += data.amount;
      }
    }
    return {budget, ...total};
  }

  function destroy() {
    while (charts.length) charts.pop().destroy();
  }

  function chartArea(parent, title, caption) {
    const section = append(parent, "section", "", "finance-chart");
    append(section, "h3", title);
    const area = append(section, "div", "", "finance-canvas");
    const canvas = append(area, "canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", title + ". " + caption);
    append(section, "p", caption, "meta");
    return canvas;
  }

  function renderDetails(container, entries, month) {
    destroy();
    container.replaceChildren();
    const summary = summarize(entries, month);
    const {budget, income, expense} = summary;
    const metrics = append(container, "div", "", "finance-metrics");
    const items = [
      ["Приход", formatMoney.format(income / 100)],
      ["Расход", formatMoney.format(expense / 100)],
      ["Чистый поток", formatMoney.format((income - expense) / 100)],
      ["Бюджет", budget === null ? "Не задан" : formatMoney.format(budget / 100)],
    ];
    for (const [label, value] of items) {
      const tile = append(metrics, "div", "", "metric");
      append(tile, "span", label, "meta");
      append(tile, "strong", value);
    }
    if (budget === null && income === 0 && expense === 0) {
      append(container, "p", "За этот месяц пока нет операций.", "empty");
      return;
    }
    if (typeof Chart !== "function") {
      append(container, "p", "Не удалось загрузить графики. Итоги доступны выше.", "empty");
      return;
    }
    const grid = append(container, "div", "", "finance-charts");
    const style = getComputedStyle(document.documentElement);
    const text = style.getPropertyValue("--muted").trim() || "#a9bacb";
    const colors = {income: "#92e9c2", expense: "#c5a5f2", reserve: "#526c87", over: "#ff9f91"};
    if (income || expense) {
      const cash = chartArea(grid, "Приходы и расходы", "Доли от общего оборота за месяц.");
      const parts = [
        ["Приход", income, colors.income],
        ["Расход", expense, colors.expense],
      ].filter(([, value]) => value > 0);
      cash.setAttribute("aria-label", "Приход " + formatMoney.format(income / 100) +
        ". Расход " + formatMoney.format(expense / 100) + ".");
      charts.push(new Chart(cash, {
        type: "pie",
        data: {labels: parts.map(([label]) => label), datasets: [{
          data: parts.map(([, value]) => value / 100),
          backgroundColor: parts.map(([, , color]) => color),
          borderWidth: 0,
        }]},
        options: {responsive: true, maintainAspectRatio: false,
          plugins: {legend: {position: "bottom", labels: {color: text, usePointStyle: true}},
            tooltip: {callbacks: {label: item => {
              const percent = Math.round(item.parsed * 10000 / (income + expense));
              return item.label + ": " + formatMoney.format(item.parsed) + " · " + percent + "%";
            }}}}},
      }));
    } else {
      const block = append(grid, "section", "", "finance-chart");
      append(block, "h3", "Приходы и расходы");
      append(block, "p", "За этот месяц пока нет приходов и расходов.", "empty");
    }

    if (budget === null || budget === 0) {
      const block = append(grid, "section", "", "finance-chart");
      append(block, "h3", "Исполнение бюджета");
      append(block, "p", "Задайте бюджет за выбранный месяц, чтобы увидеть остаток и перерасход.", "empty");
      return;
    }

    const remaining = Math.max(0, budget - expense);
    const over = Math.max(0, expense - budget);
    const spent = Math.min(budget, expense);
    const percent = Math.round(expense / budget * 100);
    const number = append(grid, "section", "", "finance-chart");
    append(number, "h3", "Исполнение бюджета");
    append(number, "strong", percent.toLocaleString("ru-RU") + "%", "finance-percent");
    const box = append(number, "div", "", "finance-canvas");
    const canvas = append(box, "canvas");
    const note = over ? "Сверх бюджета " + formatMoney.format(over / 100) : "Остаток бюджета " + formatMoney.format(remaining / 100);
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", percent + "% бюджета израсходовано. " + note);
    append(number, "p", note, "meta");
    const segments = [
      ["Из бюджета", spent, colors.expense],
      ["Остаток", remaining, colors.reserve],
      ["Сверх бюджета", over, colors.over],
    ].filter(([, value]) => value > 0);
    charts.push(new Chart(canvas, {
      type: "doughnut",
      data: {labels: segments.map(([label]) => label), datasets: [{
        data: segments.map(([, value]) => value / 100),
        backgroundColor: segments.map(([, , color]) => color), borderWidth: 0,
      }]},
      options: {responsive: true, maintainAspectRatio: false, cutout: "70%",
        plugins: {legend: {position: "bottom", labels: {color: text, usePointStyle: true}},
          tooltip: {callbacks: {label: item => item.label + ": " + formatMoney.format(item.parsed)}}}},
    }));
  }

  function render(parent, entries, drawOperations) {
    const block = append(parent, "section", "", "finance-dashboard");
    const heading = append(block, "div", "", "section-head");
    append(heading, "h2", "Финансовая сводка");
    const label = append(heading, "label", "Месяц", "finance-month");
    const control = append(label, "select");
    const months = new Set([currentMonth(), ...entries.filter(row => row.category === "finance" && row.data.due)
      .map(row => row.data.due.slice(0, 7))]);
    for (const month of Array.from(months).sort().reverse()) {
      append(control, "option", monthFormat.format(new Date(month + "-01T00:00:00Z"))).value = month;
    }
    if (!months.has(selectedMonth)) selectedMonth = currentMonth();
    control.value = selectedMonth;
    const contents = append(block, "div");
    const operations = append(parent, "div");
    const update = () => {
      selectedMonth = control.value;
      renderDetails(contents, entries, selectedMonth);
      operations.replaceChildren();
      drawOperations(operations, selectedMonth);
    };
    control.onchange = update;
    update();
  }

  return {render, destroy, summarize};
})();

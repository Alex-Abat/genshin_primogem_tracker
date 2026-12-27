const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

// Форматирование чисел и единица расчета круток.
const number = (value) => new Intl.NumberFormat("ru-RU").format(Number(value) || 0);
const PRIMOS_PER_PULL = 160;
const weekday = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const status = document.querySelector("#status");
const storage = new window.TeyvatStorage.StorageManager(tg);
let state = null;
let storageType = "indexeddb";

// Начальное состояние создается при первом запуске или при отсутствии данных.
const defaults = () => ({
  userSettings: {},
  balance: 0,
  transactions: [],
  wishes: [],
  weeklyPlan: null,
  metadata: { schemaVersion: 2 }
});

function setStatus(text) {
  status.textContent = text;
}

function isoDate(date) {
  const local = new Date(date);
  local.setMinutes(local.getMinutes() - local.getTimezoneOffset());
  return local.toISOString().slice(0, 10);
}

function monday(date = new Date()) {
  const value = new Date(date);
  value.setHours(12, 0, 0, 0);
  const day = value.getDay();
  value.setDate(value.getDate() - (day === 0 ? 6 : day - 1));
  return value;
}

function makePlan(total, days, mode) {
  total = Number(total);
  days = Number(days);
  if (!Number.isFinite(total) || !Number.isInteger(total) || total < 0 ||
      !Number.isInteger(days) || days < 1) return [];

  if (mode === "equal") {
    const base = Math.floor(total / days);
    const remainder = total - base * days;
    return Array.from({ length: days }, (_, index) => base + (index < remainder ? 1 : 0));
  }

  const base = total / days;
  const lower = Math.max(0, Math.floor(base * 0.90));
  const upper = Math.ceil(base * 1.10);
  const remaining = total - lower * days;
  const capacity = upper - lower;

  if (remaining >= 0 && remaining <= capacity * days) {
    const plan = Array(days).fill(lower);
    let units = remaining;
    const indexes = Array.from({ length: days }, (_, index) => index);
    while (units > 0) {
      for (let i = indexes.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [indexes[i], indexes[j]] = [indexes[j], indexes[i]];
      }
      let changed = false;
      for (const index of indexes) {
        if (units <= 0) break;
        if (plan[index] < upper) {
          plan[index]++;
          units--;
          changed = true;
        }
      }
      if (!changed) break;
    }
    if (units === 0 && plan.reduce((sum, value) => sum + value, 0) === total &&
        plan.every((value) => value >= 0 && value >= lower && value <= upper)) {
      return plan;
    }
  }

  const baseValue = Math.floor(total / days);
  const remainder = total - baseValue * days;
  return Array.from({ length: days }, (_, index) => baseValue + (index < remainder ? 1 : 0));
}

async function persist(message) {
  try {
    await storage.save(state);
    if (message) setStatus(message);
  } catch (error) {
    setStatus(`Ошибка сохранения: ${error.message}. Старые данные не удалены.`);
    throw error;
  }
}

function recalculateBalance() {
  // Баланс восстанавливается по журналу операций, а не хранится как независимый источник истины.
  state.balance = state.transactions.reduce((sum, item) => sum + (Number(item.delta) || 0), 0);
  if (state.balance < 0) state.balance = 0;
  return state.balance;
}

function transactionDate(item) {
  return isoDate(new Date(item.time));
}

function actualByDay() {
  const result = {};
  state.transactions.forEach((item) => {
    const key = transactionDate(item);
    result[key] = (result[key] || 0) + (Number(item.delta) || 0);
  });
  return result;
}

function countedActual(plan, key, amount) {
  if (plan.excludedDate === key) {
    return Math.max(0, amount - (Number(plan.excludedAmount) || 0));
  }
  return amount;
}

async function rebalanceCarry() {
  // Перераспределяет план после прошедших дней и переноса недобора.
  const plan = state.weeklyPlan;
  if (!plan?.carry) return;
  const start = new Date(`${plan.startDate || plan.week}T12:00:00`);
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const offset = Math.round((today - start) / 86400000);
  if (offset <= 0 || offset >= plan.days) return;
  const marker = `carry:${plan.week}:${isoDate(today)}`;
  if (plan.rebalanceMarker === marker) return;
  const actual = actualByDay();
  let earned = 0;
  for (let index = 0; index < offset; index++) {
    const day = new Date(start);
    day.setDate(start.getDate() + index);
    const key = isoDate(day);
    earned += countedActual(plan, key, actual[key] || 0);
  }
  const remaining = Math.max(0, plan.pulls * PRIMOS_PER_PULL - earned);
  const targets = makePlan(remaining, plan.days - offset, plan.mode);
  for (let index = offset; index < plan.days; index++) {
    const day = new Date(start);
    day.setDate(start.getDate() + index);
    plan.targets[isoDate(day)] = targets[index - offset];
  }
  plan.rebalanceMarker = marker;
  await persist();
}

async function refresh() {
  recalculateBalance();
  document.querySelector("#balanceValue").textContent = number(state.balance);
  document.querySelector("#pullValue").textContent = `${number(Math.floor(state.balance / PRIMOS_PER_PULL))} целых круток`;
  renderGoal();
}

function renderGoal() {
  const title = document.querySelector("#goalTitle");
  const detail = document.querySelector("#goalDetail");
  const bar = document.querySelector("#goalBar");
  const list = document.querySelector("#dayList");
  list.innerHTML = "";
  const plan = state.weeklyPlan;
  if (!plan) {
    title.textContent = "План не создан";
    detail.textContent = "Создайте план для начала отсчёта";
    bar.style.width = "0%";
    document.querySelector("#goalPercent").textContent = "0%";
    list.innerHTML = '<div class="day-card">План появится здесь</div>';
    return;
  }
  const start = new Date(`${plan.startDate || plan.week}T12:00:00`);
  const planStart = isoDate(start);
  const total = plan.pulls * PRIMOS_PER_PULL;
  const actual = actualByDay();
  const net = Object.entries(actual).reduce((sum, [day, amount]) => {
    if (day >= planStart && day < isoDate(new Date(start.getFullYear(), start.getMonth(), start.getDate() + plan.days))) {
      sum += countedActual(plan, day, amount);
    }
    return sum;
  }, 0);
  title.textContent = `Цель: ${plan.pulls} круток\n${number(total)} примогемов`;
  detail.textContent = `Чистый прогресс: ${number(net)} / ${number(total)} · осталось ${number(Math.max(0, total - net))}`;
  const progressPercent = Math.max(0, Math.min(100, total > 0 ? net / total * 100 : 0));
  bar.style.width = `${progressPercent}%`;
  document.querySelector("#goalPercent").textContent = `${Math.round(progressPercent)}%`;

  for (let index = 0; index < plan.days; index++) {
    const day = new Date(start);
    day.setDate(start.getDate() + index);
    const key = isoDate(day);
    const planAmount = plan.targets?.[key] || 0;
    const factAmount = countedActual(plan, key, actual[key] || 0);
    const left = Math.max(0, planAmount - factAmount);
    const stateText = factAmount >= planAmount && planAmount > 0 ? "Выполнено" : (left ? `Осталось ${number(left)} прим.` : "Без цели");
    const card = document.createElement("div");
    card.className = "day-card";
    card.innerHTML = `<strong>${weekday[(day.getDay() + 6) % 7]}, ${day.toLocaleDateString("ru-RU")}</strong>
      <div>${number(factAmount)} / ${number(planAmount)} прим.</div><div>${stateText}</div>
      <div class="mini-progress"><div style="width:${Math.max(0, Math.min(100, planAmount ? factAmount / planAmount * 100 : 0))}%"></div></div>`;
    list.appendChild(card);
  }
}

async function addTransaction(delta, note) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    time: new Date().toISOString(),
    delta: Number(delta),
    note: String(note || "")
  };
  state.transactions.unshift(item);
  recalculateBalance();
  await persist();
  await refresh();
  setStatus(`${note}: ${delta >= 0 ? "+" : ""}${number(delta)} примогемов`);
}

document.querySelector("#addBalance").addEventListener("click", () => addTransaction(Number(document.querySelector("#amount").value), "Получено"));
document.querySelector("#spendBalance").addEventListener("click", async () => {
  const amount = Number(document.querySelector("#amount").value);
  if (amount > state.balance) {
    setStatus("Операция не выполнена: недостаточно примогемов");
    return;
  }
  await addTransaction(-amount, "Потрачено");
});
document.querySelector("#exactBalance").addEventListener("click", async () => {
  const value = prompt("Баланс примогемов в игре:", state.balance);
  if (value === null || value === "") return;
  const target = Math.max(0, Number(value) || 0);
  await addTransaction(target - state.balance, "Установка точного баланса");
});

document.querySelectorAll(".reward-grid button, .preset").forEach((button) => {
  button.addEventListener("click", () => addTransaction(Number(button.dataset.amount), button.dataset.name));
});
document.querySelectorAll(".custom-reward").forEach((button) => {
  button.addEventListener("click", () => {
    const value = prompt("Фактическое количество полученных примогемов:", button.dataset.default);
    if (value !== null && value !== "") addTransaction(Number(value), button.dataset.name);
  });
});

const goalDialog = document.querySelector("#goalDialog");
document.querySelector("#goalEdit").addEventListener("click", () => {
  const form = document.querySelector("#goalForm");
  const plan = state.weeklyPlan;
  if (plan) {
    form.elements.pulls.value = plan.pulls;
    form.elements.days.value = plan.days;
    form.elements.start.value = plan.startDate || plan.week;
    form.elements.spread.value = 10;
    form.elements.mode.value = plan.mode;
    form.elements.carry.checked = plan.carry;
    form.elements.includeToday.checked = plan.includeToday !== false;
  } else {
    form.elements.start.value = isoDate(new Date());
  }
  goalDialog.showModal();
});
document.querySelector("#saveGoal").addEventListener("click", async (event) => {
  event.preventDefault();
  const form = document.querySelector("#goalForm");
  if (!form.reportValidity()) return;
  const values = new FormData(form);
  const selected = new Date(`${values.get("start")}T12:00:00`);
  const weekStart = monday(selected);
  const days = 7;
  const pulls = Number(values.get("pulls"));
  const mode = values.get("mode");
  const includeToday = values.has("includeToday");
  const selectedDate = isoDate(selected);
  const todayDate = isoDate(new Date());
  const todayAmount = actualByDay()[selectedDate] || 0;
  const targets = {};
  makePlan(pulls * PRIMOS_PER_PULL, days, mode).forEach((target, index) => {
    const day = new Date(selected);
    day.setDate(selected.getDate() + index);
    targets[isoDate(day)] = target;
  });
  state.weeklyPlan = {
    week: isoDate(weekStart),
    startDate: isoDate(selected),
    pulls,
    days,
    spread: 10,
    mode,
    carry: values.has("carry"),
    includeToday,
    excludedDate: !includeToday && selectedDate === todayDate ? selectedDate : null,
    excludedAmount: !includeToday && selectedDate === todayDate ? todayAmount : 0,
    targets
  };
  await persist("План сохранён");
  goalDialog.close();
  await refresh();
});
document.querySelector("#goalDelete").addEventListener("click", async () => {
  if (!confirm("Удалить текущий план?")) return;
  state.weeklyPlan = null;
  await persist("План удалён");
  await refresh();
});



function historyDateLabel(date) {
  if (Number.isNaN(date.getTime())) return "Неизвестная дата";

  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);

  if (date.toDateString() === today.toDateString()) return "Сегодня";
  if (date.toDateString() === yesterday.toDateString()) return "Вчера";

  return date.toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric"
  });
}

async function openHistory() {
  const rows = document.querySelector("#historyRows");

  rows.replaceChildren();

  const transactions = Array.isArray(state.transactions)
    ? state.transactions.filter(item => !item.baseline)
    : [];

  const received = transactions
    .filter(item => Number(item.delta) > 0)
    .reduce((sum, item) => sum + Number(item.delta), 0);

  const spent = transactions
    .filter(item => Number(item.delta) < 0)
    .reduce((sum, item) => sum + Math.abs(Number(item.delta)), 0);

  document.querySelector("#historyReceived").textContent = `+${number(received)}`;
  document.querySelector("#historySpent").textContent = `−${number(spent)}`;
  document.querySelector("#historyCount").textContent = number(transactions.length);

  const filtered = transactions
    .filter(item => !item.baseline)
    .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = transactions.length
      ? "Операций с выбранным типом пока нет."
      : "История пока пуста. Добавленные операции появятся здесь.";
    rows.appendChild(empty);
  } else {
    let currentDate = null;
    let group = null;

    filtered.forEach(item => {
      const date = new Date(item.time);
      const dateKey = Number.isNaN(date.getTime())
        ? "unknown"
        : date.toDateString();

      if (dateKey !== currentDate) {
        currentDate = dateKey;
        group = document.createElement("section");
        group.className = "history-day";

        const heading = document.createElement("h3");
        heading.textContent = historyDateLabel(date);
        group.appendChild(heading);
        rows.appendChild(group);
      }

      const delta = Number(item.delta);
      const positive = delta >= 0;

      const card = document.createElement("article");
      card.className = `history-entry ${positive ? "positive" : "negative"}`;
      card.dataset.id = item.id;

      const icon = document.createElement("div");
      icon.className = "history-entry-icon";
      icon.textContent = positive ? "✦" : "↗";

      const details = document.createElement("div");
      details.className = "history-entry-details";

      const title = document.createElement("strong");
      title.className = "history-entry-title";
      title.textContent = item.note || "Без названия";

      const time = document.createElement("span");
      time.className = "history-entry-time";
      time.textContent = Number.isNaN(date.getTime())
        ? "Время неизвестно"
        : date.toLocaleTimeString("ru-RU", {
            hour: "2-digit",
            minute: "2-digit"
          });

      details.append(title, time);

      const amount = document.createElement("strong");
      amount.className = "history-entry-amount";
      amount.textContent = `${positive ? "+" : "−"}${number(Math.abs(delta))}`;

      const actions = document.createElement("div");
      actions.className = "history-entry-actions";

      const edit = document.createElement("button");
      edit.type = "button";
      edit.dataset.action = "edit";
      edit.textContent = "Изменить";

      const remove = document.createElement("button");
      remove.type = "button";
      remove.dataset.action = "delete";
      remove.textContent = "Удалить";
      remove.className = "danger";

      actions.append(edit, remove);
      card.append(icon, details, amount, actions);
      group.appendChild(card);
    });
  }

  const dialog = document.querySelector("#historyDialog");
  if (!dialog.open) dialog.showModal();
}


document.querySelector("#historyClear").addEventListener("click", async () => {
  if (!state || !Array.isArray(state.transactions)) return;

  if (!state.transactions.some(item => !item.baseline)) {
    alert("История уже пуста.");
    return;
  }

  if (!confirm("Удалить всю историю операций? Текущий баланс сохранится.")) return;

  const phrase = prompt('Для подтверждения введи: УДАЛИТЬ ИСТОРИЮ');
  if (phrase !== "УДАЛИТЬ ИСТОРИЮ") {
    alert("Фраза введена неверно. История не удалена.");
    return;
  }

  recalculateBalance();
  const savedBalance = state.balance;

  state.transactions = savedBalance > 0 ? [{
    id: `baseline-${Date.now()}`,
    time: new Date().toISOString(),
    delta: savedBalance,
    note: "Сохранённый баланс",
    baseline: true
  }] : [];

  await persist("История очищена. Баланс сохранён.");
  await refresh();
  await openHistory();
});

document.querySelector("#historyToggle").addEventListener("click", openHistory);

document.querySelector("#historyClose").addEventListener("click", () => {
  document.querySelector("#historyDialog").close();
});



document.querySelector("#historyRows").addEventListener("click", async event => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;

  const card = button.closest(".history-entry");
  if (!card) return;

  const item = state.transactions.find(entry => String(entry.id) === card.dataset.id);
  if (!item) return;

  if (button.dataset.action === "delete") {
    if (!confirm("Удалить эту операцию? Баланс будет пересчитан.")) return;

    state.transactions = state.transactions.filter(entry => entry.id !== item.id);
    recalculateBalance();
    await persist("Операция удалена");
    await refresh();
    await openHistory();
  }

  if (button.dataset.action === "edit") {
    const delta = prompt("Изменение примогемов:", item.delta);
    if (delta === null) return;

    const parsedDelta = Number(delta.trim().replace(",", "."));
    if (!delta.trim() || !Number.isFinite(parsedDelta)) {
      alert("Введи корректное числовое значение.");
      return;
    }

    const note = prompt("Название операции:", item.note || "");
    if (note === null) return;

    item.delta = parsedDelta;
    item.note = note.trim();

    recalculateBalance();
    await persist("Операция изменена");
    await refresh();
    await openHistory();
  }
});


function backupPayload() {
  return {
    app: "Teyvat Monitor",
    exportedAt: new Date().toISOString(),
    schemaVersion: 2,
    data: {
      userSettings: state.userSettings,
      balance: state.balance,
      transactions: state.transactions,
      wishes: state.wishes,
      weeklyPlan: state.weeklyPlan,
      metadata: state.metadata
    }
  };
}

document.querySelector("#exportJson").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(backupPayload(), null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `teyvat-monitor-${isoDate(new Date())}.json`;
  link.click();
  URL.revokeObjectURL(url);
});
document.querySelector("#importJson").addEventListener("click", () => document.querySelector("#importFile").click());
document.querySelector("#importFile").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const imported = JSON.parse(await file.text());
    const data = imported.data || imported;
    if (!data || !Array.isArray(data.transactions) || (data.wishes != null && !Array.isArray(data.wishes))) throw new Error("Некорректная структура резервной копии");
    if (data.transactions.some((item) => !item || !Number.isFinite(Number(item.delta)) || typeof item.time !== "string")) throw new Error("Некорректные операции");
    if (data.balance != null && !Number.isFinite(Number(data.balance))) throw new Error("Некорректный баланс");
    if (data.weeklyPlan != null && (typeof data.weeklyPlan !== "object" || data.weeklyPlan.week && typeof data.weeklyPlan.week !== "string")) throw new Error("Некорректный план");
    if (!confirm("Импортировать резервную копию? Текущие данные будут заменены.")) return;
    state = {
      userSettings: data.userSettings && typeof data.userSettings === "object" ? data.userSettings : {},
      balance: Number(data.balance) || 0,
      transactions: data.transactions,
      wishes: Array.isArray(data.wishes) ? data.wishes : [],
      weeklyPlan: data.weeklyPlan || null,
      metadata: { ...(data.metadata || {}), schemaVersion: 2 }
    };
    recalculateBalance();
    await persist("Резервная копия импортирована");
    await refresh();
  } catch (error) {
    setStatus(`Импорт не выполнен: ${error.message}`);
  } finally {
    event.target.value = "";
  }
});

async function initialize() {
  // Выбираем Telegram DeviceStorage либо резервное браузерное IndexedDB.
  try {
    storageType = await storage.initialize();
  } catch (error) {
    storageType = "indexeddb";
  }
  const fallback = defaults();
  let loaded;
  try {
    loaded = await storage.load();
  } catch (error) {
    setStatus(`Устройство хранения недоступно: ${error.message}. Используется резервный режим браузера.`);
    const browser = new window.TeyvatStorage.StorageManager(null);
    await browser.initialize();
    storage.adapter = browser.adapter;
    storageType = "indexeddb";
    loaded = await browser.load();
  }
  state = { ...fallback, ...loaded };
  let carryError = null;
  try {
    await rebalanceCarry();
  } catch (error) {
    carryError = error;
  }
  if (carryError) setStatus(`Ошибка сохранения переноса плана: ${carryError.message}. Старые данные не удалены.`);
  else if (storageType === "telegram") setStatus("Хранилище: Telegram DeviceStorage");
  else setStatus("Хранилище: IndexedDB (режим браузера)");
  await refresh();
}

initialize();

// Telegram Mini App: добавление ярлыка на главный экран
(() => {
  const tg = window.Telegram?.WebApp;
  const button = document.querySelector("#addHomeScreen");

  if (!tg || !button) return;

  if (
    typeof tg.addToHomeScreen !== "function" ||
    typeof tg.checkHomeScreenStatus !== "function" ||
    typeof tg.onEvent !== "function"
  ) {
    return;
  }

  function showAdded() {
    button.hidden = false;
    button.textContent = "Добавлено";
    button.disabled = true;
  }

  tg.onEvent("homeScreenChecked", (event) => {
    const status = event?.status;

    if (status === "unsupported") {
      button.hidden = true;
      return;
    }

    if (status === "added") {
      showAdded();
      return;
    }

    if (status === "missed" || status === "unknown") {
      button.hidden = false;
      button.disabled = false;
      button.textContent = "На экран";
    }
  });

  tg.onEvent("homeScreenAdded", () => {
    showAdded();
  });

  button.addEventListener("click", () => {
    tg.addToHomeScreen();
  });

  tg.checkHomeScreenStatus();
})();



// Переключение темы: Авто / Светлая / Тёмная
(() => {
    const root = document.documentElement;
    const button = document.querySelector("#themeToggle");
    const telegram = window.Telegram?.WebApp;
    const isTelegram = Boolean(telegram?.initData);
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const storageKey = "teyvat-monitor-theme";

    const modes = ["auto", "light", "dark"];
    const icons = {
        auto: "◐",
        light: "☀",
        dark: "☾"
    };
    const labels = {
        auto: "Авто",
        light: "Светлая",
        dark: "Тёмная"
    };

    let mode = "auto";

    try {
        const saved = localStorage.getItem(storageKey);
        if (modes.includes(saved)) mode = saved;
    } catch (error) {
        console.warn("Не удалось прочитать настройку темы:", error);
    }

    function getSystemTheme() {
        if (isTelegram && telegram.colorScheme) {
            return telegram.colorScheme;
        }

        return media.matches ? "light" : "dark";
    }

    function updateTheme() {
        const theme = mode === "auto" ? getSystemTheme() : mode;
        root.dataset.theme = theme;

        if (button) {
            button.textContent = icons[mode];
            button.title = `Тема: ${labels[mode]}`;
            button.setAttribute("aria-label", `Тема: ${labels[mode]}`);
        }
    }

    function saveMode() {
        try {
            localStorage.setItem(storageKey, mode);
        } catch (error) {
            console.warn("Не удалось сохранить настройку темы:", error);
        }
    }

    button?.addEventListener("click", () => {
        const currentIndex = modes.indexOf(mode);
        mode = modes[(currentIndex + 1) % modes.length];

        saveMode();
        updateTheme();
    });

    media.addEventListener?.("change", () => {
        if (mode === "auto" && !isTelegram) updateTheme();
    });

    if (typeof media.addListener === "function" && !media.addEventListener) {
        media.addListener(() => {
            if (mode === "auto" && !isTelegram) updateTheme();
        });
    }

    if (telegram && typeof telegram.onEvent === "function") {
        telegram.onEvent("themeChanged", () => {
            if (mode === "auto") updateTheme();
        });
    }

    updateTheme();
})();

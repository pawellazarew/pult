import { createAssistant } from "./assistant.js";
const bridge = window.parent.pultFlows;
const english = bridge?.language === "en";
const messages = {
  "Параметры": "Parameters",
  "успех": "success",
  "Порядок блоков": "Block order",
  "Порядок переходов": "Transition order",
  "Чат": "Chat",
  "Чат с агентом": "Agent chat",
  "Провайдер агента": "Agent provider",
  "Сообщения": "Messages",
  "Что изменить в потоке?": "What should change in this workflow?",
  "Применить к черновику": "Apply to draft",
  "Отклонить": "Discard",
  "Отправить": "Send",
  "Агент": "Agent",
  "Вы": "You",
  "Добавлено": "Added",
  "Изменено": "Modified",
  "Удалено": "Removed",
  "Что изменилось": "Show changes",
  "Предпросмотр изменений": "Preview changes",
  "Черновик изменился. Отправьте новое поручение.": "The draft changed. Send a new request.",
  "Агент готовит ответ…": "Waiting for the agent…",
  "Агент вернул другой поток.": "The agent returned a different workflow.",
  "Изменения применены к черновику.": "Changes applied to the draft.",
  "Предложение отклонено.": "Proposal discarded.",
  "Сначала примените или отклоните предложение.": "Apply or discard the proposal first.",

  "Попытка шага": "Step attempt",
  "Данные попытки": "Attempt details",
  "Снимок флоу": "Workflow snapshot",
  "Последняя попытка шага": "Latest step attempt",
  "Исходный JSON": "Source JSON",
  "Полный журнал": "Full log",
  "Попытка": "Attempt",
  "Настройки шага": "Step configuration",
  "Маршрут": "Route",
  "Статус": "Status",
  "Ошибка · назначен повтор": "Failed · retry scheduled",
  "Снимок и данные попыток не сохранены": "Snapshot and attempt data were not recorded",
  Инспектор: "Inspector",
  Параллельно: "Parallel",
  "Выход ошибки": "Error output",
  "Вход следующего блока получит объект ошибки с причиной и номером попытки.":
    "The next block receives an error object with the cause and attempt number.",
  Ветка: "Branch",
  "Добавить ветку": "Add branch",
  "Удалить ветку": "Remove branch",
  Ждать: "Wait for",
  "Все ветки": "All branches",
  "Первый результат": "First result",
  "Первый успех": "First success",
  "При ошибке ветки": "On branch failure",
  "На выход ошибки": "Route to error output",
  "Вернуть результат ветки": "Return branch result",
  "Каждая ветка получает один и тот же вход. Результаты идут в порядке веток.":
    "Each branch receives the same input. Results follow branch order.",
  "Первый завершившийся подпоток определяет результат, даже если завершился ошибкой.":
    "The first branch to finish determines the result, including a failure.",
  "Первый успешный подпоток даёт результат. Если все ветки упадут, причины попадут на выход ошибки.":
    "The first successful branch supplies the result. If all branches fail, their errors reach the error output.",
  "Ошибка направляется на выход ошибки блока.":
    "A branch failure is routed to the block’s error output.",
  "Каждая ветка возвращает {ok: true, value} или {ok: false, error}.":
    "Each branch returns {ok: true, value} or {ok: false, error}.",
  "Сохраните другой поток, чтобы добавить его как ветку.":
    "Save another workflow to add it as a branch.",
  "Нет в библиотеке": "Missing from library",
  Отменён: "Cancelled",

  Старт: "Start",
  Результат: "Result",
  Передача: "Pass through",
  Значение: "Value",
  Поле: "Field",
  Условие: "Condition",
  "Решение в Inbox": "Inbox decision",
  "Вопрос для Inbox": "Inbox question",
  "Продолжить выполнение?": "Continue this workflow?",
  "При любом решении": "For either decision",
  "При одобрении": "If approved",
  "При отклонении": "If declined",
  "Ожидает решения": "Awaiting decision",
  "Решение получено": "Decision received",
  "Одобрено": "Approved",
  "Отклонено": "Declined",
  "Попытка отсутствует в журнале": "Attempt missing from run history",
  существует: "exists",
  содержит: "contains",
  "Не задано": "Unset",
  "Явная ошибка": "Explicit failure",
  Цикл: "Loop",
  Ошибка: "Error",
  Подпоток: "Subflow",
  Модель: "Model",
  Готово: "Done",
  "Проверка завершилась ошибкой": "Check failed",
  "Новый поток": "New workflow",
  "Сохранить •": "Save •",
  Сохранить: "Save",
  ошибка: "error",
  да: "yes",
  нет: "no",
  Вход: "Input",
  Выход: "Output",
  "Выберите вход блока": "Select a block input",
  "Сохранённые потоки появятся здесь.": "Saved workflows appear here.",
  "Введите число": "Enter a number",
  "Название блока": "Block name",
  "Тип входа": "Input type",
  "Тип выхода": "Output type",
  "Значение JSON": "JSON value",
  "Путь к полю": "Field path",
  Сравнение: "Compare",
  "Сравнивать с JSON": "Compare with JSON",
  "Число повторов": "Iterations",
  "Сообщение ошибки": "Error message",
  "Вызывать поток": "Run workflow",
  "Выберите поток": "Choose workflow",
  "Сессия модели": "Model session",
  "Выберите сессию": "Choose session",
  Промпт: "Prompt",
  "Повторов при ошибке": "Retries after error",
  "Задержка повтора, мс": "Retry delay, ms",
  "Удалить блок": "Delete block",
  Переход: "Transition",
  "Из блока": "From block",
  "В блок": "To block",
  Метка: "Label",
  Исход: "Outcome",
  Включён: "Enabled",
  Приоритет: "Priority",
  "Передать поле": "Forward field",
  Фильтр: "Filter",
  "Путь фильтра": "Filter path",
  Оператор: "Operator",
  "Значение фильтра JSON": "JSON filter value",
  "Удалить переход": "Delete transition",
  "Настройки потока": "Workflow settings",
  Название: "Name",
  "Вход запуска · JSON": "Run input · JSON",
  "Соедините выход одного блока со входом другого. Нажмите на линию, чтобы настроить переход.":
    "Connect a block output to another block input. Click a line to configure its transition.",
  "Исправьте JSON в настройках блока или перехода":
    "Correct the JSON in the block or transition settings",
  "Ожидается JSON потока с id, name, nodes и edges":
    "Expected workflow JSON with id, name, nodes and edges",
  "Некорректный блок ": "Invalid block ",
  "Некорректный переход": "Invalid transition",
  Готов: "Ready",
  "Оставить несохранённые изменения?": "Discard unsaved changes?",
  "Поток сохранён": "Workflow saved",
  " · копия": " · copy",
  "Поток импортирован. Сохраните его для вызова из других потоков.":
    "Workflow imported. Save it to call it from another workflow.",
  Свернуть: "Collapse",
  Развернуть: "Expand",
  "В работе": "Running",
  Повтор: "Retry",
  "В очереди": "Queued",
  Прерван: "Interrupted",
  "Требуется сверка": "Needs reconciliation",
  "Результат  ": "Result  ",
  "Вход запуска должен содержать корректный JSON":
    "Run input must contain valid JSON",
  "История запусков": "Run history",
  "Редактор потоков": "Workflow editor",
  Потоки: "Flows",
  "Открыть поток": "Open workflow",
  Новый: "New",
  Импорт: "Import",
  Экспорт: "Export",
  Запустить: "Run",
  Блоки: "Blocks",
  Подпотоки: "Subflows",
  "Холст графа": "Workflow canvas",
  Переходы: "Transitions",
  Отдалить: "Zoom out",
  Приблизить: "Zoom in",
  "Вписать граф": "Fit workflow",
  Вписать: "Fit",
  "Журнал запуска": "Execution log",
};
const t = (text) => (english ? (messages[text] ?? text) : text);
if (english) {
  document.documentElement.lang = "en";
  document.title = t(document.title);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const n = walker.currentNode;
    const text = n.textContent.trim();
    if (text) n.textContent = n.textContent.replace(text, t(text));
  }
  for (const n of document.querySelectorAll("[title],[aria-label]"))
    for (const key of ["title", "aria-label"])
      if (n.hasAttribute(key)) n.setAttribute(key, t(n.getAttribute(key)));
}
const $ = (id) => document.getElementById(id);
const api = (method, path, body) => bridge.request(method, path, body);
const uid = () => crypto.randomUUID();
// Simple 24px outline icons use the same stroke treatment as Pult controls.
const paths = {
  start: "M7 4l13 8-13 8z",
  end: "M6 6h12v12H6z",
  pass: "M4 12h16m-6-6 6 6-6 6",
  constant: "M7 4H4v16h3m10-16h3v16h-3M9 10h6m-6 4h6",
  pick: "M4 5h16M4 12h8m-8 7h8m5-10 3 3-3 3",
  approval: "M3 5h18v12H9l-6 4zM8 11l3 3 5-6",
  condition: "M5 20v-7a5 5 0 0 1 5-5h8m-4-4 4 4-4 4M5 14c0 3 2 4 5 4h8",
  parallel: "M4 12h4m0 0V5h8m-3-3 3 3-3 3M8 12v7h8m-3-3 3 3-3 3",
  loop: "M3 10a8 8 0 0 1 13-4l4 3m0-6v6h-6M21 14a8 8 0 0 1-13 4l-4-3m0 6v-6h6",
  fail: "M12 3 2 20h20zM12 9v4m0 3v.1",
  flow: "M3 4h6v6H3zM15 14h6v6h-6zM6 10v7h9",
  model: "M6 6h12v12H6zM9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4",
  palette: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  assistant: "M3 4h18v13H9l-6 4zM7 9h10m-10 4h6",
  inspector: "M3 4h18v16H3zM13 4v16",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  fit: "M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6",
  import: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  export: "M12 15V3m-5 5 5-5 5 5M4 16v5h16v-5",
};
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "ic");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}
function glyph(kind) {
  const holder = el("span", "glyph");
  holder.dataset.kind = kind;
  holder.append(icon(kind));
  return holder;
}
const kinds = {
  start: t("Старт"),
  end: t("Результат"),
  pass: t("Передача"),
  constant: t("Значение"),
  pick: t("Поле"),
  condition: t("Условие"),
  approval: t("Решение в Inbox"),
  loop: t("Цикл"),
  parallel: t("Параллельно"),
  fail: t("Ошибка"),
  flow: t("Подпоток"),
  model: t("Модель"),
};
const types = ["any", "string", "number", "boolean", "object", "array", "null"];
const outcomes = ["success", "error", "true", "false"];
const ops = ["equals", "contains", "exists", "gt"];
const defaults = {
  constant: { value: t("Готово") },
  pick: { path: "value" },
  approval: { question: t("Продолжить выполнение?") },
  condition: { path: "value", op: "exists" },
  loop: { limit: 3 },
  parallel: { branches: [], wait: "all", onBranchError: "fail" },
  fail: { message: t("Проверка завершилась ошибкой") },
  model: { model: "", prompt: "" },
  flow: { flowId: "" },
};
const newNode = (kind, x, y) => ({
  id: uid(),
  kind,
  label: kinds[kind],
  x,
  y,
  inputType: "any",
  outputType: "any",
  config: structuredClone(defaults[kind] || {}),
});
function sample() {
  const a = newNode("start", 0, 0),
    b = newNode("pass", 230, 0),
    c = newNode("end", 460, 0);
  return {
    id: uid(),
    name: t("Новый поток"),
    nodes: [a, b, c],
    edges: [link(a, b), link(b, c)],
  };
}
function link(a, b) {
  return {
    id: uid(),
    from: a.id,
    to: b.id,
    on: "success",
    enabled: true,
    priority: 0,
  };
}
let graph = sample(),
  library = [],
  selected = null,
  pending = null,
  scale = 1,
  offset = { x: 48, y: 110 },
  dirty = false;
let input = "{}",
  states = {},
  runToken = 0,
  noticeTimer,
  invalid = new Set();
function el(tag, cls, txt) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
}
function button(text, fn, cls) {
  const b = el(
    "button",
    cls?.includes("socket")
      ? cls
      : ["btn", cls === "danger" ? "btn-danger" : "", cls || ""].join(" "),
    text,
  );
  b.onclick = fn;
  return b;
}
function info(msg) {
  $("notice").textContent = msg;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($("notice").textContent = ""), 5000);
}
const draftKey = "pult.workflow.draft.v1";
function changed() {
  assistant.invalidate();
  if (displayedRun) {
    // An editable draft and its historic revision can share the same graph ID.
    if (Object.keys(states).length) {
      states = {};
      draw();
    }
    syncAttemptActions();
  }
  try {
    localStorage.setItem(draftKey, JSON.stringify(graph));
  } catch (err) {
    info(err.message);
  }
  dirty = true;
  $("save").textContent = t("Сохранить •");
}
function resetDirty() {
  try {
    localStorage.removeItem(draftKey);
  } catch {}
  dirty = false;
  $("save").textContent = t("Сохранить");
}
function pos(e) {
  const r = $("board").getBoundingClientRect();
  return {
    x: (e.clientX - r.left - offset.x) / scale,
    y: (e.clientY - r.top - offset.y) / scale,
  };
}
function view() {
  $("world").style.transform =
    "translate(" + offset.x + "px," + offset.y + "px) scale(" + scale + ")";
  $("zoom").textContent = Math.round(scale * 100) + "%";
}
function zoomAt(k, x, y) {
  autoFit = false;
  const s = Math.max(0.18, Math.min(2.5, scale * k));
  offset.x = x - ((x - offset.x) * s) / scale;
  offset.y = y - ((y - offset.y) * s) / scale;
  scale = s;
  view();
}
let autoFit = true;
// Stored x/y positions are independent of display preferences. Expand the card
// and its connection anchors together when the user requests a larger font.
let cardWidth = 168,
  cardHeight = 76;
function syncCardSize() {
  const font =
    parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue(
        "--ui-font-size",
      ),
    ) || 14;
  const extra = Math.max(0, font - 14);
  cardWidth = 168 + extra * 5;
  cardHeight = 76 + extra * 6;
  document.body.style.setProperty("--card-w", cardWidth + "px");
  document.body.style.setProperty("--card-h", cardHeight + "px");
  wires();
  if (autoFit) fit();
}

function fit() {
  autoFit = true;
  const nodes = assistant.preview()?.layout(cardWidth, cardHeight) ?? graph.nodes;
  const ax = nodes.map((n) => n.x),
    ay = nodes.map((n) => n.y),
    r = $("board").getBoundingClientRect();
  if (!ax.length) return;
  const x = Math.min(...ax),
    y = Math.min(...ay),
    w = Math.max(...ax) - x + cardWidth,
    h = Math.max(...ay) - y + cardHeight;
  scale = Math.max(
    0.18,
    Math.min(1.15, (r.width - 54) / w, (r.height - 85) / h),
  );
  offset = {
    x: (r.width - w * scale) / 2 - x * scale,
    y: (r.height - h * scale) / 2 - y * scale,
  };
  view();
}
function portY(node, side) {
  const offset = side === "error" ? 24 : node.kind === "approval" && side === "true" ? -24 : 0;
  return node.y + cardHeight / 2 + offset;
}
function wires() {
  const svg = $("wires");
  svg.replaceChildren();
  function elem(tag, attrs) {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.append(n);
    return n;
  }
  const counts = new Map();
  const preview = assistant.preview();
  const nodes = preview?.layout(cardWidth, cardHeight) ?? graph.nodes;
  for (const e of preview?.edges.items ?? graph.edges) {
    const change = preview?.edges.changes.get(e.id)?.kind;
    const a = nodes.find((n) => n.id === e.from),
      b = nodes.find((n) => n.id === e.to);
    if (!a || !b) continue;
    const x = a.x + cardWidth,
      y = portY(a, e.on),
      xx = b.x,
      yy = portY(b, "in"),
      k = Math.max(45, Math.abs(xx - x) * 0.42);
    const key = JSON.stringify([e.from, e.to]),
      index = counts.get(key) || 0;
    counts.set(key, index + 1);
    const bend = index * 32;
    const d =
      xx <= x && Math.abs(y - yy) < 85
        ? `M ${x} ${y} C ${x + 60} ${y} ${x + 60} ${y + 85 + bend} ${x} ${y + 85 + bend} L ${xx} ${yy + 85 + bend} C ${xx - 60} ${yy + 85 + bend} ${xx - 60} ${yy} ${xx} ${yy}`
        : `M ${x} ${y} C ${x + k} ${y + bend} ${xx - k} ${yy + bend} ${xx} ${yy}`;
    elem("path", {
      d,
      ...(change ? { "data-change": change } : {}),
      class:
        "wire " + "route-" + e.on + " " + (e.id === selected ? "active" : ""),
      opacity: e.enabled === false ? 0.35 : 1,
    });
    const hit = elem("path", { d, class: "hit" });
    hit.onpointerdown = (ev) => ev.stopPropagation();
    if (!preview) hit.onclick = () => choose(e.id);
    const label = e.label || (a.kind === "approval"
      ? {true: t("Одобрено"), false: t("Отклонено"), success: t("При любом решении"), error: t("ошибка")}
      : {error: t("ошибка"), true: t("да"), false: t("нет")})[e.on];
    const txt = [change && assistant.labels[change], label].filter(Boolean).join(" · ");
    if (txt) {
      const p = hit.getPointAtLength(hit.getTotalLength() * 0.5);
      const caption = elem("text", {
        x: p.x,
        y: p.y - 6,
        class: "edge-label route-" + e.on,
        "font-size": 11,
        "text-anchor": "middle",
        "pointer-events": "none",
      });
      caption.textContent = txt;
      if (change) {
        const overlapsCard = () => {
          const rect = caption.getBBox();
          return nodes.some((n) => rect.x < n.x + cardWidth + 4 &&
            rect.x + rect.width > n.x - 4 && rect.y < n.y + cardHeight &&
            rect.y + rect.height > n.y - 20);
        };
        if (overlapsCard()) {
          caption.textContent = label || "";
          if (!label || overlapsCard()) caption.remove();
        }
      }
    }
  }
}
function showPanel(name) {
  const wasPreview = assistant.preview();
  document.body.dataset.panel = name || "";
  $("assistant").hidden = name !== "assistant";
  if (wasPreview !== assistant.preview()) { draw(); fit(); }
  for (const id of ["palette", "inspector", "assistant"])
    $("toggle-" + id).setAttribute("aria-expanded", String(id === name));
}
for (const id of ["palette", "inspector"]) {
  const b = $("toggle-" + id);
  b.title = b.textContent.trim();
  b.setAttribute("aria-label", b.title);
  b.prepend(icon(id));
  b.onclick = () => showPanel(document.body.dataset.panel === id ? null : id);
}
$("toggle-assistant").prepend(icon("assistant"));
$("toggle-assistant").onclick = () => {
  const opening = $("assistant").hidden;
  showPanel(opening ? "assistant" : null);
  if (opening) {
    clearTimeout(noticeTimer);
    $("notice").textContent = "";
    $("assistant-input").focus();
  }
};
function choose(id, panel = id ? "inspector" : null) {
  showPanel(panel);
  selected = id;
  pending = null;
  draw();
  inspect();
}
function connect(to) {
  if (!pending) {
    choose(to);
    return;
  }
  const a = graph.nodes.find((n) => n.id === pending.id),
    b = graph.nodes.find((n) => n.id === to),
    e = link(a, b);
  if (["error", "true", "false"].includes(pending.side)) e.on = pending.side;
  else if (a.kind === "condition" || a.kind === "loop")
    e.on = graph.edges.some((v) => v.from === a.id && v.on === "true")
      ? "false"
      : "true";
  graph.edges.push(e);
  changed();
  // Keep the compact canvas accessible for the next connection. Clicking a wire opens its settings.
  choose(e.id, null);
}
function drag(ev, move, finish) {
  let moved = false;
  const start = { x: ev.clientX, y: ev.clientY };
  const onmove = (e) => {
    const dx = e.clientX - start.x,
      dy = e.clientY - start.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    if (moved) move(dx, dy);
  };
  const stop = (e) => {
    window.removeEventListener("pointermove", onmove);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    finish(moved, e);
  };
  window.addEventListener("pointermove", onmove);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
}
// Keep the preview in sync with the values the flow engine uses, including
// defaults for imported graphs which omit optional configuration.
function actionSummary(node) {
  const c = node.config;
  const path = c.path || t("Вход");
  switch (node.kind) {
    case "approval":
      return c.question;
    case "constant":
      return JSON.stringify(c.value) ?? t("Не задано");
    case "pick":
      return path;
    case "condition": {
      if (c.op === "exists") return path + " " + t("существует");
      const operator = { equals: "=", gt: ">", contains: t("содержит") }[c.op ?? "equals"];
      return [path, operator || c.op, JSON.stringify(c.value) ?? t("Не задано")].join(" ");
    }
    case "loop":
      return t("Число повторов") + " · " + (c.limit ?? 1);
    case "parallel":
      return (c.branches?.length ?? 0) + " · " + (waitLabels[c.wait ?? "all"] ?? c.wait);
    case "model":
      return [c.model || t("Выберите сессию"), c.prompt].filter(Boolean).join(" · ");
    case "flow":
      return library.find((child) => child.id === c.flowId)?.name
        || c.flowId || t("Выберите поток");
    case "fail":
      return c.message || t("Явная ошибка");
    default:
      return "";
  }
}
function draw() {
  $("nodes").replaceChildren();
  const preview = assistant.preview();
  for (const n of preview?.layout(cardWidth, cardHeight) ?? graph.nodes) {
    const box = el("div", "node" + (selected === n.id ? " sel" : ""));
    box.tabIndex = 0;
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", n.label);
    box.title = n.label;
    box.style.left = n.x + "px";
    box.style.top = n.y + "px";
    const caption = el("div", "caption");
    caption.append(
      el("b", "", n.label),
      el("small", "", n.inputType + " → " + n.outputType),
    );
    const summary = actionSummary(n);
    if (summary && summary !== n.label) {
      caption.append(el("small", "action-summary", summary));
      box.title = n.label + "\n" + summary;
      box.setAttribute("aria-description", summary);
    }
    box.append(glyph(n.kind), caption);
    if (preview) {
      box.tabIndex = -1;
      const change = preview.nodes.changes.get(n.id)?.kind;
      if (change) {
        box.dataset.change = change;
        const label = assistant.labels[change];
        box.append(el("span", "change-label", label));
        box.setAttribute("aria-label", n.label + " · " + label);
      }
      $("nodes").append(box);
      continue;
    }
    const sockets =
      n.kind === "end" ? ["in"] : n.kind === "start" ? ["out"] : ["in", "out"];
    if (n.kind === "approval") sockets.splice(1, 1, "true", "false");
    sockets.push("error");
    for (const side of sockets) {
      const s = button(
        "",
        () => (side === "in" ? connect(n.id) : startLink(n.id, side)),
        "socket " +
          side +
          (pending?.id === n.id && side === pending.side ? " pending" : ""),
      );
      s.title =
        { in: t("Вход"), out: t("Выход"), error: t("Выход ошибки"), true: t("При одобрении"), false: t("При отклонении") }[side] +
        " · " +
        n.label;
      s.setAttribute("aria-label", s.title);
      if (side === "error") s.append(icon("fail"));
      if (side === "true" || side === "false") s.textContent = side === "true" ? "✓" : "×";
      s.onpointerdown = (e) => {
        e.stopPropagation();
        if (side !== "in") {
          let guide;
          drag(
            e,
            (dx, dy) => {
              if (!guide) {
                guide = document.createElementNS(
                  "http://www.w3.org/2000/svg",
                  "path",
                );
                guide.setAttribute(
                  "class",
                  side === "error" ? "wire route-error" : "wire active",
                );
                $("wires").append(guide);
              }
              const p = pos({
                clientX: e.clientX + dx,
                clientY: e.clientY + dy,
              });
              const x = n.x + cardWidth,
                y = portY(n, side);
              guide.setAttribute(
                "d",
                `M ${x} ${y} C ${x + 48} ${y} ${p.x - 48} ${p.y} ${p.x} ${p.y}`,
              );
            },
            (m, up) => {
              guide?.remove();
              if (m) {
                const target = document
                  .elementFromPoint(up.clientX, up.clientY)
                  ?.closest(".socket.in");
                if (target) {
                  pending = { id: n.id, side };
                  connect(target.dataset.id);
                }
              }
            },
          );
        }
      };
      s.dataset.id = n.id;
      box.append(s);
    }
    if (states[n.id]) {
      box.dataset.status = states[n.id];
      box.append(
        el("span", "state", statusNames[states[n.id]] || states[n.id]),
      );
    }
    box.onkeydown = (e) => {
      if (e.target === box && e.key === "Enter") choose(n.id);
    };
    box.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const x = n.x,
        y = n.y;
      drag(
        e,
        (dx, dy) => {
          n.x = Math.round(x + dx / scale);
          n.y = Math.round(y + dy / scale);
          box.style.left = n.x + "px";
          box.style.top = n.y + "px";
          wires();
        },
        (m) => {
          if (m) changed();
          choose(n.id);
        },
      );
    };
    $("nodes").append(box);
  }
  wires();
  view();
}
function startLink(id, side) {
  showPanel(null);
  pending = pending?.id === id && pending.side === side ? null : { id, side };
  draw();
  if (pending) info(t("Выберите вход блока"));
}
function add(kind, child) {
  const board = $("board").getBoundingClientRect(),
    p = pos({
      clientX: board.left + board.width * 0.45,
      clientY: board.top + board.height * 0.52,
    });
  while (
    graph.nodes.some(
      (n) => Math.abs(n.x - p.x) < 140 && Math.abs(n.y - p.y) < 66,
    )
  )
    p.y += 84;
  const n = newNode(kind, Math.round(p.x), Math.round(p.y));
  if (child) {
    n.config.flowId = child.id;
    n.label = child.name;
  }
  graph.nodes.push(n);
  changed();
  choose(n.id);
}
function menu() {
  const sel = $("library");
  sel.replaceChildren();
  for (const g of [graph, ...library.filter((g) => g.id !== graph.id)])
    sel.add(new Option(g.name, g.id));
  const list = $("children");
  list.replaceChildren();
  for (const g of library.filter((g) => g.id !== graph.id)) {
    const b = button(g.name, () => add("flow", g));
    b.prepend(glyph("flow"));
    list.append(b);
  }
  if (!list.children.length)
    list.append(el("small", "", t("Сохранённые потоки появятся здесь.")));
}
const storedInput = new Map();
function field(root, title, value, onChange, opts = {}) {
  const label = el("label", "field", title),
    tag = opts.options ? "select" : opts.multi ? "textarea" : "input",
    f = el(tag);
  f.setAttribute("aria-label", title);
  if (opts.options)
    for (const o of opts.options) {
      const [val, txt] = Array.isArray(o) ? o : [o, o];
      f.add(new Option(txt, val));
    }
  if (opts.multi) f.rows = opts.multi;
  if (opts.number) f.type = "number";
  f.value = value ?? "";
  const id = JSON.stringify([graph.id, selected, title]);
  if (invalid.has(id)) f.value = storedInput.get(id);
  const apply = () => {
    try {
      const val = opts.json
        ? JSON.parse(f.value)
        : opts.number
          ? Number(f.value)
          : f.value;
      if (opts.number && !Number.isFinite(val)) throw Error(t("Введите число"));
      onChange(val);
      f.setCustomValidity("");
      invalid.delete(id);
      storedInput.delete(id);
      if (!opts.runtime) changed();
    } catch (err) {
      invalid.add(id);
      storedInput.set(id, f.value);
      f.setCustomValidity(err.message);
      f.reportValidity();
    }
  };
  f.addEventListener(opts.options ? "change" : "input", apply);
  label.append(f);
  root.append(label);
  return f;
}
const clearInvalid = () => {
  storedInput.clear();
  invalid.clear();
};
const json = (v) => JSON.stringify(v ?? null, null, 2);
const waitLabels = {
  all: t("Все ветки"),
  first: t("Первый результат"),
  firstSuccess: t("Первый успех"),
};
function parallelFields(root, config) {
  const flows = library.filter((g) => g.id !== graph.id);
  const choices = flows.map((g) => [g.id, g.name]);
  const branches = Array.isArray(config.branches) ? config.branches : [];
  const repaint = () => {
    changed();
    draw();
    inspect();
  };
  branches.forEach((id, index) => {
    const row = el("div", "branch-row");
    root.append(row);
    const options = [["", t("Выберите поток")], ...choices];
    if (id && !flows.some((g) => g.id === id))
      options.push([id, t("Нет в библиотеке") + " · " + id]);
    field(
      row,
      t("Ветка") + " " + (index + 1),
      id,
      (v) => {
        config.branches[index] = v;
        draw();
      },
      { options },
    );
    const rm = button(
      "",
      () => {
        branches.splice(index, 1);
        repaint();
      },
      "btn-ghost",
    );
    rm.append(icon("minus"));
    rm.title = t("Удалить ветку") + " " + (index + 1);
    rm.setAttribute("aria-label", rm.title);
    row.append(rm);
  });
  const addBranch = button(t("Добавить ветку"), () => {
    config.branches = [...branches, flows[0].id];
    repaint();
  });
  addBranch.prepend(icon("plus"));
  addBranch.disabled = !flows.length;
  root.append(addBranch);
  if (!flows.length)
    root.append(
      el(
        "p",
        "muted",
        t("Сохраните другой поток, чтобы добавить его как ветку."),
      ),
    );
  const wait = config.wait || "all";
  field(
    root,
    t("Ждать"),
    wait,
    (v) => {
      config.wait = v;
      draw();
      inspect();
    },
    { options: Object.entries(waitLabels) },
  );
  const mode = config.onBranchError || "fail";
  const policy = field(
    root,
    t("При ошибке ветки"),
    mode,
    (v) => {
      config.onBranchError = v;
      inspect();
    },
    {
      options: [
        ["fail", t("На выход ошибки")],
        ["continue", t("Вернуть результат ветки")],
      ],
    },
  );
  policy.disabled = wait === "firstSuccess";
  const hints = {
    all: t(
      "Каждая ветка получает один и тот же вход. Результаты идут в порядке веток.",
    ),
    first: t(
      "Первый завершившийся подпоток определяет результат, даже если завершился ошибкой.",
    ),
    firstSuccess: t(
      "Первый успешный подпоток даёт результат. Если все ветки упадут, причины попадут на выход ошибки.",
    ),
  };
  const details = [hints[wait]];
  if (!policy.disabled)
    details.push(
      mode === "fail"
        ? t("Ошибка направляется на выход ошибки блока.")
        : t(
            "Каждая ветка возвращает {ok: true, value} или {ok: false, error}.",
          ),
    );
  root.append(el("p", "muted", details.join(" ")));
}
function inspect() {
  const side = $("inspector");
  side.replaceChildren();
  const n = graph.nodes.find((n) => n.id === selected),
    e = graph.edges.find((e) => e.id === selected);
  const f = (...args) => field(side, ...args);
  if (n) {
    side.append(el("h2", "", kinds[n.kind]));
    const attemptButton = button(t("Последняя попытка шага"), () => openLatest(graph.id, n.id));
    attemptButton.id = "open-step-attempt";
    side.append(attemptButton);
    syncAttemptActions();
    f(t("Название блока"), n.label, (v) => {
      n.label = v;
      draw();
    });
    for (const [key, title] of [
      ["inputType", t("Тип входа")],
      ["outputType", t("Тип выхода")],
    ]) {
      if (n.kind === "approval" && key === "outputType") continue;
      f(
        title,
        n[key],
        (v) => {
          n[key] = v;
          if (n.kind === "approval") n.outputType = v;
          draw();
        },
        { options: types },
      );
    }
    const c = n.config;
    const cfg = (key, title, opts = {}) =>
      f(title, opts.json ? json(c[key]) : c[key], (v) => {
        c[key] = v;
        draw();
      }, opts);
    if (n.kind === "approval") cfg("question", t("Вопрос для Inbox"), {multi: 2});
    if (n.kind === "parallel") parallelFields(side, c);
    if (n.kind === "constant")
      cfg("value", t("Значение JSON"), { json: true, multi: 3 });
    if (["pick", "condition"].includes(n.kind)) cfg("path", t("Путь к полю"));
    if (n.kind === "condition") {
      cfg("op", t("Сравнение"), { options: ops });
      cfg("value", t("Сравнивать с JSON"), { json: true, multi: 2 });
    }
    if (n.kind === "loop") cfg("limit", t("Число повторов"), { number: true });
    if (n.kind === "fail") cfg("message", t("Сообщение ошибки"));
    if (n.kind === "flow")
      cfg("flowId", t("Вызывать поток"), {
        options: [
          ["", t("Выберите поток")],
          ...library
            .filter((g) => g.id !== graph.id)
            .map((g) => [g.id, g.name]),
        ],
      });
    if (n.kind === "model") {
      cfg(
        "model",
        t("Сессия модели"),
        sessions.length
          ? {
              options: [
                ["", t("Выберите сессию")],
                ...[
                  ...new Set(
                    [c.model, ...sessions.map((s) => s.name)].filter(Boolean),
                  ),
                ].map((name) => [name, name]),
              ],
            }
          : {},
      );
      cfg("prompt", t("Промпт"), { multi: 5 });
    }
    cfg("retries", t("Повторов при ошибке"), { number: true });
    cfg("delayMs", t("Задержка повтора, мс"), { number: true });
    side.append(
      button(
        t("Удалить блок"),
        () => {
          graph.nodes = graph.nodes.filter((v) => v !== n);
          graph.edges = graph.edges.filter(
            (v) => v.from !== n.id && v.to !== n.id,
          );
          clearInvalid();
          changed();
          choose(null);
        },
        "danger",
      ),
    );
  } else if (e) {
    side.append(el("h2", "", t("Переход")));
    const sourceRoutes = () => {
      const kind = graph.nodes.find((n) => n.id === e.from)?.kind;
      return kind === "end"
        ? ["error"]
        : ["condition", "loop", "approval"].includes(kind)
          ? outcomes
          : ["success", "error"];
    };
    for (const [k, title] of [
      ["from", t("Из блока")],
      ["to", t("В блок")],
    ])
      f(
        title,
        e[k],
        (v) => {
          e[k] = v;
          if (k === "from" && !sourceRoutes().includes(e.on))
            e.on = sourceRoutes()[0];
          wires();
          if (k === "from") inspect();
        },
        {
          options: graph.nodes
            .filter((n) => k === "from" || n.kind !== "start")
            .map((n) => [n.id, n.label]),
        },
      );
    f(t("Метка"), e.label, (v) => {
      e.label = v;
      wires();
    });
    f(
      t("Исход"),
      e.on,
      (v) => {
        e.on = v;
        wires();
        inspect();
      },
      { options: graph.nodes.find(n => n.id === e.from)?.kind === "approval"
          ? sourceRoutes().map(route => [route, t({true: "При одобрении", false: "При отклонении", success: "При любом решении", error: "Выход ошибки"}[route])])
          : sourceRoutes() },
    );
    if (e.on === "error")
      side.append(
        el(
          "p",
          "muted",
          t(
            "Вход следующего блока получит объект ошибки с причиной и номером попытки.",
          ),
        ),
      );
    f(
      t("Включён"),
      e.enabled !== false ? t("да") : t("нет"),
      (v) => {
        e.enabled = v === t("да");
        wires();
      },
      { options: [t("да"), t("нет")] },
    );
    f(t("Приоритет"), e.priority || 0, (v) => (e.priority = v), {
      number: true,
    });
    f(t("Передать поле"), e.path, (v) => (e.path = v));
    f(
      t("Фильтр"),
      e.condition ? t("да") : t("нет"),
      (v) => {
        if (v === t("да")) e.condition = { path: "", op: "exists" };
        else delete e.condition;
        inspect();
      },
      { options: [t("нет"), t("да")] },
    );
    if (e.condition) {
      f(t("Путь фильтра"), e.condition.path, (v) => (e.condition.path = v));
      f(t("Оператор"), e.condition.op, (v) => (e.condition.op = v), {
        options: ops,
      });
      f(
        t("Значение фильтра JSON"),
        json(e.condition.value),
        (v) => (e.condition.value = v),
        { multi: 2, json: true },
      );
    }
    side.append(
      button(
        t("Удалить переход"),
        () => {
          graph.edges = graph.edges.filter((v) => v !== e);
          clearInvalid();
          changed();
          choose(null);
        },
        "danger",
      ),
    );
  } else {
    side.append(el("h2", "", t("Настройки потока")));
    f(t("Название"), graph.name, (v) => {
      graph.name = v;
      menu();
    });
    f(t("Вход запуска · JSON"), input, (v) => (input = v), {
      multi: 5,
      runtime: true,
    });
    side.append(
      el(
        "p",
        "muted",
        t(
          "Соедините выход одного блока со входом другого. Нажмите на линию, чтобы настроить переход.",
        ),
      ),
    );
  }
  if (selected)
    side.append(button(t("Настройки потока"), () => choose(null, "inspector")));
}
function guard() {
  if (invalid.size)
    throw Error(t("Исправьте JSON в настройках блока или перехода"));
}
function validate(g) {
  if (
    !g ||
    typeof g.id !== "string" ||
    typeof g.name !== "string" ||
    !Array.isArray(g.nodes) ||
    !Array.isArray(g.edges)
  )
    throw Error(t("Ожидается JSON потока с id, name, nodes и edges"));
  const ids = new Set();
  for (const n of g.nodes) {
    if (
      !n ||
      typeof n.id !== "string" ||
      ids.has(n.id) ||
      !Object.hasOwn(kinds, n.kind) ||
      !Number.isFinite(n.x) ||
      !Number.isFinite(n.y) ||
      !types.includes(n.inputType) ||
      !types.includes(n.outputType) ||
      typeof n.label !== "string" ||
      !n.config ||
      typeof n.config !== "object" ||
      Array.isArray(n.config)
    )
      throw Error(t("Некорректный блок ") + (n?.label || ""));
    ids.add(n.id);
  }
  const all = new Set(ids);
  for (const e of g.edges) {
    if (
      !e ||
      typeof e.id !== "string" ||
      all.has(e.id) ||
      !ids.has(e.from) ||
      !ids.has(e.to) ||
      !outcomes.includes(e.on)
    )
      throw Error(t("Некорректный переход"));
    all.add(e.id);
  }
  return g;
}
async function refresh() {
  library = await api("GET", "/api/library");
  menu();
  draw();
}
function open(g, isDirty = false, keepChat = false) {
  graph = structuredClone(validate(g));
  if (!keepChat) assistant.reset();
  clearInvalid();
  pending = null;
  selected = null;
  showPanel(keepChat ? "assistant" : null);
  runToken++;
  resetRunView();
  $("run").disabled = false;
  isDirty ? changed() : resetDirty();
  draw();
  inspect();
  menu();
  fit();
}
const proceed = () =>
  !dirty || window.confirm(t("Оставить несохранённые изменения?"));
function handler(fn) {
  return async (ev) => {
    try {
      await fn(ev);
    } catch (err) {
      info(err.message || String(err));
    }
  };
}
for (const id of [
  "new",
  "import",
  "export",
  "save",
  "run",
  "minus",
  "plus",
  "fit",
  "togglelog",
]) {
  const b = $(id);
  b.classList.add("btn");
  if (
    ["new", "import", "export", "minus", "plus", "fit", "togglelog"].includes(
      id,
    )
  )
    b.classList.add("btn-ghost");
  const name = {
    new: "plus",
    run: "start",
    import: "import",
    export: "export",
    minus: "minus",
    plus: "plus",
    fit: "fit",
  }[id];
  if (name) {
    if (id === "run") b.title = b.textContent.trim();
    if (["new", "import", "export"].includes(id)) {
      const label = b.textContent.trim();
      b.setAttribute("aria-label", label);
      b.title = label;
      b.replaceChildren(el("span", "action-label", label));
    }
    if (id === "minus" || id === "plus") b.replaceChildren();
    b.prepend(icon(name));
  }
}
for (const [kind, name] of Object.entries(kinds)) {
  const b = button("", () => add(kind));
  b.title = name;
  b.setAttribute("aria-label", name);
  b.append(glyph(kind), el("span", "palette-label", name));
  $("kinds").append(b);
}
$("library").onchange = handler((e) => {
  const g = library.find((v) => v.id === e.target.value);
  if (g && proceed()) open(g);
  else menu();
});
$("new").onclick = () => {
  if (proceed()) open(sample(), true);
};
$("save").onclick = handler(async () => {
  guard();
  validate(graph);
  const saved = JSON.stringify(graph);
  await api("PUT", "/api/library", JSON.parse(saved));
  if (saved === JSON.stringify(graph)) resetDirty();
  await refresh();
  info(t("Поток сохранён"));
});
$("export").onclick = handler(() => {
  guard();
  const blob = new Blob([json(graph)], { type: "application/json" }),
    url = URL.createObjectURL(blob),
    a = el("a");
  a.href = url;
  a.download = (graph.name || "flow") + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$("import").onclick = () => $("file").click();
$("file").onchange = handler(async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const g = validate(JSON.parse(await file.text()));
  if (proceed()) {
    if (library.some((v) => v.id === g.id)) {
      g.id = uid();
      g.name += t(" · копия");
    }
    open(g, true);
    info(t("Поток импортирован. Сохраните его для вызова из других потоков."));
  }
});
$("fit").onclick = fit;
for (const [id, step] of [
  ["minus", 0.8],
  ["plus", 1.25],
])
  $(id).onclick = () =>
    zoomAt(step, $("board").clientWidth / 2, $("board").clientHeight / 2);
$("board").onwheel = (e) => {
  e.preventDefault();
  const r = $("board").getBoundingClientRect();
  zoomAt(Math.exp(-e.deltaY * 0.002), e.clientX - r.left, e.clientY - r.top);
};
$("board").onpointerdown = (e) => {
  const x = offset.x,
    y = offset.y;
  if (e.target.closest(".tools")) return;
  drag(
    e,
    (dx, dy) => {
      autoFit = false;
      offset = { x: x + dx, y: y + dy };
      view();
    },
    (m) => {
      if (!m && $("assistant").hidden) choose(null);
    },
  );
};
$("togglelog").onclick = () => {
  const full = document.querySelector(".console").classList.toggle("expanded");
  $("togglelog").textContent = full ? t("Свернуть") : t("Развернуть");
};
const statusNames = {
  waiting_decision: t("Ожидает решения"),
  decision_resolved: t("Решение получено"),
  running: t("В работе"),
  succeeded: t("Готово"),
  success: t("Готово"),
  completed: t("Готово"),
  failed: t("Ошибка"),
  error: t("Ошибка"),
  retrying: t("Повтор"),
  queued: t("В очереди"),
  traversed: t("Переход"),
  interrupted: t("Прерван"),
  needs_reconciliation: t("Требуется сверка"),
  cancelled: t("Отменён"),
};
let currentRunId = null;
let attempts = new Map();
let snapshotFlows = new Map();
let displayedRun = null;
const latestByNode = new Map();
const nodeKey = (flowId, nodeId) => JSON.stringify([flowId, nodeId]);
function isRunGraph() {
  return displayedRun?.snapshot?.graph && JSON.stringify(displayedRun.snapshot.graph) === JSON.stringify(graph);
}
function openLatest(flowId, nodeId) {
  const id = latestByNode.get(nodeKey(flowId, nodeId));
  if (!id) return;
  picker.value = id;
  $("run-snapshot").open = false;
  showAttempt();
  $("attempt-detail").scrollTop = 0;
  picker.focus();
}
function syncAttemptActions() {
  const button = $("open-step-attempt");
  if (button) button.hidden = !(isRunGraph() && latestByNode.has(nodeKey(graph.id, selected)));
  if ($("run-snapshot").open)
    for (const button of $("snapshot-content").querySelectorAll("[data-node-key]"))
      button.disabled = !latestByNode.has(button.dataset.nodeKey);
}
function renderSnapshot() {
  const container = $("snapshot-content");
  if (container.childElementCount || !displayedRun?.snapshot) return;
  for (const flow of snapshotFlows.values()) {
    container.append(el("h3", "", flow.name || flow.id));
    const nodes = el("ul");
    const graphNodes = Array.isArray(flow.nodes) ? flow.nodes.filter(Boolean) : [];
    const graphEdges = Array.isArray(flow.edges) ? flow.edges.filter(Boolean) : [];
    for (const node of graphNodes) {
      const row = el("li");
      const action = button(node.label || node.id, () => openLatest(flow.id, node.id), "btn-ghost");
      action.dataset.nodeKey = nodeKey(flow.id, node.id);
      action.title = t("Последняя попытка шага");
      row.append(action);
      const routes = graphEdges.filter((edge) => edge.from === node.id && edge.enabled !== false);
      if (routes.length) {
        const links = routes.map((edge) => {
          const destination = graphNodes.find((entry) => entry.id === edge.to);
          return [edge.label || edge.on, destination?.label || edge.to].filter(Boolean).join(" · ");
        });
        row.append(document.createTextNode(" → " + links.join(", ")));
      }
      nodes.append(row);
    }
    container.append(nodes);
  }
  const raw = el("details");
  raw.append(el("summary", "", t("Исходный JSON")));
  raw.ontoggle = () => {
    if (raw.open && !raw.querySelector("pre")) raw.append(el("pre", "", json(displayedRun.snapshot)));
  };
  container.append(raw);
}
const picker = $("attempt-picker");

function resetRunView() {
  currentRunId = null;
  displayedRun = null;
  attempts.clear();
  latestByNode.clear();
  snapshotFlows.clear();
  syncAttemptActions();
  picker.replaceChildren(new Option(t("Полный журнал"), ""));
  $("run-tools").hidden = true;
  $("run-snapshot").open = false;
  $("snapshot-content").replaceChildren();
  $("attempt-detail").hidden = true;
  $("attempt-detail").textContent = "";
  $("log").hidden = false;
  $("log").replaceChildren();
  history.value = "";
  $("status").dataset.status = "idle";
  $("status").textContent = t("Готов");
  if (Object.keys(states).length) {
    states = {};
    draw();
  }
}

function attemptLabel(event, ordinal) {
  const branch = event.branchPath?.map((index) => index + 1).join(".");
  const flow = snapshotFlows.get(event.flowId);
  return [
    String(ordinal) + ".",
    branch && t("Ветка") + " " + branch,
    event.depth && (flow?.name || event.flowId),
    event.nodeLabel || event.nodeId,
    t("Попытка") + " " + event.attempt,
  ].filter(Boolean).join(" · ");
}

function edgeName(flow, event) {
  const edge = flow?.edges.find((entry) => entry.id === event.edgeId);
  if (!edge) return event.edgeLabel || event.edgeId;
  const name = (id) => flow.nodes.find((node) => node.id === id)?.label || id;
  return [event.edgeLabel || edge.label, name(edge.from) + " → " + name(edge.to),
    edge.condition && json(edge.condition)].filter(Boolean).join(" · ");
}

function showAttempt() {
  const entries = attempts.get(picker.value);
  const panel = $("attempt-detail");
  panel.hidden = !entries;
  $("log").hidden = !!entries;
  if (!entries) return;
  const [start] = entries;
  const flow = snapshotFlows.get(start.flowId);
  const node = flow?.nodes.find((entry) => entry.id === start.nodeId);
  const lines = [];
  const field = (label, value) => lines.push(t(label), value, "");
  const state = entries.filter((event) => event.status !== "traversed").at(-1);
  if (state) field("Статус", state.status === "retrying"
    ? t("Ошибка · назначен повтор") : statusNames[state.status] || state.status);
  const failure = entries.find((event) => ["failed", "retrying"].includes(event.status) && event.message);
  if (failure) field("Ошибка", failure.message);
  const route = entries.find((event) => event.route)?.route;
  if (route) field("Маршрут", route);
  for (const event of entries) {
    if (event.status === "waiting_decision") field("Вопрос для Inbox", event.question);
    if (event.status === "decision_resolved") lines.push(t(event.approved ? "Одобрено" : "Отклонено"), "");
    if (Object.hasOwn(event, "input")) field("Вход", json(event.input));
    if (Object.hasOwn(event, "output")) field("Выход", json(event.output));
    if (event.edgeId) field("Переход", edgeName(flow, event));
    if (event.message && event !== failure) lines.push(event.message, "");
  }
  if (node) field("Настройки шага", json(node.config));
  const content = lines.join("\n").trimEnd();
  if (panel.textContent !== content) panel.textContent = content;
}
picker.onchange = () => {
  showAttempt();
  $("attempt-detail").scrollTop = 0;
};
$("run-snapshot").ontoggle = () => {
  if ($("run-snapshot").open) {
    renderSnapshot();
    syncAttemptActions();
  }
};

function showRun(data) {
  const events = Array.isArray(data.events) ? data.events : [];
  if (currentRunId !== data.runId) {
    resetRunView();
    currentRunId = data.runId;
    if (!Array.from(history.options).some((option) => option.value === currentRunId))
      history.add(runOption(data));
    history.value = currentRunId;
  }
  displayedRun = data;
  $("run-tools").hidden = false;
  $("run-snapshot").hidden = !data.snapshot;
  snapshotFlows = new Map(
    data.snapshot ? [data.snapshot.graph, ...data.snapshot.flows].map((flow) => [flow.id, flow]) : [],
  );
  attempts = new Map();
  const nextStates = {};
  const matchesEditor = isRunGraph();
  const rows = [];
  for (const ev of events) {
    if (ev.attemptId) {
      if (!attempts.has(ev.attemptId)) {
        attempts.set(ev.attemptId, []);
        latestByNode.set(nodeKey(ev.flowId, ev.nodeId), ev.attemptId);
        if (picker.options.length <= attempts.size)
          picker.add(new Option(attemptLabel(ev, attempts.size), ev.attemptId));
      }
      attempts.get(ev.attemptId).push(ev);
    }
    const state = statusNames[ev.status] || ev.status || "";
    if (
      matchesEditor && ev.nodeId && ev.flowId === graph.id &&
      ["running", "waiting_decision", "decision_resolved", "succeeded", "failed", "retrying", "cancelled"].includes(ev.status)
    ) nextStates[ev.nodeId] = ev.status;
    const owner = snapshotFlows.get(ev.flowId);
    rows.push([
      ev.time,
      Number.isInteger(ev.branchIndex) && t("Ветка") + " " +
        (ev.branchPath?.map((index) => index + 1).join(".") || ev.branchIndex + 1) + " · " +
        (ev.branchLabel || ev.branchFlowId),
      ev.depth && "↳ " + (owner?.name || ev.flowId),
      ev.nodeLabel || owner?.nodes.find((n) => n.id === ev.nodeId)?.label || ev.nodeId,
      ev.edgeId && edgeName(owner, ev), state, ev.attempt && "#" + ev.attempt, ev.message,
    ].filter(Boolean).join("  "));
  }
  if (!data.snapshot) rows.unshift(t("Снимок и данные попыток не сохранены"));
  if (data.error) rows.push(typeof data.error === "string" ? data.error : json(data.error));
  if (data.output !== undefined) rows.push(t("Результат  ") + json(data.output));
  const log = $("log");
  const content = rows.join("\n");
  if (log.textContent !== content) {
    const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 2;
    log.textContent = content;
    if (follow && !log.hidden) log.scrollTop = log.scrollHeight;
  }
  syncAttemptActions();
  picker.hidden = !attempts.size;
  if (picker.value) showAttempt();
  $("status").dataset.status = data.status;
  $("status").textContent = statusNames[data.status] || data.status;
  if (JSON.stringify(states) !== JSON.stringify(nextStates)) {
    states = nextStates;
    draw();
  }
}
async function watch(id, token, targetAttempt) {
  try {
    for (;;) {
      const data = await api("GET", "/api/runs/" + encodeURIComponent(id));
      if (token !== runToken) return;
      showRun(data);
      if (targetAttempt) {
        if (!attempts.has(targetAttempt)) throw Error(t("Попытка отсутствует в журнале"));
        picker.value = targetAttempt;
        $("run-snapshot").open = false;
        document.querySelector(".console").classList.add("expanded");
        $("togglelog").textContent = t("Свернуть");
        showAttempt();
        $("attempt-detail").scrollTop = 0;
        picker.focus();
        targetAttempt = null;
      }
      if (!["running", "queued", "pending"].includes(data.status)) break;
      await new Promise((r) => setTimeout(r, 350));
    }
  } finally {
    if (token === runToken) $("run").disabled = false;
  }
}
$("run").onclick = handler(async () => {
  guard();
  validate(graph);
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    choose(null, "inspector");
    throw Error(t("Вход запуска должен содержать корректный JSON"));
  }
  const token = ++runToken;
  resetRunView();
  $("status").dataset.status = "running";
  $("status").textContent = statusNames.running;
  $("run").disabled = true;
  try {
    const { runId } = await api("POST", "/api/run", { graph, input: payload });
    await watch(runId, token);
    await historyList();
  } catch (err) {
    if (token === runToken) {
      $("status").dataset.status = "failed";
      $("status").textContent = statusNames.failed;
      $("log").textContent = err.message;
    }
    throw err;
  } finally {
    if (token === runToken) $("run").disabled = false;
  }
});
const history = el("select");
history.setAttribute("aria-label", t("История запусков"));
history.style.width = "auto";
history.style.maxWidth = "200px";
$("togglelog").before(history);
function runOption(run) {
  return new Option([
    run.graphName || run.graphId, run.time || run.runId, statusNames[run.status] || run.status,
  ].filter(Boolean).join(" · "), run.runId);
}
let listRequest = 0;
async function historyList() {
  const request = ++listRequest;
  const runs = await api("GET", "/api/runs");
  if (request !== listRequest) return;
  // A slow list response may predate a newly launched or selected run.
  const selectedOption = history.selectedOptions[0];
  const id = selectedOption?.value || "";
  const options = runs.map(runOption);
  if (id && !options.some((option) => option.value === id)) options.unshift(selectedOption);
  history.replaceChildren(new Option(t("История запусков"), ""), ...options);
  history.value = id;
}
history.onchange = handler(async () => {
  const id = history.value;
  const token = ++runToken;
  resetRunView();
  $("run").disabled = false;
  if (id) {
    history.value = id;
    await watch(id, token);
    if (token === runToken) await historyList();
  }
});
window.addEventListener("keydown", (e) => {
  if (
    window !== window.parent &&
    (e.metaKey || e.ctrlKey) &&
    [",", "n", "k"].includes(e.key.toLowerCase())
  ) {
    e.preventDefault();
    window.parent.postMessage(
      {
        type: "pult:flow-shortcut",
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      },
      "*",
    );
    return;
  }
  if (e.key === "Escape") {
    const chatWasOpen = !$("assistant").hidden;
    choose(null);
    if (chatWasOpen) $("toggle-assistant").focus();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
    e.preventDefault();
    $("save").click();
  }
});
function crash(message, stack) {
  try {
    Promise.resolve(
      api("POST", "/api/crash", {
        message: String(message),
        stack: String(stack || ""),
      }),
    ).catch(() => {});
  } catch {}
}
window.addEventListener("error", (e) => crash(e.message, e.error?.stack));
window.addEventListener("unhandledrejection", (e) =>
  crash(e.reason?.message || e.reason, e.reason?.stack),
);
const assistant = createAssistant({
  $, t, api, validate, guard, getGraph: () => graph,
  applyGraph: (proposal) => open(proposal, true, true),
  repaint: () => { draw(); fit(); },
});
for (const id of ["run", "save", "export"]) {
  $(id).addEventListener("click", (event) => {
    if (!assistant.preview()) return;
    event.stopImmediatePropagation();
    info(t("Сначала примените или отклоните предложение."));
  }, true);
}
let sessions = [];
async function init() {
  let draft;
  try {
    const raw = localStorage.getItem(draftKey);
    if (raw) draft = validate(JSON.parse(raw));
  } catch {}
  open(draft || graph, Boolean(draft));
  try {
    await refresh();
    if (!dirty && library.length) open(library[0]);
    await historyList();
  } catch (err) {
    info(err.message);
  }
  try {
    sessions = await api("GET", "/api/sessions");
    if (!Array.isArray(sessions)) sessions = [];
    inspect();
  } catch {}
}
window.addEventListener("message", handler(async (event) => {
  if (event.source !== window.parent || event.data?.type !== "pult:flow-connected") return;
  await refresh();
  await historyList();
  sessions = await api("GET", "/api/sessions");
  // Rebuilding an open inspector would discard a partially typed field.
  if (!selected && !dirty) inspect();
  if (currentRunId && displayedRun?.status === "running") {
    await watch(currentRunId, ++runToken);
    await historyList();
  }
}));
syncCardSize();
new MutationObserver(syncCardSize).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["style"],
});
new ResizeObserver(([entry]) => {
  if (autoFit && entry.contentRect.width && entry.contentRect.height) fit();
}).observe($("board"));
init().then(() => {
  window.addEventListener("message", handler(async (event) => {
    if (event.source !== window.parent || event.data?.type !== "pult:flow-open-attempt") return;
    const { runId, attemptId } = event.data;
    if (typeof runId !== "string" || typeof attemptId !== "string" || !attemptId) return;
    window.parent.postMessage({type: "pult:flow-attempt-received", runId, attemptId}, "*");
    await watch(runId, ++runToken, attemptId);
    await historyList();
  }));
  window.parent.postMessage({type: "pult:flow-ready"}, "*");
});

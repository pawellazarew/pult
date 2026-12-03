// The canvas overlays the proposed graph and the items that would disappear.
// IDs are stable across edits, including renames and re-routing a transition.
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}
const equal = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
function compare(before, after) {
  const prior = new Map(before.map((item) => [item.id, item]));
  const next = new Set(after.map((item) => item.id));
  const changes = new Map();
  for (const item of after) {
    const old = prior.get(item.id);
    if (!equal(old, item)) changes.set(item.id, {kind: old ? "modified" : "added", old, item});
  }
  const removed = before.filter((item) => !next.has(item.id));
  for (const item of removed) changes.set(item.id, {kind: "removed", item});
  // Equal-priority routes are evaluated in declaration order.
  const priorOrder = before.filter((item) => next.has(item.id)).map((item) => item.id);
  const nextOrder = after.filter((item) => prior.has(item.id)).map((item) => item.id);
  const reordered = equal(priorOrder, nextOrder) ? null : {before: priorOrder, after: nextOrder};
  return {items: [...after, ...removed], changes, reordered};
}
// Keep the replacement and the removed card legible when both occupy the same
// spot. These positions are only used by the preview, never by the saved graph.
function layoutRemoved(nodes, width, height) {
  const placed = [];
  for (const node of nodes.items) {
    let y = node.y;
    if (nodes.changes.get(node.id)?.kind === "removed") {
      const column = placed.filter((other) => Math.abs(node.x - other.x) < width + 10);
      column.sort((a, b) => a.y - b.y);
      for (const other of column) {
        if (Math.abs(y - other.y) < height + 32) y = other.y + height + 32;
      }
    }
    placed.push(y === node.y ? node : {...node, y});
  }
  return placed;
}
export function workflowProposal(before, graph) {
  const nodes = compare(before.nodes, graph.nodes);
  const edges = compare(before.edges, graph.edges);
  const metadata = (value) => Object.fromEntries(Object.entries(value).filter(([key]) => !["nodes", "edges"].includes(key)));
  return {graph, nodes, edges, layout: (w, h) => layoutRemoved(nodes, w, h), metadata: !equal(metadata(before), metadata(graph))};
}

export function createAssistant({$, t, api, validate, getGraph, guard, applyGraph, repaint}) {
  const input = $("assistant-input");
  const status = $("assistant-status");
  const review = $("assistant-review");
  const feed = $("assistant-messages");
  const diff = $("assistant-diff");
  const labels = {added: t("Добавлено"), removed: t("Удалено"), modified: t("Изменено")};
  let history = [], proposal = null, busy = false, generation = 0;
  function showControls() {
    review.hidden = !proposal;
    diff.hidden = !proposal;
    $("assistant-send").disabled = busy || !input.value.trim();
    $("assistant-provider").disabled = busy;
    $("assistant-apply").disabled = busy;
    $("assistant-discard").disabled = busy;
    $("assistant-form").setAttribute("aria-busy", String(busy));
  }
  function message(role, content) {
    const row = document.createElement("article");
    row.className = "assistant-message";
    const author = document.createElement("strong");
    author.textContent = role === "user" ? t("Вы") : t("Агент");
    const text = document.createElement("p");
    text.textContent = content;
    row.append(author, text);
    feed.append(row);
    feed.parentElement.scrollTop = feed.parentElement.scrollHeight;
  }
  function listProposal() {
    diff.replaceChildren();
    if (!proposal) return;
    const heading = document.createElement("h3");
    heading.textContent = t("Предпросмотр изменений");
    const list = document.createElement("ul");
    diff.append(heading, list);
    function line(kind, text, details) {
      const row = document.createElement("li");
      row.dataset.change = kind;
      row.textContent = labels[kind] + " · " + text;
      if (details) {
        const expander = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = kind === "modified" ? t("Что изменилось") : t("Параметры");
        const values = document.createElement("pre");
        values.textContent = details;
        expander.append(summary, values);
        row.append(expander);
      }
      list.append(row);
    }
    const graph = getGraph();
    const names = new Map(proposal.nodes.items.map((n) => [n.id, n.label]));
    function values(old, item) {
      const keys = new Set([...Object.keys(old), ...Object.keys(item)]);
      return [...keys].filter((k) => !equal(old[k], item[k])).map((k) =>
        k + ": " + (JSON.stringify(old[k], null, 2) ?? "∅") + " → " + (JSON.stringify(item[k], null, 2) ?? "∅")
      ).join("\n");
    }
    if (proposal.metadata) {
      const {nodes, edges, ...old} = graph;
      const {nodes: nextNodes, edges: nextEdges, ...next} = proposal.graph;
      line("modified", t("Настройки потока"), values(old, next));
    }
    for (const {kind, old, item} of proposal.nodes.changes.values())
      line(kind, item.label, old ? values(old, item) : JSON.stringify(item, null, 2));
    for (const [collection, label] of [[proposal.nodes, t("Порядок блоков")], [proposal.edges, t("Порядок переходов")]]) {
      if (!collection.reordered) continue;
      const title = (id) => names.get(id) || id;
      const order = collection.reordered;
      line("modified", label, order.before.map(title).join(", ") + " → " + order.after.map(title).join(", "));
    }
    const outcomes = {success: t("успех"), error: t("ошибка"), true: t("да"), false: t("нет")};
    for (const {kind, old, item} of proposal.edges.changes.values())
      line(kind, names.get(item.from) + " → " + names.get(item.to) + " · " + (item.label || outcomes[item.on]),
        old ? values(old, item) : JSON.stringify(item, null, 2));
    feed.parentElement.scrollTop = feed.offsetHeight;
  }
  function clearProposal() {
    proposal = null;
    diff.replaceChildren();
    showControls();
  }
  function invalidate() {
    if (!proposal && !busy) return;
    generation++;
    busy = false;
    clearProposal();
    status.textContent = t("Черновик изменился. Отправьте новое поручение.");
    repaint();
  }
  function reset() {
    generation++;
    busy = false;
    history = [];
    feed.replaceChildren();
    input.value = "";
    status.textContent = "";
    clearProposal();
  }
  async function send(event) {
    event.preventDefault();
    const content = input.value.trim();
    if (!content || busy) return;
    try { guard(); } catch (error) { status.textContent = error.message; return; }
    const request = ++generation;
    const before = structuredClone(getGraph());
    const instruction = {role: "user", content};
    const messages = [...history, instruction];
    const requestGraph = proposal?.graph ?? before;
    busy = true;
    input.value = "";
    message("user", content);
    showControls();
    status.textContent = t("Агент готовит ответ…");
    try {
      const response = await api("POST", "/api/assistant", {
        graph: requestGraph, messages, provider: $("assistant-provider").value,
      });
      if (request !== generation) return;
      if (!equal(before, getGraph())) { invalidate(); return; }
      let next = proposal;
      if (response.graph) {
        validate(response.graph);
        if (response.graph.id !== before.id) throw Error(t("Агент вернул другой поток."));
        next = workflowProposal(before, response.graph);
        if (!next.metadata && [next.nodes, next.edges].every((items) => !items.changes.size && !items.reordered)) next = null;
      }
      proposal = next;
      history = [...messages, {role: "assistant", content: response.reply}];
      message("assistant", response.reply);
      showControls();
      listProposal();
      status.textContent = "";
      repaint();
    } catch (error) {
      if (request !== generation) return;
      if (!input.value) input.value = content;
      status.textContent = error.message || String(error);
    } finally {
      if (request === generation) {
        busy = false;
        showControls();
      }
    }
  }
  $("assistant-form").onsubmit = send;
  input.oninput = showControls;
  input.onkeydown = (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      $("assistant-form").requestSubmit();
    }
  };
  $("assistant-apply").onclick = () => {
    if (!proposal || busy) return;
    const accepted = proposal.graph;
    clearProposal();
    applyGraph(accepted);
    status.textContent = t("Изменения применены к черновику.");
    input.focus();
  };
  $("assistant-discard").onclick = () => {
    if (!proposal || busy) return;
    clearProposal();
    status.textContent = t("Предложение отклонено.");
    repaint();
    input.focus();
  };
  return {reset, invalidate, preview: () => $("assistant").hidden ? null : proposal, labels};
}

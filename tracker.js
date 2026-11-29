/* Agent step tracker.
   Usage:  AgentTracker.init("tracker");  AgentTracker.start();
           AgentTracker.progress(data);   AgentTracker.finish();   AgentTracker.fail(msg);
*/
const AgentTracker = (function () {
  const INFO = {
    planner_node:          ["Planner",    "Plans the outline"],
    researcher_node:       ["Researcher", "Searches the web for facts"],
    literature_node:       ["Literature", "Finds academic papers"],
    writer_node:           ["Writer",     "Writes and revises the draft"],
    reviewer_node:         ["Reviewer",   "Scores the draft and gives feedback"],
    citation_node:         ["Citation",   "Checks the references"],
    final_node:            ["Editor",     "Polishes the final report"],
    final_aggregator_node: ["Editor",     "Polishes the final report"]
  };
  const EXPECTED = ["researcher_node", "writer_node", "reviewer_node", "final_node"];

  let root, listEl, barEl, timeEl, logEl, order, rows, timer, t0, finished;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function addRow(node) {
    if (rows[node]) return rows[node];
    const info = INFO[node] || [node, ""];
    const li = el("li", "tracker-row waiting");
    const icon = el("div", "tracker-icon");
    const body = el("div");
    const title = el("div", "tracker-title", info[0]);
    const msg = el("div", "tracker-msg", info[1]);
    const count = el("div", "tracker-count");
    body.append(title, msg);
    li.append(icon, body, count);
    listEl.appendChild(li);
    rows[node] = { li, icon, msg, count, status: "waiting", runs: 0, idle: info[1] };
    order.push(node);
    return rows[node];
  }

  function setStatus(node, status) {
    const r = rows[node];
    if (!r) return;
    r.status = status;
    r.li.className = "tracker-row " + status;
    r.icon.textContent = status === "done" ? "✓" : status === "failed" ? "!" : "";
  }

  function markNextRunning() {
    const next = order.find((n) => rows[n].status === "waiting");
    if (next) setStatus(next, "running");
  }

  function setBar(pct, cls) {
    barEl.style.width = Math.min(100, pct) + "%";
    barEl.className = "tracker-bar-fill" + (cls ? " " + cls : "");
  }

  function tick() {
    const s = Math.floor((Date.now() - t0) / 1000);
    timeEl.textContent = "Elapsed: " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  return {
    init(containerId) {
      root = document.getElementById(containerId);
      root.classList.add("tracker");
      root.innerHTML = "";
      const top = el("div", "tracker-top");
      const status = el("span", "", "Agent progress");
      timeEl = el("span", "", "Elapsed: 0:00");
      top.append(status, timeEl);
      const bar = el("div", "tracker-bar");
      barEl = el("div", "tracker-bar-fill");
      bar.appendChild(barEl);
      listEl = el("ul", "tracker-list");
      const details = el("details", "tracker-details");
      details.append(el("summary", "", "Details (raw log)"));
      logEl = el("pre");
      details.appendChild(logEl);
      root.append(top, bar, listEl, details);
    },

    start() {
      clearInterval(timer);
      order = [];
      rows = {};
      finished = false;
      listEl.innerHTML = "";
      logEl.textContent = "";
      EXPECTED.forEach(addRow);
      markNextRunning();
      setBar(3);
      t0 = Date.now();
      tick();
      timer = setInterval(tick, 1000);
    },

    log(text) {
      if (!logEl) return;
      logEl.textContent += text + "\n";
      logEl.scrollTop = logEl.scrollHeight;
    },

    progress(d) {
      this.log(JSON.stringify(d).slice(0, 400));
      const node = d.node;
      if (!node) return;
      const r = addRow(node);
      const failed = d.update && d.update.error;
      r.runs += 1;
      r.count.textContent = r.runs > 1 ? "×" + r.runs : "";

      if (failed) {
        r.msg.textContent = String(d.update.error).slice(0, 140);
        setStatus(node, "failed");
        setBar(parseFloat(barEl.style.width) || 5, "failed");
        return;
      }

      // If Writer ran again for a revision, reset Reviewer & Editor so Reviewer becomes active next
      if (node === "writer_node" && r.runs > 1) {
        if (rows.final_node && rows.final_node.status === "running") {
          setStatus("final_node", "waiting");
        }
        if (rows.reviewer_node) {
          rows.reviewer_node.msg.textContent = rows.reviewer_node.idle;
          setStatus("reviewer_node", "waiting");
        }
      }

      r.msg.textContent = d.message || r.idle;
      setStatus(node, "done");
      markNextRunning();

      const doneCount = order.filter((n) => rows[n].status === "done").length;
      const pct = (d.step && d.total_steps)
        ? (d.step / d.total_steps) * 100
        : (doneCount / order.length) * 100;
      setBar(Math.min(pct, 96));
    },

    finish() {
      finished = true;
      clearInterval(timer);
      order.forEach((n) => { if (rows[n].status !== "failed") setStatus(n, "done"); });
      setBar(100, "finished");
    },

    fail(message) {
      clearInterval(timer);
      const running = order.find((n) => rows[n].status === "running");
      if (running) {
        rows[running].msg.textContent = String(message).slice(0, 140);
        setStatus(running, "failed");
      }
      setBar(parseFloat(barEl.style.width) || 5, "failed");
      this.log("ERROR: " + message);
    },

    isFinished() { return finished; }
  };
})();
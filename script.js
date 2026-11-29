/* ============================================================
   script.js - frontend for the Multi-Agent Report Writer
   Four agents: Researcher -> Writer -> Reviewer -> Final Editor
   ============================================================ */
(function () {
  'use strict';

  const API_BASE = ''; // same origin as app.py. Example: 'http://127.0.0.1:8000'

  const DEFAULT_AGENTS = [
    { node: 'researcher_node', agent: 'Researcher',   step: 1, role: 'Plans key questions and gathers sources' },
    { node: 'writer_node',     agent: 'Writer',       step: 2, role: 'Writes and revises the report' },
    { node: 'reviewer_node',   agent: 'Reviewer',     step: 3, role: 'Scores the draft and returns feedback' },
    { node: 'final_node',      agent: 'Final Editor', step: 4, role: 'Combines all information into the final report' },
  ];

  // Step tracker (tracker.js). Safe no-op helper if tracker.js is missing.
  const T = (fn, arg) => {
    try {
      if (typeof AgentTracker !== 'undefined') AgentTracker[fn](arg);
    } catch (e) {
      console.warn('tracker', e);
    }
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    form: $('topicForm'),
    topic: $('topic'),
    length: $('reportLength'),
    tone: $('tone'),
    start: $('startBtn'),
    stop: $('stopBtn'),
    status: $('statusText'),
    timer: $('timer'),
    round: $('round'),
    words: $('wordCount'),
    error: $('errorBox'),
    badges: $('badges'),
    review: $('review'),
    report: $('report'),
    sources: $('sources'),
    copy: $('copyBtn'),
    download: $('downloadBtn'),
  };

  let agents = DEFAULT_AGENTS.slice();
  let source = null;
  let finished = false;
  let timerId = null;
  let startedAt = 0;
  let lastReport = '';
  let lastTopic = '';
  let currentRunId = null;

  // ---------- small helpers ----------
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function show(el, visible) { if (el) el.hidden = !visible; }
  function setText(el, text) { if (el) el.textContent = text; }

  function formatTime(ms) {
    const s = Math.floor(ms / 1000);
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }

  function showError(message) {
    if (els.error) {
      els.error.textContent = message;
      show(els.error, true);
    }
    T('log', 'ERROR: ' + message);
    setText(els.status, 'Something went wrong');
  }

  // ---------- fallback Markdown renderer (used if marked/DOMPurify CDN is blocked) ----------
  function inline(text) {
    let s = escapeHtml(text);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)"']+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/(^|[\s(>])(https?:\/\/[^\s<)]+)/g,
      '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
    return s;
  }

  function renderMarkdown(md) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let para = [];
    let list = null;
    let inCode = false;
    let code = [];

    const flushPara = () => { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } };
    const flushList = () => { if (list) { out.push('</' + list + '>'); list = null; } };

    for (const line of lines) {
      if (line.trim().startsWith('```')) {
        if (inCode) {
          out.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
          code = [];
          inCode = false;
        } else {
          flushPara();
          flushList();
          inCode = true;
        }
        continue;
      }
      if (inCode) { code.push(line); continue; }

      let m;
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
        flushPara(); flushList();
        const level = m[1].length;
        out.push('<h' + level + '>' + inline(m[2]) + '</h' + level + '>');
      } else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
        flushPara();
        if (list !== 'ul') { flushList(); out.push('<ul>'); list = 'ul'; }
        out.push('<li>' + inline(m[1]) + '</li>');
      } else if ((m = line.match(/^\s*\d+\.\s+(.*)$/))) {
        flushPara();
        if (list !== 'ol') { flushList(); out.push('<ol>'); list = 'ol'; }
        out.push('<li>' + inline(m[1]) + '</li>');
      } else if (line.trim() === '') {
        flushPara(); flushList();
      } else {
        flushList();
        para.push(line.trim());
      }
    }
    if (inCode) out.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
    flushPara(); flushList();
    return out.join('\n');
  }

  // ---------- readable report: markdown + citations + sources + badges ----------
  const REF_HEAD = /references|sources|bibliograph/i;

  function extractSources(md) {
    const out = [];
    let inRefs = false;
    String(md).split('\n').forEach((line) => {
      if (/^#{1,6}\s/.test(line)) { inRefs = REF_HEAD.test(line); return; }
      if (!inRefs) return;
      const m = line.match(/^\s*(?:[-*]\s*)?\[?(\d+)[\].)]\s+(.*)$/);
      if (!m) return;
      const raw = m[2].replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 $2');
      const url = ((raw.match(/https?:\/\/[^\s)>\]]+/) || [''])[0]).replace(/[.,;]+$/, '');
      out.push({ n: Number(m[1]), url: url, text: raw.replace(url, '').trim() || raw });
    });
    return out;
  }

  function linkCitations(root, sources) {
    const known = new Set(sources.map((s) => s.n));
    if (!known.size) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === 1) {
        if (/^H[1-6]$/.test(n.tagName) && REF_HEAD.test(n.textContent)) break;
        continue;
      }
      if (n.parentElement && n.parentElement.closest('a, code, pre')) continue;
      if (/\[\d+\]/.test(n.nodeValue)) nodes.push(n);
    }
    nodes.forEach((t) => {
      const text = t.nodeValue;
      const frag = document.createDocumentFragment();
      const re = /\[(\d+)\]/g;
      let last = 0;
      let m;
      while ((m = re.exec(text))) {
        if (!known.has(Number(m[1]))) continue;
        frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const a = document.createElement('a');
        a.className = 'cite';
        a.href = '#src-' + m[1];
        a.textContent = m[0];
        frag.appendChild(a);
        last = m.index + m[0].length;
      }
      frag.appendChild(document.createTextNode(text.slice(last)));
      t.parentNode.replaceChild(frag, t);
    });
  }

  function renderSources(sources) {
    if (!els.sources) return;
    els.sources.innerHTML = '';
    if (!sources.length) { show(els.sources, false); return; }
    const h = document.createElement('h3');
    h.textContent = 'Sources';
    const ol = document.createElement('ol');
    sources.forEach((s) => {
      const li = document.createElement('li');
      li.id = 'src-' + s.n;
      li.value = s.n;
      li.appendChild(document.createTextNode(s.text + ' '));
      if (s.url) {
        const a = document.createElement('a');
        a.href = s.url;
        a.textContent = 'open';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        li.appendChild(a);
      }
      ol.appendChild(li);
    });
    els.sources.append(h, ol);
    show(els.sources, true);
  }

  function badge(label, value, max) {
    const pct = (value / max) * 100;
    const span = document.createElement('span');
    span.className = 'badge ' + (pct >= 75 ? 'good' : pct >= 50 ? 'mid' : 'low');
    span.textContent = label + ': ' + value + '/' + max;
    return span;
  }

  function renderBadges(data, reviewText) {
    if (!els.badges) return;
    els.badges.innerHTML = '';
    const sc = (data && data.scores) || {};
    let review = sc.review;
    if (review == null) {
      const m = String(reviewText || '').match(/(\d+(?:\.\d+)?)\s*\/\s*10/);
      if (m) review = Number(m[1]);
    }
    if (review != null) els.badges.appendChild(badge('Review score', review, 10));
    if (sc.trust != null) els.badges.appendChild(badge('Source score', sc.trust, 100));
  }

  function renderReport(md, data) {
    if (!els.report) return;
    let html;
    if (window.marked && window.DOMPurify) {
      html = DOMPurify.sanitize(marked.parse(md));
    } else {
      html = renderMarkdown(md);
    }
    els.report.innerHTML = html;
    els.report.querySelectorAll('a[href^="http"]').forEach((a) => {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });
    const sources = extractSources(md);
    linkCitations(els.report, sources);
    renderSources(sources);
    renderBadges(data, data && data.review);
  }

  // ---------- run state ----------
  function nextNodeAfter(node, update) {
    const i = agents.findIndex((a) => a.node === node);
    if (node === 'reviewer_node') {
      const verdict = String((update && update.feedback && update.feedback.overall_score) || '').toLowerCase();
      return verdict.includes('verdict: pass') ? 'final_node' : 'writer_node';
    }
    return i >= 0 && i < agents.length - 1 ? agents[i + 1].node : null;
  }

  function setRunning(running) {
    if (els.start) {
      els.start.disabled = running;
      els.start.textContent = running ? 'Generating...' : 'Generate report';
      els.start.setAttribute('aria-busy', running ? 'true' : 'false');
    }
    if (els.topic) els.topic.disabled = running;
    if (els.length) els.length.disabled = running;
    if (els.tone) els.tone.disabled = running;
    document.querySelectorAll('.chip').forEach((c) => { c.disabled = running; });
    show(els.stop, running);
    if (running) {
      startedAt = Date.now();
      clearInterval(timerId);
      timerId = setInterval(() => setText(els.timer, formatTime(Date.now() - startedAt)), 1000);
    } else {
      clearInterval(timerId);
      if (startedAt) setText(els.timer, formatTime(Date.now() - startedAt));
    }
  }

  function closeSource() {
    if (source) { source.close(); source = null; }
  }

  function resetUI() {
    if (els.badges) els.badges.innerHTML = '';
    show(els.sources, false);
    finished = false;
    lastReport = '';
    currentRunId = null;
    if (els.report) els.report.innerHTML = '';
    if (els.review) els.review.textContent = '';
    setText(els.words, '');
    setText(els.round, '');
    setText(els.timer, '00:00');
    show(els.error, false);
    show(els.copy, false);
    show(els.download, false);
  }

  // ---------- event handlers ----------
  function onStart(data) {
    if (data && data.run_id) currentRunId = data.run_id;
    setText(els.status, 'Researcher is working...');
    T('log', 'Started report on: ' + ((data && data.topic) || lastTopic));
  }

  function onProgress(data) {
    const node = data.node;
    const update = data.update || {};
    T('progress', data);

    if (update.error) {
      setText(els.status, (data.agent || node) + ' failed');
      return;
    }

    if (node === 'writer_node' && data.round) {
      setText(els.round, 'Draft ' + data.round);
    }

    if (node === 'reviewer_node' && update.feedback && els.review) {
      els.review.textContent = update.feedback.overall_score || '';
    }

    if (node === 'final_node') {
      setText(els.status, 'Final Editor finished');
      return;
    }

    const next = nextNodeAfter(node, update);
    if (next) {
      const info = agents.find((a) => a.node === next);
      const revising = node === 'reviewer_node' && next === 'writer_node';
      setText(els.status, (info ? info.agent : next) + (revising ? ' is revising the draft...' : ' is working...'));
    }
  }

  function onDone(data) {
    finished = true;
    T('finish');
    closeSource();
    setRunning(false);

    lastReport = data.report || (data.state && (data.state.final_report || data.state.draft)) || '';
    if (data.review && els.review) els.review.textContent = data.review;

    if (!lastReport) {
      showError('The workflow finished but returned no report.');
      return;
    }

    renderReport(lastReport, data);
    const words = lastReport.trim().split(/\s+/).length;
    setText(els.words, words + ' words');
    setText(els.status, 'Report ready');
    T('log', 'Report ready (' + words + ' words)');
    show(els.copy, true);
    show(els.download, true);
  }

  function onCancelled(data) {
    finished = true;
    closeSource();
    setRunning(false);
    setText(els.status, 'Stopped');
    T('log', (data && data.message) || 'Stopped by user');
  }

  function onServerError(data) {
    finished = true;
    T('fail', (data && data.message) || 'The workflow failed.');
    closeSource();
    setRunning(false);
    showError((data && data.message) || 'The workflow failed.');
  }

  // ---------- start / stop ----------
  function startReport(topic) {
    closeSource();
    resetUI();
    lastTopic = topic;
    setRunning(true);
    T('start');
    setText(els.status, 'Connecting...');

    const params = new URLSearchParams({
      topic: topic,
      report_length: els.length ? els.length.value : 'detailed',
      tone: els.tone ? els.tone.value : 'professional',
    });
    source = new EventSource(API_BASE + '/api/reports/stream?' + params.toString());

    const parse = (fn) => (e) => {
      try { fn(JSON.parse(e.data)); } catch (err) { console.error('Bad event data', err, e.data); }
    };
    source.addEventListener('start', parse(onStart));
    source.addEventListener('progress', parse(onProgress));
    source.addEventListener('done', parse(onDone));
    source.addEventListener('cancelled', parse(onCancelled));

    source.addEventListener('error', (e) => {
      if (e && e.data) {
        try { onServerError(JSON.parse(e.data)); } catch (_) { onServerError({ message: e.data }); }
        return;
      }
      if (finished) return;
      finished = true;
      T('fail', 'Connection to the server was lost.');
      closeSource();
      setRunning(false);
      showError('Connection to the server was lost. Check that app.py is running.');
    });
  }

  function stopReport() {
    if (finished) return;
    finished = true;
    if (currentRunId) {
      fetch(API_BASE + '/api/reports/' + encodeURIComponent(currentRunId) + '/cancel', {
        method: 'POST',
        keepalive: true,
      }).catch(() => {});
      currentRunId = null;
    }
    closeSource();
    setRunning(false);
    setText(els.status, 'Stopped');
    T('log', 'Stopped by user');
  }

  // ---------- copy / download ----------
  async function copyReport() {
    if (!lastReport) return;
    try {
      await navigator.clipboard.writeText(lastReport);
      setText(els.status, 'Copied Markdown to clipboard');
    } catch (_) {
      showError('Copy failed - select the text and copy manually.');
    }
  }

  function downloadReport() {
    if (!lastReport) return;
    const name = (lastTopic || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report';
    const blob = new Blob([lastReport], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name + '.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // ---------- server status (/health) ----------
  function setServerStatus(state, text) {
    const box = $('serverStatus');
    const label = $('serverStatusText');
    if (box) box.dataset.state = state;
    if (label) label.textContent = text;
  }

  async function checkServer() {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(API_BASE + '/health', { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      setServerStatus('online', 'Server online');
    } catch (_) {
      setServerStatus('offline', 'Server offline');
    }
  }

  // ---------- remember last settings ----------
  const SETTINGS_KEY = 'reportWriter.settings';

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      if (saved.tone && els.tone) els.tone.value = saved.tone;
      if (saved.length && els.length) els.length.value = saved.length;
    } catch (_) { /* ignore */ }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        tone: els.tone ? els.tone.value : 'professional',
        length: els.length ? els.length.value : 'detailed',
      }));
    } catch (_) { /* ignore */ }
  }

  // ---------- init ----------
  async function loadAgents() {
    try {
      const res = await fetch(API_BASE + '/api/agents');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (Array.isArray(data.agents) && data.agents.length) agents = data.agents;
    } catch (err) {
      console.warn('Using default agent list:', err);
    }
  }

  function init() {
    checkServer();
    loadSettings();
    if (els.tone) els.tone.addEventListener('change', saveSettings);
    if (els.length) els.length.addEventListener('change', saveSettings);

    document.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (els.topic) { els.topic.value = chip.dataset.topic; els.topic.focus(); }
      });
    });

    setInterval(checkServer, 15000);
    T('init', 'tracker');
    loadAgents();
    show(els.stop, false);
    show(els.error, false);
    show(els.copy, false);
    show(els.download, false);

    if (els.form) {
      els.form.addEventListener('submit', (e) => {
        e.preventDefault();
        const topic = (els.topic ? els.topic.value : '').trim();
        if (topic.length < 3) { showError('Please enter a topic of at least 3 characters.'); return; }
        if (topic.length > 300) { showError('Topic is too long (max 300 characters).'); return; }
        if (topic.split(/\s+/).length < 2) {
          showError('Please use at least two words, for example "India economy outlook 2026".');
          return;
        }
        startReport(topic);
      });
    }
    if (els.stop) els.stop.addEventListener('click', stopReport);
    if (els.copy) els.copy.addEventListener('click', copyReport);
    if (els.download) els.download.addEventListener('click', downloadReport);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
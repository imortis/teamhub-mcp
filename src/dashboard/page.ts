// The dashboard page: one self-contained document, no external assets.
// All data is inserted with textContent (never innerHTML), and the CSP only
// allows this page's own nonce'd script and style.

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>teamhub</title>
<style nonce="__NONCE__">
  :root { color-scheme: light dark; --fg: #1d1d1f; --muted: #6e6e73; --line: #d2d2d7; --bg: #fbfbfd; --warn: #8a5a00; --bad: #b3261e; --ok: #1e6b35; }
  @media (prefers-color-scheme: dark) { :root { --fg: #f2f2f7; --muted: #a1a1a6; --line: #3a3a3c; --bg: #161618; --warn: #f0b34a; --bad: #ff8a80; --ok: #7bd88f; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
  header { display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: baseline; padding: 14px 20px; border-bottom: 1px solid var(--line); }
  header h1 { font-size: 16px; margin: 0; }
  header .meta { color: var(--muted); font-size: 12px; }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 0 28px; padding: 8px 20px 40px; max-width: 1280px; }
  section { min-width: 0; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 22px 0 6px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 7px 0; border-bottom: 1px solid var(--line); }
  .id { font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--muted); margin-right: 6px; }
  .sub { color: var(--muted); font-size: 12px; }
  .tag { font-size: 11px; border: 1px solid currentColor; border-radius: 3px; padding: 0 4px; margin-left: 6px; }
  .tag.hot { color: var(--warn); } .tag.ext { color: var(--muted); }
  .empty { color: var(--muted); padding: 8px 0; }
  .banner { margin: 10px 20px 0; padding: 8px 12px; border: 1px solid var(--warn); color: var(--warn); border-radius: 4px; }
  .banner.bad { border-color: var(--bad); color: var(--bad); }
  .skeleton { height: 14px; margin: 10px 0; background: var(--line); border-radius: 3px; opacity: .5; }
  button { font: inherit; color: inherit; background: none; border: 1px solid var(--line); border-radius: 4px; padding: 1px 6px; cursor: pointer; }
  button:focus-visible, input:focus-visible { outline: 2px solid var(--ok); outline-offset: 1px; }
  .file { font: 12px ui-monospace, Menlo, Consolas, monospace; margin: 2px 4px 0 0; }
  #why { padding: 0 20px; }
  #why form { display: flex; gap: 8px; flex-wrap: wrap; margin: 6px 0; }
  #why input { font: 13px ui-monospace, Menlo, Consolas, monospace; padding: 3px 6px; border: 1px solid var(--line); border-radius: 4px; background: transparent; color: inherit; min-width: 240px; }
  #whyOut { white-space: pre-wrap; font: 12px ui-monospace, Menlo, Consolas, monospace; }
  .err { color: var(--bad); }
</style>
</head>
<body>
<header>
  <h1>teamhub</h1>
  <span class="meta" id="repo"></span>
  <span class="meta" id="synced"></span>
</header>
<div id="banner" class="banner" hidden></div>
<main id="main" aria-busy="true">
  <section><h2>Changes touching your work</h2><ul id="incoming"><li class="skeleton"></li><li class="skeleton"></li></ul></section>
  <section><h2>In progress</h2><ul id="inProgress"><li class="skeleton"></li><li class="skeleton"></li></ul></section>
  <section><h2>Up for grabs</h2><ul id="upForGrabs"><li class="skeleton"></li></ul></section>
  <section><h2>Hotspots</h2><ul id="hotspots"><li class="skeleton"></li></ul></section>
  <section><h2>Recently done</h2><ul id="recentlyDone"><li class="skeleton"></li></ul></section>
  <section><h2>Recent decisions</h2><ul id="decisions"><li class="skeleton"></li></ul></section>
</main>
<section id="why" aria-labelledby="whyTitle">
  <h2 id="whyTitle">Why does this code look like this?</h2>
  <form id="whyForm"><label for="whyFile" class="sub">file[:line]</label><input id="whyFile" placeholder="src/auth/login.ts:12" autocomplete="off"><button type="submit">Explain</button></form>
  <div id="whyOut" aria-live="polite"></div>
</section>
<script nonce="__NONCE__">
(function () {
  var base = location.pathname.replace(/\\/$/, "");
  var failures = 0;
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
  function fill(id, items, render, emptyText) {
    var ul = document.getElementById(id); ul.textContent = "";
    if (!items.length) { ul.appendChild(el("li", "empty", emptyText)); return; }
    items.forEach(function (x) { ul.appendChild(render(x)); });
  }
  function ago(iso) { if (!iso) return "never"; var m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? "just now" : m + " min ago"; }
  function taskItem(t, extra) {
    var li = el("li"); li.appendChild(el("span", "id", t.id)); li.appendChild(document.createTextNode(t.title));
    if (t.external) li.appendChild(el("span", "tag ext", "from GitHub"));
    if (extra) li.appendChild(el("div", "sub", extra));
    return li;
  }
  function whyButton(path) { var b = el("button", "file", path); b.type = "button"; b.addEventListener("click", function () { document.getElementById("whyFile").value = path; explain(path); }); return b; }
  function render(s) {
    document.getElementById("main").setAttribute("aria-busy", "false");
    document.getElementById("repo").textContent = s.repo + " - you are " + s.member;
    document.getElementById("synced").textContent = "synced " + ago(s.fetchedAt);
    var banner = document.getElementById("banner");
    if (s.offlineSince) { banner.hidden = false; banner.className = "banner"; banner.textContent = "Offline since " + new Date(s.offlineSince).toLocaleTimeString() + ": showing the last synced state (" + ago(s.fetchedAt) + ")."; }
    else banner.hidden = true;
    fill("incoming", s.incoming, function (e) {
      var li = el("li"); li.appendChild(el("span", "id", e.at.slice(11, 16)));
      var what = e.kind === "commit" || e.kind === "hotspot_edit" ? e.member + " pushed " + (e.subject || "") : e.member + " " + e.kind + " " + (e.title || e.taskId || "");
      li.appendChild(document.createTextNode(what));
      if (e.hotspotOnly || e.kind === "hotspot_edit") li.appendChild(el("span", "tag hot", "hotspot"));
      if (e.files && e.files.length) { var d = el("div"); e.files.forEach(function (f) { d.appendChild(whyButton(f)); }); li.appendChild(d); }
      return li;
    }, "Nothing new since your last brief.");
    fill("inProgress", s.inProgress, function (t) { return taskItem(t, (t.owner || "") + " - " + t.status + " - " + t.scope.join(", ")); }, "Nobody is working on anything right now.");
    fill("upForGrabs", s.upForGrabs, function (t) {
      var li = taskItem(t, t.scope.join(", "));
      var b = el("button", null, "copy claim command"); b.type = "button";
      b.addEventListener("click", function () { var cmd = "teamhub claim " + t.id; if (navigator.clipboard) navigator.clipboard.writeText(cmd); b.textContent = "copied: " + cmd; });
      li.appendChild(b); return li;
    }, "No tasks yet. Create one with: teamhub add \\"<title>\\" --scope <path>");
    fill("hotspots", s.hotspots, function (h) { var li = el("li"); li.appendChild(whyButton(h.path)); li.appendChild(el("span", "sub", h.source)); return li; }, "No hotspots. Files most tasks touch show up here.");
    fill("recentlyDone", s.recentlyDone, function (t) { var li = taskItem(t, (t.owner || "") + ": " + t.whatWasBuilt); var d = el("div"); t.files.slice(0, 6).forEach(function (f) { d.appendChild(whyButton(f)); }); li.appendChild(d); return li; }, "Nothing finished yet.");
    fill("decisions", s.recentDecisions, function (d) { var li = el("li"); li.appendChild(document.createTextNode(d.decision)); li.appendChild(el("div", "sub", "because " + d.why + " (" + d.taskId + " " + d.title + ")")); return li; }, "No decisions recorded yet.");
  }
  function poll() {
    fetch(base + "/api/state").then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (s) { failures = 0; render(s); })
      .catch(function () {
        failures++;
        if (failures >= 2) { var b = document.getElementById("banner"); b.hidden = false; b.className = "banner bad"; b.textContent = "The dashboard stopped. Run teamhub dashboard again, then reload this page."; }
      });
  }
  function explain(target) {
    var out = document.getElementById("whyOut"); out.className = ""; out.textContent = "Looking it up...";
    var m = /^(.*?):(\\d+)$/.exec(target); var q = "?file=" + encodeURIComponent(m ? m[1] : target) + (m ? "&line=" + m[2] : "");
    fetch(base + "/api/why" + q).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        if (!x.ok) { out.className = "err"; out.textContent = x.j.error || "Couldn't explain that."; return; }
        var lines = [], entries = (x.j.lines || []).concat(x.j.commits || []);
        if (!entries.length) lines.push("No history for this file yet.");
        entries.forEach(function (e) {
          lines.push((e.line ? "line " + e.line + ": " : "") + (e.summary || e.state));
          (e.tasks || []).forEach(function (t) { lines.push("  task " + t.taskId + " \\"" + t.title + "\\" (" + t.match + ")"); (t.decisions || []).forEach(function (d) { lines.push("    decision: " + d.decision + " - " + d.why); }); });
          if (e.state === "unknown") lines.push("  no teamhub record for this commit");
        });
        out.textContent = lines.join("\\n");
      })
      .catch(function () { out.className = "err"; out.textContent = "The dashboard isn't reachable."; });
  }
  document.getElementById("whyForm").addEventListener("submit", function (ev) { ev.preventDefault(); var v = document.getElementById("whyFile").value.trim(); if (v) explain(v); });
  poll(); setInterval(poll, 15000);
})();
</script>
</body>
</html>
`;

/* Attendance desk. Two ways in:
     attendance.html        the attendance team (signs in once, stays signed in)
     attendance.html?t=…    a coordinator, for one program, no sign-in
   Marks and additions are saved on the phone first and sent when there is network. */
(function () {
  "use strict";

  var API = String(window.SANDESHA_API_URL || "").replace(/\/$/, "");
  var LINK = new URLSearchParams(location.search).get("t") || "";
  var TEAM = !LINK;
  var $ = function (id) { return document.getElementById(id); };

  var store = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} },
  };

  var token = store.get("att_token", "");
  var QKEY = "att_queue" + (LINK ? "_" + LINK.slice(-16) : "");
  var CACHE = LINK ? "att_link_" + LINK.slice(-16) : "att_programs";
  var tab = TEAM ? "todo" : "roster";
  var programs = TEAM ? store.get(CACHE, []) : [];
  var current = TEAM ? null : store.get(CACHE, null); // the open roster
  var query = "";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function digits(s) { return String(s || "").replace(/\D/g, "").slice(-10); }
  function dateLabel(p) {
    var fmt = function (d) {
      return d ? new Date(d + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "";
    };
    var a = fmt(p.startdate), b = fmt(p.enddate);
    return b && b !== a ? a + " – " + b : a || "Date not set";
  }
  function waLink(text, phone) {
    return "https://wa.me/" + (phone ? "91" + phone : "") + "?text=" + encodeURIComponent(text);
  }

  var toastTimer;
  function toast(msg) {
    var el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 3200);
  }

  /* ── Server ── */

  function call(path, body, params) {
    var url = API + path;
    var qs = new URLSearchParams(params || {});
    if (LINK && !body) qs.set("t", LINK);
    if (String(qs)) url += "?" + qs;
    var headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (TEAM && token) headers.Authorization = "Bearer " + token;
    if (body && LINK) body = Object.assign({ t: LINK }, body);
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, 15000);
    return fetch(url, { method: body ? "POST" : "GET", headers: headers, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.ok) return data;
          var err = new Error(data.error || "Something went wrong.");
          err.status = res.status;
          throw err;
        });
      })
      .finally(function () { clearTimeout(timer); });
  }

  function failed(err) {
    if (err.status === 401 && TEAM && token) { signOut(); return; }
    toast(err.status ? err.message : "No network. Showing what was saved on this phone.");
  }

  /* ── Offline queue ── */

  var queue = store.get(QKEY, []);
  var flushing = false;

  function saveQueue() {
    store.set(QKEY, queue);
    var el = $("sync");
    el.hidden = !queue.length;
    el.textContent = queue.length + " to send";
  }

  function enqueue(path, body) {
    queue.push({ path: path, body: body });
    saveQueue();
    flush();
  }

  function flush() {
    if (flushing || !queue.length) return;
    flushing = true;
    var item = queue[0];
    call(item.path, item.body)
      .then(function (data) {
        queue.shift();
        // Someone added offline now has a real id: point later marks at it.
        if (item.path === "/attendance/add" && data.rowId) {
          var tmp = "tmp-" + item.body.phone;
          queue.forEach(function (q) { if (q.body.rowId === tmp) q.body.rowId = data.rowId; });
          (current ? current.volunteers : []).forEach(function (v) { if (v.rowId === tmp) v.rowId = data.rowId; });
        }
        saveQueue();
        flushing = false;
        if (queue.length) flush();
        else if (current) loadRoster(current.id);
      })
      .catch(function (err) {
        flushing = false;
        // Refused by the server: retrying will not help. Offline or server trouble: keep it.
        if (err.status && err.status < 500 && err.status !== 401 && err.status !== 429) {
          queue.shift();
          saveQueue();
          toast(err.message);
          if (current) loadRoster(current.id);
          flush();
        } else if (err.status === 401) failed(err);
      });
  }
  window.addEventListener("online", flush);
  setInterval(flush, 20000);

  /* Server rows with anything still waiting to be sent laid on top. */
  function withPending(roster) {
    queue.forEach(function (q) {
      if (q.body.id && q.body.id !== roster.id) return;
      if (q.path === "/attendance/mark") {
        roster.volunteers.forEach(function (v) { if (v.rowId === q.body.rowId) v.attended = q.body.attended; });
      } else if (q.path === "/attendance/add" && !roster.volunteers.some(function (v) { return digits(v.phone) === q.body.phone; })) {
        roster.volunteers.push({ rowId: "tmp-" + q.body.phone, name: q.body.name, area: q.body.area, phone: q.body.phone, attended: q.body.attended, tag: "" });
      }
    });
    return roster;
  }

  /* ── Loading ── */

  function loadPrograms() {
    return call("/attendance/programs").then(function (data) {
      programs = data.items;
      store.set(CACHE, programs);
      if (!current && tab !== "me") render();
    }).catch(failed);
  }

  function loadRoster(id) {
    return call("/attendance/program", null, id ? { id: id } : {}).then(function (data) {
      if (current && id && current.id !== id) return;
      current = withPending(data);
      store.set(TEAM ? "att_roster_" + data.id : CACHE, data);
      render();
    }).catch(function (err) {
      if (!TEAM && err.status === 401) { current = null; store.del(CACHE); $("nav").hidden = true; $("view").innerHTML = '<p class="empty">' + esc(err.message) + "</p>"; return; }
      failed(err);
    });
  }

  function openProgram(id) {
    var summary = programs.filter(function (p) { return p.id === id; })[0];
    var saved = store.get("att_roster_" + id, null);
    current = saved ? withPending(saved) : Object.assign({ volunteers: [], loading: true }, summary);
    query = "";
    history.pushState({ program: id }, "");
    render();
    window.scrollTo(0, 0);
    loadRoster(id);
  }

  window.addEventListener("popstate", function () {
    closeSheet();
    if (!TEAM) return;
    current = null;
    render();
    loadPrograms();
  });

  /* ── Screens ── */

  var ICONS = {
    todo: '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
    soon: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    done: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
    me: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9"/><path d="M10 21h4"/>',
    roster: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
    qr: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2z"/>',
    summary: '<path d="M4 12l16-8-6 16-3-6-7-2z"/>',
    share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/>',
  };

  function renderNav() {
    var items = current
      ? [["roster", "List"], ["add", "Add"], TEAM ? ["share", "Share"] : ["qr", "QR"], ["summary", "Summary"]]
      : [["todo", "To mark"], ["soon", "Upcoming"], ["done", "Done"], ["me", "Reminders"]];
    $("nav").innerHTML = items.map(function (it) {
      var on = current ? it[0] === "roster" : it[0] === tab;
      return '<button type="button" data-nav="' + it[0] + '"' + (on ? ' aria-current="page"' : "") + '><svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[it[0]] + "</svg>" + it[1] + "</button>";
    }).join("");
    $("nav").hidden = false;
  }

  function header(title, sub, back) {
    $("title").textContent = title;
    $("subtitle").textContent = sub || "";
    $("back").hidden = !back;
  }

  function progress(marked, total) {
    return '<div class="bar" aria-hidden="true"><i style="transform:scaleX(' + (total ? marked / total : 0) + ')"></i></div>';
  }

  function isDone(p) { return p.total > 0 && p.present + p.absent === p.total; }

  function renderList() {
    header("Attendance", "Isha Place, Vijayanagar", false);
    var list = programs.filter(function (p) {
      return tab === "soon" ? !p.canMark : tab === "done" ? p.canMark && isDone(p) : p.canMark && !isDone(p);
    }).sort(function (a, b) {
      return (tab === "soon" ? 1 : -1) * String(a.startdate).localeCompare(String(b.startdate));
    });
    $("view").innerHTML = list.length ? list.map(function (p) {
      var marked = p.present + p.absent;
      return '<article class="card"><button type="button" class="card-open" data-open="' + esc(p.id) + '"><h3>' + esc(p.title) + '</h3><p class="meta">' + esc(dateLabel(p)) + "</p>" +
        progress(marked, p.total) + '<p class="meta">' + (p.total ? marked + " of " + p.total + " marked" : "No volunteers yet — tap to add") + "</p></button>" +
        '<div class="btn-row"><button type="button" class="btn" data-share="' + esc(p.id) + '">Share with coordinator</button></div></article>';
    }).join("") : '<p class="empty">' + (tab === "todo" ? "All caught up. Nothing to mark." : tab === "soon" ? "No upcoming programs." : "Nothing finished yet.") + "</p>";
  }

  function rowHtml(v) {
    var sub = [v.phone, v.area].filter(Boolean).join(" · ");
    var btn = function (val, label, cls) {
      return '<button type="button" class="' + cls + '" data-mark="' + esc(v.rowId) + '" data-val="' + val + '" aria-pressed="' + (v.attended === val) + '"' + (current.canMark ? "" : " disabled") + ">" + label + "</button>";
    };
    var contact = TEAM && v.attended === "no" && digits(v.phone).length === 10
      ? '<div class="contact"><a class="btn" href="tel:+91' + digits(v.phone) + '">Call</a><a class="btn" target="_blank" rel="noopener" href="' +
        esc(waLink("Namaskaram " + v.name + " 🙏 We missed you at " + current.title + ".", digits(v.phone))) + '">WhatsApp</a></div>'
      : "";
    return '<div class="row"><div class="who"><b>' + esc(v.name) + (v.tag ? '<em class="tag">' + esc(v.tag) + "</em>" : "") + "</b><span>" + esc(sub) +
      (v.checkedIn ? " · checked in" : "") + '</span></div><div class="mark">' + btn("yes", "Present", "yes") + btn("no", "Absent", "no") + "</div>" + contact + "</div>";
  }

  function renderRows() {
    var q = query.trim().toLowerCase();
    var rows = current.volunteers.filter(function (v) {
      return !q || (v.name + " " + v.phone + " " + v.area).toLowerCase().indexOf(q) >= 0;
    });
    $("rows").innerHTML = rows.length ? rows.map(rowHtml).join("")
      : '<p class="empty">' + (current.loading ? "Loading…" : q ? "No one matches." : "No volunteers yet. Tap Add to put the first one in.") + "</p>";
    var total = current.volunteers.length;
    var marked = current.volunteers.filter(function (v) { return v.attended; }).length;
    $("progress").innerHTML = progress(marked, total) + '<p class="meta">' + marked + " of " + total + " marked" +
      (current.canMark ? "" : " · marking opens on the day of the program") + "</p>";
    var extra = "";
    if (current.canMark && total > marked) extra += '<button type="button" class="btn" data-act="all">Mark the other ' + (total - marked) + " present</button>";
    if (TEAM && total && marked === total) extra += '<button type="button" class="btn primary" data-act="group">Add to WhatsApp group</button>';
    $("extra").innerHTML = extra;
  }

  function renderRoster() {
    header(current.title, dateLabel(current), TEAM);
    var had = document.activeElement && document.activeElement.id === "find";
    if (!$("rows")) {
      $("view").innerHTML = '<div id="progress"></div><input type="search" id="find" class="search" placeholder="Search name or number" aria-label="Search volunteers"/>' +
        '<div id="rows"></div><div class="btn-row" id="extra"></div>';
    }
    $("find").value = query;
    $("find").hidden = current.volunteers.length <= 6;
    if (had) $("find").focus();
    renderRows();
  }

  function renderMe() {
    header("Reminders", "Get told when attendance is pending", false);
    var on = window.Notification && Notification.permission === "granted" && store.get("att_push", false);
    $("view").innerHTML = '<div class="card"><h3>' + (on ? "Reminders are on" : "Reminders are off") + '</h3><p class="meta">One notification a day, while a program from the last week is still not marked.</p>' +
      '<div class="btn-row"><button type="button" class="btn primary" data-act="remind">' + (on ? "Turn on again" : "Turn on reminders") + "</button></div></div>" +
      '<div class="btn-row"><button type="button" class="btn" data-act="signout">Sign out</button></div>';
  }

  function renderLogin(error) {
    header("Attendance", "Sign in once; this phone stays signed in", false);
    $("nav").hidden = true;
    $("view").innerHTML = '<form class="card" id="login"><label class="field">Team<select name="role"><option value="attendance">Attendance</option><option value="nurturing">Nurturing</option><option value="admin">Admin</option></select></label>' +
      '<label class="field">Password<input type="password" name="password" autocomplete="current-password" required/></label>' +
      '<p class="error" role="alert">' + esc(error || "") + '</p><button class="btn primary wide">Sign in</button></form>';
  }

  function render() {
    if (TEAM && !token) return renderLogin();
    if (current) { renderRoster(); renderNav(); return; }
    if (!TEAM) { header("Attendance", "", false); $("view").innerHTML = '<p class="empty">Loading…</p>'; return; }
    if (tab === "me") renderMe(); else renderList();
    renderNav();
  }

  /* ── Sheets ── */

  var opener = null;
  function openSheet(title, html) {
    if (!$("sheet").classList.contains("open")) opener = document.activeElement;
    $("sheetTitle").textContent = title;
    $("sheetBody").innerHTML = html;
    $("sheet").inert = false;
    $("sheet").classList.add("open");
    $("scrim").classList.add("open");
  }
  function closeSheet() {
    if (!$("sheet").classList.contains("open")) return;
    $("sheet").classList.remove("open");
    $("scrim").classList.remove("open");
    $("sheet").inert = true;
    if (opener && opener.isConnected) opener.focus();
  }

  function addSheet() {
    openSheet("Add volunteer", '<form id="addForm" autocomplete="off">' +
      '<label class="field">Mobile number<input name="phone" type="tel" inputmode="numeric" maxlength="16" required/></label>' +
      '<label class="field">Name<input name="name" required/></label><div id="hints"></div>' +
      '<label class="field">Area<input name="area"/></label><p class="error" role="alert"></p>' +
      '<button class="btn primary wide">' + (current.canMark ? "Add and mark present" : "Add to the list") + "</button></form>");
    $("sheetBody").querySelector("input").focus();
  }

  var hintTimer;
  function suggest(input) {
    var form = input.form;
    var q = input.name === "phone" ? digits(input.value) : input.value.trim();
    clearTimeout(hintTimer);
    $("hints").innerHTML = "";
    // A coordinator only gets a match for a whole number.
    if (TEAM ? q.length < 3 : !(input.name === "phone" && q.length === 10)) return;
    hintTimer = setTimeout(function () {
      call("/attendance/people", null, { q: q }).then(function (data) {
        if (!$("hints")) return;
        if (input.name === "phone" && q.length === 10 && data.items.length === 1) {
          if (!form.elements.name.value) form.elements.name.value = data.items[0].name;
          if (!form.elements.area.value) form.elements.area.value = data.items[0].area;
          return;
        }
        $("hints").innerHTML = data.items.map(function (p) {
          return '<button type="button" class="btn wide" style="margin-bottom:8px" data-hint="' + esc(JSON.stringify(p)) + '">' + esc(p.name + " · " + p.phone) + "</button>";
        }).join("");
      }).catch(function () {});
    }, 250);
  }

  function submitAdd(form) {
    var f = form.elements;
    var phone = digits(f.phone.value);
    var error = form.querySelector(".error");
    if (!/^[6-9]\d{9}$/.test(phone)) { error.textContent = "Enter a 10-digit mobile number, for example 98765 43210."; f.phone.focus(); return; }
    if (current.volunteers.some(function (v) { return TEAM && digits(v.phone) === phone; })) { error.textContent = "That number is already on the list."; return; }
    var attended = current.canMark ? "yes" : "";
    var body = { id: current.id, phone: phone, name: f.name.value.trim(), area: f.area.value.trim(), attended: attended };
    current.volunteers.push({ rowId: "tmp-" + phone, name: body.name, area: body.area, phone: TEAM ? phone : "••••••" + phone.slice(-4), attended: attended, tag: "" });
    closeSheet();
    renderRows();
    toast(body.name + " added");
    enqueue("/attendance/add", body);
  }

  function shareSheet(p) {
    openSheet("Share — " + p.title, '<p class="meta">The coordinator can mark and add volunteers for this program only, without signing in.</p><p class="meta" id="shareState">Making the link…</p><div id="shareBody"></div>');
    call("/attendance/link", { id: p.id }).then(function (data) {
      if (!$("shareBody")) return;
      var url = new URL("attendance.html?t=" + data.token, location.href).href;
      var until = new Date(data.expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
      var text = "Namaskaram 🙏\nPlease mark attendance for *" + p.title + "* (" + dateLabel(p) + ").\n" + url + "\nThe link works until " + until + ".";
      $("shareState").textContent = "Works until " + until + ".";
      $("shareBody").innerHTML = '<div class="btn-row"><a class="btn primary" target="_blank" rel="noopener" href="' + esc(waLink(text)) + '">Send on WhatsApp</a></div>' +
        '<div class="btn-row"><button type="button" class="btn" data-copy="' + esc(url) + '">Copy link</button>' +
        '<button type="button" class="btn" data-stop="' + esc(p.id) + '">Stop old links</button></div>' +
        '<div class="btn-row"><button type="button" class="btn" data-qr="' + esc(p.id) + '">Venue QR for self check-in</button></div>';
    }).catch(function (err) { if ($("shareState")) $("shareState").textContent = err.status ? err.message : "You need network to make a link."; });
  }

  function qrSheet(id) {
    var url = new URL("volunteer-attendance.html?program=" + encodeURIComponent(id), location.href).href;
    openSheet("Scan to check in", '<p class="meta">Volunteers scan this at the venue, on the day, and check themselves in.</p><div id="qrBox"><p class="empty">Making the code…</p></div>');
    call("/attendance/qr", null, { url: url }).then(function (data) {
      if ($("qrBox")) $("qrBox").innerHTML = '<img class="qr" alt="Check-in QR code" src="' + esc(data.image) + '"/><div class="btn-row"><a class="btn" download="check-in-qr.png" href="' + esc(data.image) + '">Save image</a></div>';
    }).catch(function () { if ($("qrBox")) $("qrBox").innerHTML = '<p class="error">You need network to show the code.</p>'; });
  }

  function sendSummary() {
    var vols = current.volunteers;
    var names = function (a) { return vols.filter(function (v) { return v.attended === a; }).map(function (v) { return v.name; }); };
    var yes = names("yes"), no = names("no"), rest = names("");
    var text = "*" + current.title + "* (" + dateLabel(current) + ")\nPresent: " + yes.length + " · Absent: " + no.length + (rest.length ? " · Not marked: " + rest.length : "") +
      (yes.length ? "\n\nPresent:\n" + yes.join("\n") : "") + (no.length ? "\n\nAbsent:\n" + no.join("\n") : "");
    openSheet("Summary", '<p class="meta">Present ' + yes.length + " · Absent " + no.length + " · Not marked " + rest.length + '</p><div class="btn-row"><a class="btn primary" target="_blank" rel="noopener" href="' + esc(waLink(text)) + '">Send on WhatsApp</a></div>');
  }

  function groupSheet() {
    if (queue.length) { toast("Waiting for your marks to be sent first."); flush(); return; }
    openSheet("Add to WhatsApp group", '<p class="meta">Loading groups…</p>');
    var id = current.id;
    call("/attendance/groups").then(function (data) {
      if (!current || current.id !== id) return;
      $("sheetBody").innerHTML = '<form id="groupForm"><label class="field">Group<select name="group" required><option value="">Choose a group</option>' +
        data.items.map(function (g) { return '<option value="' + esc(g.jid) + '">' + esc(g.name) + "</option>"; }).join("") + "</select></label>" +
        current.volunteers.map(function (v) {
          var already = v.inGroup ? " (in group)" : v.inviteSent ? " (link sent)" : "";
          return '<label class="pick"><input type="checkbox" name="row" value="' + esc(v.rowId) + '"' + (v.attended === "yes" && !already ? " checked" : "") + "/>" + esc(v.name + already) + "</label>";
        }).join("") + '<p class="meta">People are added about 2 minutes apart. Anyone who cannot be added gets a join link.</p><p class="error" role="alert"></p><button class="btn primary wide">Add to group</button></form>';
    }).catch(function (err) { $("sheetBody").innerHTML = '<p class="error">' + esc(err.status ? err.message : "You need network for this.") + "</p>"; });
  }

  function submitGroup(form) {
    var rowIds = [].slice.call(form.querySelectorAll('input[name="row"]:checked')).map(function (el) { return el.value; });
    var error = form.querySelector(".error");
    var button = form.querySelector("button");
    var id = current.id;
    button.disabled = true;
    call("/attendance/group-add", { id: id, groupJid: form.elements.group.value, rowIds: rowIds }).then(function (data) {
      closeSheet();
      toast("Adding " + data.total + " to the group. You can carry on.");
      pollJob(id, data.jobId);
    }).catch(function (err) { button.disabled = false; error.textContent = err.message; });
  }

  function pollJob(id, job) {
    setTimeout(function () {
      call("/attendance/group-job", null, { id: id, job: job }).then(function (j) {
        if (j.status === "queued" || j.status === "running") return pollJob(id, job);
        toast(j.status === "done" ? "Group: " + j.added + " added, " + j.invited + " sent a join link" : "Group add stopped. Check the group.");
        if (current && current.id === id) loadRoster(id);
      }).catch(function (err) { if (!err.status) pollJob(id, job); });
    }, 10000);
  }

  /* ── Reminders and sign-in ── */

  function turnOnReminders() {
    if (!("serviceWorker" in navigator) || !window.PushManager) { toast("This browser cannot show reminders. On iPhone, add this page to the Home Screen first."); return; }
    Notification.requestPermission().then(function (perm) {
      if (perm !== "granted") throw new Error("Notifications are blocked. Allow them in the browser settings.");
      return navigator.serviceWorker.register("sw.js").then(function () { return navigator.serviceWorker.ready; });
    }).then(function (reg) {
      return call("/push/vapid-public-key").then(function (data) {
        var raw = atob((data.key + "===".slice((data.key.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
        var key = Uint8Array.from(raw, function (c) { return c.charCodeAt(0); });
        return reg.pushManager.getSubscription().then(function (sub) { return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }); });
      });
    }).then(function (sub) {
      return call("/attendance/subscribe", { subscription: sub.toJSON() });
    }).then(function () {
      store.set("att_push", true);
      toast("Reminders are on");
      render();
    }).catch(function (err) { toast(err.message); });
  }

  function signOut() {
    // Names and numbers do not stay on a signed-out phone.
    Object.keys(localStorage).forEach(function (k) { if (/^att_(roster_|programs|token|push)/.test(k)) store.del(k); });
    token = ""; current = null; programs = [];
    closeSheet();
    renderLogin();
  }

  /* ── Events ── */

  function mark(rowId, val) {
    var v = current.volunteers.filter(function (x) { return x.rowId === rowId; })[0];
    if (!v) return;
    v.attended = val;
    enqueue("/attendance/mark", { id: current.id, rowId: rowId, attended: val });
  }

  document.addEventListener("click", function (e) {
    var el = e.target.closest("button, a, #scrim");
    if (!el) return;
    var d = el.dataset;
    if (el.id === "scrim" || d.act === "close") closeSheet();
    else if (el.id === "back") history.back();
    else if (d.open) openProgram(d.open);
    else if (d.share) shareSheet(programs.filter(function (p) { return p.id === d.share; })[0]);
    else if (d.mark) {
      var row = current.volunteers.filter(function (x) { return x.rowId === d.mark; })[0];
      mark(d.mark, row && row.attended === d.val ? "" : d.val); // tap again to clear
      renderRows();
      var again = document.querySelector('[data-mark="' + CSS.escape(d.mark) + '"][data-val="' + d.val + '"]');
      if (again) again.focus({ preventScroll: true });
    } else if (d.act === "all") {
      current.volunteers.filter(function (v) { return !v.attended; }).forEach(function (v) { mark(v.rowId, "yes"); });
      renderRows();
    } else if (d.act === "group") groupSheet();
    else if (d.act === "remind") turnOnReminders();
    else if (d.act === "signout") {
      if (!queue.length || confirm(queue.length + " changes have not been sent yet. Sign out and send them after the next sign-in?")) signOut();
    } else if (d.nav) {
      if (current) {
        if (d.nav === "add") addSheet();
        else if (d.nav === "share") shareSheet(current);
        else if (d.nav === "qr") qrSheet(current.id);
        else if (d.nav === "summary") sendSummary();
        else window.scrollTo(0, 0);
      } else { tab = d.nav; render(); window.scrollTo(0, 0); }
    } else if (d.qr) qrSheet(d.qr);
    else if (d.copy) navigator.clipboard.writeText(d.copy).then(function () { toast("Link copied"); }, function () { toast("Could not copy"); });
    else if (d.stop) {
      call("/attendance/link", { id: d.stop, stop: true }).then(function () { closeSheet(); toast("Links sent earlier no longer work"); }).catch(failed);
    } else if (d.hint) {
      var p = JSON.parse(d.hint), f = $("addForm").elements;
      f.phone.value = p.phone; f.name.value = p.name; f.area.value = p.area;
      $("hints").innerHTML = "";
    }
  });

  document.addEventListener("input", function (e) {
    if (e.target.id === "find") { query = e.target.value; renderRows(); }
    else if (e.target.form && e.target.form.id === "addForm" && e.target.name !== "area") suggest(e.target);
  });

  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });

  document.addEventListener("submit", function (e) {
    e.preventDefault();
    var form = e.target;
    if (form.id === "addForm") submitAdd(form);
    else if (form.id === "groupForm") submitGroup(form);
    else if (form.id === "login") {
      var button = form.querySelector("button");
      button.disabled = true;
      call("/vjn/login", { role: form.elements.role.value, password: form.elements.password.value }).then(function (data) {
        token = data.token;
        store.set("att_token", token);
        render();
        loadPrograms();
        flush();
      }).catch(function (err) {
        button.disabled = false;
        form.querySelector(".error").textContent = err.status ? err.message : "Cannot reach the server. Check your network.";
      });
    }
  });

  /* ── Start ── */

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(function () {});
  saveQueue();
  if (!TEAM) {
    if (current) current = withPending(current);
    render();
    loadRoster();
    flush();
  } else if (token) {
    render();
    loadPrograms();
    flush();
    // A fresh token each visit, so a phone in use stays signed in.
    call("/vjn/refresh", { token: token }).then(function (data) { token = data.token; store.set("att_token", token); }).catch(failed);
  } else render();
})();

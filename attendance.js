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
  var user = store.get("att_user", null);
  var found = []; // people read from a file or photo, waiting to be added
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
  /* A 10-digit Indian mobile, with or without 0 or 91 in front; "" for anything else. */
  function mobile(s) {
    var d = String(s || "").replace(/\D/g, "");
    if (d.length === 12 && d.slice(0, 2) === "91") d = d.slice(2);
    else if (d.length === 11 && d.charAt(0) === "0") d = d.slice(1);
    return /^[6-9]\d{9}$/.test(d) ? d : "";
  }
  var BAD_MOBILE = "Enter a 10-digit mobile number starting with 6, 7, 8 or 9.";

  /* The message sits right under the number it is about. */
  function checkPhone(input) {
    var bad = !!input.value.trim() && !mobile(input.value);
    var note = input.nextElementSibling;
    if (!note || note.className !== "field-err") {
      if (!bad) { input.removeAttribute("aria-invalid"); return; }
      note = document.createElement("small");
      note.className = "field-err";
      note.setAttribute("role", "alert");
      input.parentNode.insertBefore(note, input.nextSibling);
    }
    note.textContent = bad ? BAD_MOBILE : "";
    input.setAttribute("aria-invalid", String(bad));
  }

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
    // Top layer: stays at the bottom of the screen, above any open popup. Re-shown so it lands on top.
    if (el.showPopover) {
      if (el.matches(":popover-open") && $("modal").open) el.hidePopover();
      if (!el.matches(":popover-open")) el.showPopover();
      el.classList.toggle("low", $("nav").hidden);
      void el.offsetWidth;
    }
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 3200);
  }

  /* ── Server ── */

  function call(path, body, params, wait) {
    var url = API + path;
    var qs = new URLSearchParams(params || {});
    if (LINK && !body) qs.set("t", LINK);
    if (String(qs)) url += "?" + qs;
    var headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (TEAM && token) headers.Authorization = "Bearer " + token;
    if (body && LINK) body = Object.assign({ t: LINK }, body);
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, wait || 15000);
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
      if (q.path === "/attendance/details") {
        roster.volunteers.forEach(function (v) { if (v.rowId === q.body.rowId) { v.area = q.body.area; v.ie = q.body.ieCompletion; } });
      } else if (q.path === "/attendance/mark") {
        roster.volunteers.forEach(function (v) { if (v.rowId === q.body.rowId) v.attended = q.body.attended; });
      } else if (q.path === "/attendance/add" && !roster.volunteers.some(function (v) { return digits(v.phone) === q.body.phone; })) {
        roster.volunteers.push({ rowId: "tmp-" + q.body.phone, name: q.body.name, area: q.body.area, ie: q.body.ieCompletion, phone: q.body.phone, attended: q.body.attended, tag: "" });
      }
    });
    return roster;
  }

  /* ── Loading ── */

  function loadPrograms() {
    return call("/attendance/programs").then(function (data) {
      programs = data.items;
      store.set(CACHE, programs);
      if (!current) render();
    }).catch(failed);
  }

  function loadRoster(id) {
    return call("/attendance/program", null, id ? { id: id } : {}).then(function (data) {
      if (current && id && current.id !== id) return;
      current = withPending(data);
      store.set(TEAM ? "att_roster_" + data.id : CACHE, data);
      render();
      if (pendingGroup === data.id) {
        pendingGroup = "";
        if (waNow !== "online") toast("WhatsApp is not connected. Try again once it is back.");
        else groupSheet();
      }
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
    $("view").scrollTop = 0;
    loadRoster(id);
  }

  window.addEventListener("popstate", function () {
    if ($("act").classList.contains("open")) { closeActivity(); return; }
    closeSheet();
    if (!TEAM) return;
    current = null;
    render();
    loadPrograms();
  });

  /* ── WhatsApp status (a dot on the profile button, and a line inside the profile) ── */

  var waTimer;
  var waNow = "connecting";
  function waLabel(state) { return state === "online" ? "Online" : state === "connecting" ? "Connecting…" : "Offline"; }
  function showWa(state) {
    waNow = state;
    $("me").dataset.state = state; // the dot on the profile button
    var fab = document.querySelector(".fab");
    if (fab) {
      fab.dataset.wa = state;
      if (state === "online") { fab.removeAttribute("aria-disabled"); fab.removeAttribute("title"); }
      else { fab.setAttribute("aria-disabled", "true"); fab.title = "WhatsApp is not connected"; }
    }
    if ($("wa")) { // the line inside the profile page, while it is open
      $("wa").dataset.state = state;
      $("waText").textContent = waLabel(state);
    }
    var bars = document.querySelectorAll(".wa-prog"); // progress while WhatsApp is connecting
    for (var b = 0; b < bars.length; b++) bars[b].hidden = state !== "connecting";
    var line = document.querySelector(".act-status");
    if (line) { line.dataset.state = state; line.lastChild.textContent = "WhatsApp is " + waLabel(state).toLowerCase(); }
  }
  function checkWa() {
    clearTimeout(waTimer);
    if (document.hidden) return;
    call("/attendance/status")
      .then(function (data) { return data.whatsapp; }, function () { return "offline"; })
      .then(function (state) {
        showWa(state);
        clearTimeout(waTimer);
        waTimer = setTimeout(checkWa, state === "online" ? 20000 : 4000); // checks quickly until it is back
      });
  }
  document.addEventListener("visibilitychange", checkWa);
  window.addEventListener("online", checkWa);
  window.addEventListener("offline", function () { showWa("offline"); });

  /* ── Screens ── */

  var ICONS = {
    todo: '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
    soon: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    done: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
    roster: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
    qr: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2z"/>',
    summary: '<path d="M4 12l16-8-6 16-3-6-7-2z"/>',
    share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/>',
  };

  function placePill(jump) {
    var pill = $("nav").querySelector(".nav-pill"), on = $("nav").querySelector("[aria-current]");
    if (!pill || !on) return;
    if (jump) pill.style.transition = "none";
    pill.style.width = on.offsetWidth + "px";
    pill.style.transform = "translateX(" + on.offsetLeft + "px)";
    if (jump) { void pill.offsetWidth; pill.style.transition = ""; }
  }
  window.addEventListener("resize", function () { placePill(true); });

  function renderNav() {
    var items = current
      ? [["roster", "List"], ["add", "Add"], TEAM ? ["share", "Share"] : ["qr", "QR"], ["summary", "Summary"]]
      : [["todo", "To mark"], ["soon", "Upcoming"], ["done", "Done"]];
    var nav = $("nav"), keys = items.map(function (it) { return it[0]; }).join();
    // Keep the same buttons between tabs, so the selector can slide instead of being redrawn.
    var fresh = nav.hidden || nav.dataset.keys !== keys;
    if (fresh) {
      nav.dataset.keys = keys;
      nav.innerHTML = '<span class="nav-pill" aria-hidden="true"></span>' + items.map(function (it) {
        return '<button type="button" data-nav="' + it[0] + '"><svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[it[0]] + "</svg>" + it[1] + "</button>";
      }).join("");
    }
    var selected = current ? "roster" : tab;
    nav.querySelectorAll("button").forEach(function (b) {
      if (b.dataset.nav === selected) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    nav.hidden = false;
    placePill(fresh);
  }

  // A hairline under the header once the list has moved beneath it.
  $("view").addEventListener("scroll", function () {
    document.querySelector(".top").classList.toggle("scrolled", $("view").scrollTop > 2);
  }, { passive: true });

  function header(title, sub, back) {
    $("title").textContent = title;
    $("subtitle").textContent = sub || "";
    $("back").hidden = !back;
    $("newEvent").hidden = true;
    $("delEvent").hidden = true;
    $("addVol").hidden = true;
    paintMe();
  }

  function progress(marked, total) {
    return '<div class="bar" aria-hidden="true"><i style="transform:scaleX(' + (total ? marked / total : 0) + ')"></i></div>';
  }

  function isDone(p) { return p.total > 0 && p.present + p.absent === p.total; }

  var showOlder = false, pendingGroup = "";

  function renderList() {
    header("Attendance", "Isha Place, Vijayanagar", false);
    var list = programs.filter(function (p) {
      return tab === "soon" ? !p.canMark : tab === "done" ? p.canMark && isDone(p) : p.canMark && !isDone(p);
    }).sort(function (a, b) {
      return (tab === "soon" ? 1 : -1) * String(a.startdate).localeCompare(String(b.startdate));
    });
    $("newEvent").hidden = !(TEAM && token);
    // Past programs: only the last 7 days until "Show older programs" is tapped.
    var hidden = 0;
    if (tab !== "soon" && !showOlder) {
      var cut = new Date(Date.now() + 5.5 * 3600e3 - 7 * 864e5).toISOString().slice(0, 10);
      var recent = list.filter(function (p) { return String(p.enddate || p.startdate || "9999") >= cut; });
      hidden = list.length - recent.length;
      list = recent;
    }
    $("view").innerHTML = (list.length ? list.map(function (p) {
      var marked = p.present + p.absent;
      var grouped = Math.min(p.grouped || 0, marked), toAdd = p.present - (p.grouped || 0);
      var pct = function (n) { return p.total ? (100 * n / p.total).toFixed(1) + "%" : "0%"; };
      var line = !p.total ? "No volunteers yet — tap to add" : marked + " of " + p.total + " marked" + (grouped ? " · " + grouped + " in group" : "");
      var act = "";
      if (TEAM && p.canMark && p.total) {
        if (marked < p.total) act = '<button type="button" class="btn card-cta" data-open="' + esc(p.id) + '">Mark attendance</button>';
        else if (toAdd > 0) act = '<button type="button" class="btn primary card-cta" data-open="' + esc(p.id) + '" data-group="1">Add ' + toAdd + " to WhatsApp group</button>";
        else if (p.present > 0) act = '<p class="card-ok">✓ All present are in the group</p>';
      }
      return '<article class="card"><button type="button" class="card-share" data-share="' + esc(p.id) + '" aria-label="Share ' + esc(p.title) + ' with its coordinator"><svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS.share + "</svg></button>" +
        '<button type="button" class="card-open" data-open="' + esc(p.id) + '"><h3>' + esc(p.title) + '</h3><p class="meta">' + esc(dateLabel(p)) + "</p>" +
        '<div class="bar multi" aria-hidden="true"><i class="g" style="width:' + pct(grouped) + '"></i><i class="m" style="width:' + pct(marked - grouped) + '"></i></div>' +
        '<p class="meta">' + line + "</p></button>" + act + "</article>";
    }).join("") : '<p class="empty">' + (tab === "todo" ? "All caught up. Nothing to mark." : tab === "soon" ? "No upcoming programs." : "Nothing finished yet.") + "</p>") +
      (hidden ? '<button type="button" class="btn wide" data-act="older">Show older programs (' + hidden + ")</button>" : "");
  }

  function eventSheet() {
    var today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    openSheet("New event", '<form id="eventForm" autocomplete="off">' +
      '<label class="field"><span class="lbl">Event name</span><input name="title" maxlength="120" placeholder="e.g. Sunday seva" required/></label>' +
      '<div class="pair"><label class="field"><span class="lbl">Date</span><input name="date" type="date" value="' + today + '" required/></label>' +
      '<label class="field"><span class="lbl">Timings <i>optional</i></span><input name="timings" maxlength="60" placeholder="6 – 8 am"/></label></div>' +
      '<p class="error" role="alert"></p><button class="btn primary wide">Create event</button></form>');
    $("eventForm").elements.title.focus();
  }

  function submitEvent(form) {
    var button = form.querySelector("button"), error = form.querySelector(".error");
    button.disabled = true;
    call("/attendance/event", { title: form.elements.title.value, date: form.elements.date.value, timings: form.elements.timings.value }).then(function (data) {
      closeSheet();
      return loadPrograms().then(function () { openProgram(data.id); });
    }).catch(function (err) { button.disabled = false; error.textContent = err.message || "Could not create the event."; });
  }

  /* Group state shown on each row (team only): in the group, a join link was sent, or why not. */
  function groupTag(v) {
    if (!TEAM) return "";
    if (v.inGroup) return '<em class="tag grp">In group</em>';
    if (v.groupNote && v.groupNote.indexOf("Not added") === 0) return '<em class="tag grp bad" title="' + esc(v.groupNote) + '">' + esc(v.groupNote.length > 40 ? v.groupNote.slice(0, 38) + "…" : v.groupNote) + "</em>";
    if (v.inviteSent) return '<em class="tag grp warn">Link sent</em>';
    return "";
  }

  /* A full number is a button: tap to copy. A masked one (coordinator link) stays plain text. */
  function phoneBtn(phone) {
    var d = digits(phone);
    if (d.length < 10) return '<span class="num">' + esc(phone) + "</span>";
    return '<button type="button" class="num phone" data-act="copy" data-text="' + esc(d.slice(-10)) + '" aria-label="Copy ' + esc(d.slice(-10)) + '">' + esc(phone) + "</button>";
  }

  function rowHtml(v) {
    var sub = [v.phone ? phoneBtn(v.phone) : "", esc(v.area || ""), v.ie ? "IE " + esc(v.ie) : "", esc(v.remarks || "")].filter(Boolean).join(" · ");
    var btn = function (val, label, cls) {
      return '<button type="button" class="' + cls + '" data-mark="' + esc(v.rowId) + '" data-val="' + val + '" aria-pressed="' + (v.attended === val) + '"' + (current.canMark ? "" : " disabled") + ">" + label + "</button>";
    };
    var contact = TEAM && v.attended === "no" && digits(v.phone).length === 10
      ? '<div class="contact"><a class="btn" href="tel:+91' + digits(v.phone) + '">Call</a><a class="btn" target="_blank" rel="noopener" href="' +
        esc(waLink("Namaskaram " + v.name + " 🙏 We missed you at " + current.title + ".", digits(v.phone))) + '">WhatsApp</a></div>'
      : "";
    var state = v.attended === "yes" ? " is-yes" : v.attended === "no" ? " is-no" : "";
    var missing = v.area && v.ie || String(v.rowId).indexOf("tmp-") === 0 ? ""
      : '<button type="button" class="missing" data-details="' + esc(v.rowId) + '">Add missing details</button>';
    return '<div class="row' + state + '"><div class="who"><div class="name"><b>' + esc(v.name) + "</b>" + (v.tag ? '<em class="tag">' + esc(v.tag) + "</em>" : "") + groupTag(v) +
      '</div><p class="sub">' + sub + (v.checkedIn ? " · checked in" : "") + "</p>" + missing + "</div>" +
      '<div class="seg" role="group" aria-label="Attendance for ' + esc(v.name) + '">' + btn("yes", "Present", "yes") + btn("no", "Absent", "no") + "</div>" + contact + "</div>";
  }

  function renderRows() {
    var q = query.trim().toLowerCase();
    var rows = current.volunteers.filter(function (v) {
      return !q || (v.name + " " + v.phone + " " + v.area).toLowerCase().indexOf(q) >= 0;
    });
    var total = current.volunteers.length;
    var present = current.volunteers.filter(function (v) { return v.attended === "yes"; }).length;
    var absent = current.volunteers.filter(function (v) { return v.attended === "no"; }).length;
    var marked = present + absent;
    $("rows").innerHTML = rows.length ? rows.map(rowHtml).join("")
      : current.loading ? '<p class="empty">Loading…</p>'
      : q ? '<p class="empty">No one matches.</p>'
      : '<div class="empty-card"><p>No volunteers yet.</p><button type="button" class="btn primary" data-nav="add">Add the first volunteer</button></div>';
    // The summary keeps its elements, so the bar glides to the new value instead of being redrawn.
    $("sumMarked").textContent = marked;
    $("sumTotal").textContent = total;
    $("chipYes").textContent = present + " present";
    $("chipNo").textContent = absent + " absent";
    $("barFill").style.transform = "scaleX(" + (total ? marked / total : 0) + ")";
    $("sumNote").textContent = current.canMark ? "" : "Marking opens on the day of the program.";
    $("sumNote").hidden = current.canMark;
    var extra = "";
    if (current.canMark && total > marked) extra += '<button type="button" class="btn primary wide" data-act="all">Mark the other ' + (total - marked) + " present</button>";
    $("extra").innerHTML = extra;
    $("extra").hidden = !extra;
    // Under the last row, where the person's thumb just was, so there is nothing to scroll back for.
    var done = current.volunteers.filter(function (v) { return v.inGroup; }).length;
    var fab = TEAM && total && marked === total && done < total;
    $("after").innerHTML = fab ? '<button type="button" class="fab" data-wa="' + waNow + '" data-act="group' + (waNow === "online" ? '"' : '" aria-disabled="true" title="WhatsApp is not connected"') + '><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3ZM8 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.3 0-6 1.2-6 3.5V19h8v-2.5c0-1 .4-1.9 1-2.6A9 9 0 0 0 8 13Zm8 0c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4Z"/></svg>Add to WhatsApp group</button>'
      : TEAM && total && done === total ? '<p class="grp-done">✓ All ' + total + " are in the WhatsApp group</p>" : "";
  }

  function renderRoster() {
    header(current.title, dateLabel(current), TEAM);
    $("addVol").hidden = false;
    $("delEvent").hidden = !(TEAM && current.custom && !current.loading && current.volunteers.length === 0);
    var had = document.activeElement && document.activeElement.id === "find";
    if (!$("rows")) {
      $("view").innerHTML = '<section class="sum" id="progress"><p class="sum-count"><b id="sumMarked">0</b> of <span id="sumTotal">0</span> marked</p>' +
        '<p class="chips"><span class="chip yes" id="chipYes"></span><span class="chip no" id="chipNo"></span></p>' +
        '<div class="bar" aria-hidden="true"><i id="barFill"></i></div><p class="meta" id="sumNote" hidden></p><div class="sum-act" id="extra" hidden></div></section>' +
        '<input type="search" id="find" class="search" placeholder="Search name or number" aria-label="Search volunteers"/><div id="rows"></div><div class="after" id="after"></div>';
    }
    $("find").value = query;
    $("find").hidden = current.volunteers.length <= 6;
    if (had) $("find").focus();
    renderRows();
  }

  function remindersOn() {
    return !!(window.Notification && Notification.permission === "granted" && store.get("att_push", false));
  }

  // The person's name without the team word: "Ravi Attendance" is just "Ravi".
  function personName() { return String((user && user.displayName) || "").replace(/[\s\-_(]*\battend(ance|ence)?\b\)?\s*$/i, "").trim(); }
  function myName() { return personName() || "Me"; }

  /* How shared messages are signed. A coordinator's link has nobody signed in. */
  function signOff() {
    var name = TEAM && personName();
    return "\n\nPranam" + (name ? ",\n" + name : "");
  }

  /* Who is signed in, top right. */
  // WhatsApp status, then the avatar. Without a sign-in only the status shows.
  function paintMe() {
    var on = !!(TEAM && token);
    $("me").hidden = !on;
    if (on) $("me").setAttribute("aria-label", "Your account, " + myName());
    else $("me").removeAttribute("aria-label");
  }

  function keepSession(data) {
    token = data.token;
    store.set("att_token", token);
    if (data.user) { user = data.user; store.set("att_user", user); }
  }

  // A small menu under the avatar. Tapping outside (or Esc) closes it.
  /* The profile page: who is signed in, today's date, WhatsApp, reminders and sign out. */
  function fillModal() {
    var on = remindersOn();
    var today = new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    var state = waLabel(waNow);
    $("modal").innerHTML =
      '<div class="prof-head"><i class="avatar big" aria-hidden="true">' + esc(myName().charAt(0).toUpperCase()) + '</i><div><h2 id="modalTitle">' + esc(myName()) + "</h2><p>" + esc(today) + "</p></div>" +
      '<button type="button" class="icon-btn" data-act="close-modal" aria-label="Close">✕</button></div>' +
      '<div class="prof-list"><div class="pop-row static"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19l1.4-3.9A8 8 0 1 1 9.9 18.6L5 19Z"/></svg>WhatsApp' +
      '<span class="wa" id="wa" data-state="' + esc(waNow) + '"><i aria-hidden="true"></i><span id="waText">' + esc(state) + '</span></span></div><div class="wa-prog" id="waProg" role="progressbar" aria-label="Connecting to WhatsApp"' + (waNow === "connecting" ? "" : " hidden") + "></div>" +
      '<button type="button" class="pop-row" data-act="wa-activity"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>WhatsApp activity<span class="chev" aria-hidden="true">›</span></button>' +
      '<button type="button" class="pop-row" data-act="remind"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2ZM10 21h4"/></svg>Reminders<span class="' + (on ? "is-on" : "is-off") + '">' + (on ? "On" : "Turn on") + "</span></button>" +
      '<button type="button" class="pop-row danger" data-act="signout"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5v16h5M15 8l4 4-4 4M19 12H9"/></svg>Sign out</button></div>';
  }

  function renderLogin(error, rise) {
    header("Attendance", "Sign in once; this phone stays signed in", false);
    $("nav").hidden = true;
    $("view").innerHTML = '<form class="login-drawer' + (rise ? " rise" : "") + '" id="login"><label class="field">Team<select name="role"><option value="attendance">Attendance</option><option value="nurturing">Nurturing</option><option value="admin">Admin</option></select></label>' +
      '<label class="field">Password<span class="pw"><input type="password" name="password" autocomplete="current-password" required/><button type="button" data-act="eye" aria-label="Show password" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12Z"/><circle cx="12" cy="12" r="3"/></svg></button></span></label>' +
      '<p class="error" role="alert">' + esc(error || "") + '</p><button class="btn primary wide">Sign in</button></form>';
  }

  function render() {
    if (TEAM && !token) return renderLogin();
    if (current) { renderRoster(); renderNav(); return; }
    if (!TEAM) { header("Attendance", "", false); $("view").innerHTML = '<p class="empty">Loading…</p>'; return; }
    renderList();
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

  /* "May-2024" → "2024-05", for a month field. */
  function monthValue(ie) {
    var m = /^([A-Za-z]{3})-(\d{4})$/.exec(ie || "");
    var i = m ? "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(m[1]) : -1;
    return i < 0 ? "" : m[2] + "-" + ("0" + (i / 3 + 1)).slice(-2);
  }
  function monthNow() { return new Date().toISOString().slice(0, 7); }
  function ieField(value) {
    return '<label class="field">IE completion (month and year)<input name="ie" type="month" placeholder="YYYY-MM" max="' + monthNow() + '" value="' + esc(monthValue(value)) + '" required/></label>';
  }
  /* Browsers without a month picker show a text box, so check what was typed. */
  function goodMonth(v) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(v) && v <= monthNow(); }

  function detailsSheet(v) {
    openSheet("Details for " + v.name, '<form id="detailsForm" data-row="' + esc(v.rowId) + '">' + ieField(v.ie) +
      '<label class="field">Area of stay<input name="area" value="' + esc(v.area) + '" required/></label><p class="error" role="alert"></p><button class="btn primary wide">Save</button></form>');
  }

  function submitDetails(form) {
    var ie = form.elements.ie.value.trim(), area = form.elements.area.value.trim();
    var error = form.querySelector(".error");
    if (!goodMonth(ie)) { error.textContent = "Enter the IE month as YYYY-MM, for example 2024-05."; return; }
    if (!area) { error.textContent = "Enter their area of stay."; return; }
    var rowId = form.dataset.row;
    current.volunteers.forEach(function (v) { if (v.rowId === rowId) { v.area = area; v.ie = ie; } });
    closeSheet();
    renderRows();
    enqueue("/attendance/details", { id: current.id, rowId: rowId, area: area, ieCompletion: ie });
  }

  function addSheet() {
    openSheet("Add volunteer", '<div class="upload" role="group" aria-label="Bring in a list">' +
      '<button type="button" class="tile" data-pick="listFile"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M5 20h14"/></svg><b>Upload file</b><small>CSV or text</small></button>' +
      '<button type="button" class="tile" data-pick="photoFile"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4V8Z"/><circle cx="12" cy="13" r="3.5"/></svg><b>Read a photo</b><small>AI reads it</small></button>' +
      '<button type="button" class="tile" data-act="paste-open" aria-expanded="false" aria-controls="pastePanel"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6v3H9V4Zm-2 1H5v15h14V5h-2M8 12h8M8 16h5"/></svg><b>Paste data</b><small>From a Sheet</small></button></div>' +
      '<div class="paste" id="pastePanel" hidden><label class="field">Paste the list<textarea id="pasteBox" rows="6" placeholder="Asha, 9876543210, Vijayanagar, 2024-05&#10;Ravi, 9123456780, MC Layout, 2023-11" spellcheck="false"></textarea></label>' +
      '<p class="meta">One person per line: name, number, area, IE month.</p><button type="button" class="btn primary wide" data-act="paste-read">Read this list</button></div>' +
      '<input type="file" id="listFile" accept=".csv,.txt,.tsv,text/plain,text/csv"/><input type="file" id="photoFile" accept="image/*"/>' +
      '<p class="error" id="readState" role="status"></p><form id="addForm" autocomplete="off">' +
      '<label class="field">Mobile number<input name="phone" type="tel" inputmode="numeric" maxlength="16" required/></label>' +
      '<label class="field">Name<input name="name" required/></label><div id="hints"></div>' +
      ieField("") + '<label class="field">Area of stay<input name="area" required/></label>' +
      '<label class="field">Remarks (optional)<input name="remarks" maxlength="200"/></label><p class="error" role="alert"></p>' +
      '<button class="btn primary wide">' + (current.canMark ? "Add and mark present" : "Add to the list") + "</button></form>");
    $("addForm").elements.phone.focus();
  }

  /* A phone photo is shrunk before it is sent. */
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var k = Math.min(1, 1600 / Math.max(img.width, img.height));
        var c = document.createElement("canvas");
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        resolve({ base64: c.toDataURL("image/jpeg", 0.85).split(",")[1], mimeType: "image/jpeg" });
      };
      img.onerror = function () { reject(Object.assign(new Error("That photo could not be opened."), { status: 400 })); };
      img.src = URL.createObjectURL(file);
    });
  }

  function readFile(input) {
    var file = input.files && input.files[0];
    if (!file) return;
    var photo = input.id === "photoFile";
    var state = $("readState");
    var id = current.id;
    state.textContent = photo ? "Reading the photo… this can take a minute." : "Reading the file…";
    (photo ? shrink(file) : file.text().then(function (text) { return { text: text }; }))
      .then(function (body) {
        return call("/attendance/read", Object.assign({ id: id }, body), null, photo ? 100000 : 15000);
      })
      .then(function (data) {
        if (!current || current.id !== id || !state.isConnected) return;
        found = data.rows;
        reviewSheet();
      })
      .catch(function (err) {
        state.textContent = err.status ? err.message : "You need network to read a list.";
        input.value = "";
      });
  }

  /* A list pasted into the box is read the same way as an uploaded file. */
  function readPasted() {
    var text = $("pasteBox").value.trim();
    var state = $("readState");
    var id = current.id;
    if (!text) { state.textContent = "Paste the list first."; $("pasteBox").focus(); return; }
    state.textContent = "Reading the list…";
    call("/attendance/read", { id: id, text: text }, null, 15000)
      .then(function (data) {
        if (!current || current.id !== id || !state.isConnected) return;
        found = data.rows;
        reviewSheet();
      })
      .catch(function (err) { state.textContent = err.status ? err.message : "You need network to read a list."; });
  }

  function reviewSheet() {
    var listed = current.volunteers.map(function (v) { return TEAM ? digits(v.phone) : ""; });
    var cell = function (name, label, value, type) {
      var input = '<input name="' + name + '" type="' + (type || "text") + '" placeholder="' + label + '" aria-label="' + label + '" value="' + esc(value) + '"/>';
      // A month box shows only dashes when empty, so it needs a caption.
      return type === "month" ? '<label class="cap">IE completion' + input + "</label>" : input;
    };
    openSheet("Check and add", '<form id="listForm" novalidate><p class="meta">All four details are needed. Fill in anything missing.</p>' + found.map(function (p, i) {
      var already = p.phone && listed.indexOf(p.phone) >= 0;
      return '<fieldset class="person" data-i="' + i + '"><label class="pick"><input type="checkbox" name="row"' + (already ? "" : " checked") + "/><span>" +
        esc(p.name || "(no name)") + (already ? "<small>Already on the list</small>" : "") + '</span></label><div class="cells">' +
        cell("pname", "Name", p.name) + cell("phone", "Mobile number", p.phone, "tel") + cell("ie", "IE month (YYYY-MM)", monthValue(p.ie), "month") + cell("area", "Area", p.area) + "</div></fieldset>";
    }).join("") + '<p class="error" role="alert"></p><button class="btn primary wide">' + (current.canMark ? "Add and mark present" : "Add to the list") + "</button></form>");
  }

  function addPerson(body) {
    current.volunteers.push({ rowId: "tmp-" + body.phone, name: body.name, area: body.area, ie: body.ieCompletion, phone: TEAM ? body.phone : "••••••" + body.phone.slice(-4), attended: body.attended, tag: "" });
    enqueue("/attendance/add", body);
  }

  function submitList(form) {
    var error = form.querySelector(".error");
    var bad = null;
    var picked = [].slice.call(form.querySelectorAll(".person")).filter(function (box) { return box.querySelector('[name="row"]').checked; }).map(function (box) {
      var get = function (n) { return box.querySelector('[name="' + n + '"]').value.trim(); };
      var p = { name: get("pname"), phone: mobile(get("phone")), ie: get("ie"), area: get("area") };
      if (!bad && !(p.name && p.area && p.phone && goodMonth(p.ie))) bad = box;
      checkPhone(box.querySelector('[name="phone"]'));
      return p;
    });
    if (!picked.length) { error.textContent = "Tick at least one person."; return; }
    if (bad) {
      error.textContent = "Fill in all four details, or untick that person.";
      bad.scrollIntoView({ block: "nearest" });
      return;
    }
    closeSheet();
    picked.forEach(function (p) {
      addPerson({ id: current.id, phone: p.phone, name: p.name, area: p.area, ieCompletion: p.ie, attended: current.canMark ? "yes" : "" });
    });
    renderRows();
    toast(picked.length + " added");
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
          if (!form.elements.ie.value) form.elements.ie.value = monthValue(data.items[0].ie);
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
    var phone = mobile(f.phone.value);
    var error = form.querySelector(".error");
    if (!phone) { error.textContent = ""; checkPhone(f.phone); if (!f.phone.value.trim()) error.textContent = BAD_MOBILE; f.phone.focus(); return; }
    if (current.volunteers.some(function (v) { return TEAM && digits(v.phone) === phone; })) { error.textContent = "That number is already on the list."; return; }
    var ie = f.ie.value.trim(), area = f.area.value.trim(), name = f.name.value.trim();
    if (!name) { error.textContent = "Enter their name."; f.name.focus(); return; }
    if (!goodMonth(ie)) { error.textContent = "Enter the IE month as YYYY-MM, for example 2024-05."; f.ie.focus(); return; }
    if (!area) { error.textContent = "Enter their area of stay."; f.area.focus(); return; }
    var attended = current.canMark ? "yes" : "";
    var body = { id: current.id, phone: phone, name: name, area: area, ieCompletion: ie, attended: attended, remarks: f.remarks.value.trim() };
    closeSheet();
    addPerson(body);
    renderRows();
    toast(body.name + " added");
  }

  function shareSheet(p) {
    openSheet("Share — " + p.title, '<p class="meta" id="shareState">Making the link…</p><div id="shareBody"></div>');
    call("/attendance/link", { id: p.id }).then(function (data) {
      if (!$("shareBody")) return;
      var url = new URL("attendance.html?t=" + data.token, location.href).href;
      var until = new Date(data.expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
      var text = "Namaskaram 🙏\nPlease mark attendance for *" + p.title + "* (" + dateLabel(p) + ").\n" + url + "\nThe link works until " + until + "." + signOff();
      $("shareState").textContent = "Works until " + until + ".";
      $("shareBody").innerHTML = '<div class="btn-row"><a class="btn primary" target="_blank" rel="noopener" href="' + esc(waLink(text)) + '">Send on WhatsApp</a></div>' +
        '<div class="btn-row"><button type="button" class="btn" data-copy="' + esc(url) + '">Copy link</button>' +
        '<button type="button" class="btn" data-stop="' + esc(p.id) + '">Stop old links</button></div>' +
        '<div class="btn-row"><button type="button" class="btn" data-qr="' + esc(p.id) + '">Venue QR for self check-in</button></div>';
    }).catch(function (err) { if ($("shareState")) $("shareState").textContent = err.status ? err.message : "You need network to make a link."; });
  }

  var qrCard = null; // { file, title, url } of the code on screen

  /* One picture with the program's name above the code, so a printed or forwarded copy says what it is for. */
  function qrPoster(src, title, when) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var c = document.createElement("canvas");
        var g = c.getContext("2d");
        var W = 600, font = "600 38px Georgia, serif";
        g.font = font;
        var lines = [""];
        title.split(/\s+/).forEach(function (word) {
          var next = (lines[lines.length - 1] + " " + word).trim();
          if (g.measureText(next).width > W - 60 && lines[lines.length - 1]) lines.push(word);
          else lines[lines.length - 1] = next;
        });
        var top = 40 + lines.length * 48 + 34;
        c.width = W; c.height = top + 520 + 56;
        g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
        g.textAlign = "center";
        g.fillStyle = "#4a3527"; g.font = font;
        lines.forEach(function (line, i) { g.fillText(line, W / 2, 68 + i * 48, W - 40); });
        g.fillStyle = "#5f574d"; g.font = "24px system-ui, sans-serif";
        g.fillText(when, W / 2, top - 8);
        g.drawImage(img, 40, top, 520, 520);
        g.fillText("Scan to mark your attendance", W / 2, top + 552);
        resolve(c.toDataURL("image/png"));
      };
      img.onerror = reject;
      img.src = src;
    });
  }

  function qrSheet(id) {
    var p = (current && current.id === id ? current : programs.filter(function (x) { return x.id === id; })[0]) || {};
    var url = new URL("volunteer-attendance.html?program=" + encodeURIComponent(id) + (String(id).indexOf("custom-") === 0 ? "&title=" + encodeURIComponent(p.title || "") : ""), location.href).href;
    qrCard = null;
    openSheet("Venue QR", '<p class="meta">Volunteers scan this on the day and check themselves in.</p><div id="qrBox"><p class="empty">Making the code…</p></div>');
    call("/attendance/qr", null, { url: url })
      .then(function (data) { return qrPoster(data.image, p.title || "Program", dateLabel(p)); })
      .then(function (poster) {
        if (!$("qrBox")) return;
        var bytes = Uint8Array.from(atob(poster.split(",")[1]), function (c) { return c.charCodeAt(0); });
        qrCard = { file: new File([bytes], "check-in-qr.png", { type: "image/png" }), title: p.title || "Program", url: url };
        $("qrBox").innerHTML = '<img class="qr" alt="Check-in QR code for ' + esc(p.title) + '" src="' + poster + '"/>' +
          '<div class="btn-row"><button type="button" class="btn primary" data-act="share-qr">Share</button><a class="btn" download="check-in-qr.png" href="' + poster + '">Save image</a></div>';
      })
      .catch(function () { if ($("qrBox")) $("qrBox").innerHTML = '<p class="error">You need network to show the code.</p>'; });
  }

  /* The phone's own share menu with the picture; where there is none, WhatsApp with the link. */
  function shareQr() {
    if (!qrCard) return;
    var text = "Check in for " + qrCard.title + ": " + qrCard.url + signOff();
    var data = { files: [qrCard.file], title: qrCard.title, text: text };
    if (navigator.canShare && navigator.canShare(data)) {
      navigator.share(data).catch(function (err) { if (err.name !== "AbortError") toast("Could not share. Save the image instead."); });
    } else window.open(waLink(text), "_blank", "noopener");
  }

  function sendSummary() {
    var vols = current.volunteers;
    var names = function (a) { return vols.filter(function (v) { return v.attended === a; }).map(function (v) { return v.name; }); };
    var yes = names("yes"), no = names("no"), rest = names("");
    var text = "*" + current.title + "* (" + dateLabel(current) + ")\nPresent: " + yes.length + " · Absent: " + no.length + (rest.length ? " · Not marked: " + rest.length : "") +
      (yes.length ? "\n\nPresent:\n" + yes.join("\n") : "") + (no.length ? "\n\nAbsent:\n" + no.join("\n") : "") + (rest.length ? "\n\nNot marked:\n" + rest.join("\n") : "");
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
          return '<label class="pick"><input type="checkbox" name="row" value="' + esc(v.rowId) + '" data-phone="' + esc(digits(v.phone).slice(-10)) + '"' + (v.attended === "yes" && !already ? " checked" : "") + "/>" + esc(v.name + already) + "</label>";
        }).join("") + '<p class="meta" id="groupInfo">Pick a group and we will check who is already in it. Only new people are added, with a random 1 to 2.5 minute gap between each. Anyone who cannot be added gets a join link.</p><p class="error" role="alert"></p><button class="btn primary wide">Add to group</button></form>';
    }).catch(function (err) { $("sheetBody").innerHTML = '<p class="error">' + esc(err.status ? err.message : "You need network for this.") + "</p>"; });
  }

  /* Choosing a group checks who is already in it: they are ticked off and left out, so only new people wait their turn. */
  function checkGroupMembers(select) {
    var form = select.form, info = $("groupInfo");
    if (!select.value) return;
    info.textContent = "Checking who is already in the group…";
    call("/attendance/group-members", null, { jid: select.value }).then(function (data) {
      if (!form.isConnected || form.elements.group.value !== select.value) return;
      var inside = {}; data.phones.forEach(function (ph) { inside[ph] = true; });
      var already = 0, fresh = 0;
      [].forEach.call(form.querySelectorAll('input[name="row"]'), function (box) {
        var label = box.parentNode;
        if (!label.dataset.name) label.dataset.name = label.textContent;
        if (inside[box.dataset.phone]) { already++; box.checked = false; box.disabled = true; label.lastChild.textContent = label.dataset.name.replace(/ \((in group|link sent)\)$/, "") + " (already in this group)"; }
        else { box.disabled = false; label.lastChild.textContent = label.dataset.name.replace(/ \((in group|link sent)\)$/, ""); if (current.volunteers.filter(function (v) { return v.rowId === box.value; })[0].attended === "yes") { box.checked = true; fresh++; } }
      });
      info.textContent = already + " already in this group · " + fresh + " new to add" + (fresh ? " (about " + Math.max(1, (fresh - 1) * 2) + " min)." : ".");
    }).catch(function () { info.textContent = "Could not check the group. Everyone ticked will be tried; those already in it are skipped."; });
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
        if (j.status === "queued" || j.status === "running" || j.status === "waiting") return pollJob(id, job);
        toast(j.status === "done" ? "Group: " + j.added + " added, " + (j.already || 0) + " already in, " + j.invited + " sent a join link" : "Group add stopped. Check the group.");
        if (current && current.id === id) loadRoster(id);
      }).catch(function (err) { if (!err.status) pollJob(id, job); });
    }, 10000);
  }

  /* ── WhatsApp activity page: opened from the Profile sheet ── */

  var actFilter = "all", actData = store.get("att_wa_activity", null);
  var ACT_FILTERS = [["all", "All"], ["group", "Group adds"], ["message", "Messages"], ["bad", "Problems"]];
  function actProblem(e) { return !e.ok || e.warn || e.failed > 0 || e.people.some(function (p) { return p.bad; }); }

  function actCard(e) {
    var count = function (o) { return e.people.filter(function (p) { return p.outcome === o; }).length; };
    var stats = [];
    if (e.kind === "group") {
      stats.push(['ok', (count("Added") + count("Added by hand") || e.added) + " added"], ["", count("Already in") + " already in"]);
      if (count("Join link sent") || e.invited) stats.push(["warn", (count("Join link sent") || e.invited) + " join link"]);
      if (count("Failed") || e.failed) stats.push(["bad", (count("Failed") || e.failed) + " failed"]);
    } else if (e.kind === "message") {
      stats.push(["ok", (e.sent || count("Sent")) + " sent"]);
      if (e.failed || e.people.some(function (p) { return p.bad; })) stats.push(["bad", (e.failed || e.people.filter(function (p) { return p.bad; }).length) + " not sent"]);
    }
    if (e.status && e.status !== "done") stats.push(["warn", e.status]);
    var when = new Date(e.at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    var meta = [when, e.group, e.who ? "by " + e.who : ""].filter(Boolean).join(" · ");
    var people = e.people.length ? '<ul class="act-people">' + e.people.map(function (p) {
      return '<li class="' + (p.bad ? "bad" : "") + '"><span>' + esc(p.name || "Unknown") + "<small>" + phoneBtn(p.phone) + "</small>" +
        (p.reason ? '<small class="why">' + esc(p.reason) + "</small>" : "") + "</span><em>" + esc(p.outcome) + "</em></li>";
    }).join("") + "</ul>" : "";
    var hand = e.people.filter(function (p) { return p.manual; });
    var manual = hand.length ? '<div class="act-manual"><p><b>Please add ' + (hand.length === 1 ? "this person" : "these " + hand.length + " people") + " by hand.</b> Sandesha could not. In WhatsApp, open the group, tap Add participant and paste the number, one by one.</p><ul>" +
      hand.map(function (p) { return "<li><span>" + esc(p.name || "Unknown") + "<small>+91 " + esc(p.phone) + '</small></span><button type="button" class="act-copy" data-act="copy" data-text="+91' + esc(p.phone) + '">Copy</button></li>'; }).join("") +
      '</ul>' + (e.jobId ? '<button type="button" class="btn primary wide" data-act="hand-open" data-job="' + esc(e.jobId) + '">I added them</button>' : "") + "</div>" : "";
    var errs = e.errors.length ? '<p class="act-note">' + e.errors.map(esc).join("<br>") + "</p>" : "";
    var open = people || errs || e.detail;
    return '<article class="act-card' + (actProblem(e) ? " bad" : "") + '" data-id="' + esc(e.id) + '"><button type="button" class="act-top" data-act="act-toggle" aria-expanded="false"' + (open ? "" : " disabled") + "><b>" + esc(e.title) + '</b><p class="act-meta">' + esc(meta) + "</p>" +
      (stats.length ? '<div class="act-stats">' + stats.map(function (s) { return '<span class="act-stat ' + s[0] + '">' + esc(s[1]) + "</span>"; }).join("") + "</div>" : "") + "</button>" +
      (open ? '<div class="act-more"><div>' + (e.detail ? '<p class="act-note" style="color:var(--mid)">' + esc(e.detail) + "</p>" : "") + errs + manual + people + "</div></div>" : "") + "</article>";
  }

  /* After adding people to the group by hand, the team says who they added. */
  function handSheet(jobId) {
    var item = actData && actData.items.filter(function (x) { return x.jobId === jobId; })[0];
    var left = item ? item.people.filter(function (p) { return p.manual; }) : [];
    if (!left.length) { toast("Nobody is left to mark."); return; }
    openSheet("Who did you add?",
      '<form id="handForm" data-job="' + esc(jobId) + '"><p class="lead">Tick the people you added to the group yourself. The others stay on the list so you can still add them.</p>' +
      left.map(function (p) { return '<label class="pick"><input type="checkbox" name="phone" value="' + esc(p.phone) + '"/><span>' + esc(p.name || "Unknown") + "<small>+91 " + esc(p.phone) + "</small></span></label>"; }).join("") +
      '<p class="error" role="alert"></p>' +
      '<div class="btn-row">' + (left.length > 1 ? '<button type="button" class="btn" data-act="hand-all">Select all</button>' : "") + '<button type="submit" class="btn primary">Mark as added</button></div></form>');
  }
  function submitHand(form) {
    var phones = [].slice.call(form.querySelectorAll('input[name="phone"]:checked')).map(function (el) { return el.value; });
    var error = form.querySelector(".error"), button = form.querySelector('button[type="submit"]');
    if (!phones.length) { error.textContent = "Tick at least one person."; return; }
    error.textContent = "";
    button.disabled = true;
    call("/attendance/group-manual", { jobId: form.dataset.job, phones: phones }).then(function (data) {
      closeSheet();
      toast(data.marked + (data.marked === 1 ? " person" : " people") + " marked as added");
      loadActivity();
    }).catch(function (err) { button.disabled = false; error.textContent = err.status ? err.message : "You need network for this."; });
  }

  /** Puts text on the clipboard; the button says "Copied" for a moment. */
  function copyText(text, btn) {
    var done = function () {
      var was = btn.dataset.label || btn.textContent;
      btn.dataset.label = was; btn.textContent = "Copied"; btn.classList.add("done");
      clearTimeout(btn._t); btn._t = setTimeout(function () { btn.textContent = was; btn.classList.remove("done"); }, 1500);
    };
    var legacy = function () { // older browsers, or when the clipboard API is refused
      var t = document.createElement("textarea"); t.value = text; t.setAttribute("readonly", ""); t.style.position = "fixed"; t.style.opacity = "0"; document.body.appendChild(t); t.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(t);
      if (ok) done(); else toast("Could not copy. Select the number and copy it.");
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, legacy);
    else legacy();
  }

  function renderActivity() {
    var d = actData;
    var state = waNow;
    var list = d ? d.items.filter(function (e) { return actFilter === "all" || (actFilter === "bad" ? actProblem(e) : e.kind === actFilter); }) : [];
    $("actBody").innerHTML = '<p class="act-status" data-state="' + esc(state) + '"><i aria-hidden="true"></i>WhatsApp is ' + esc(state) + '</p><div class="wa-prog" role="progressbar" aria-label="Connecting to WhatsApp"' + (state === "connecting" ? "" : " hidden") + "></div>" +
      '<div class="act-filters" role="group" aria-label="Filter">' + ACT_FILTERS.map(function (f) { return '<button type="button" data-act="act-filter" data-f="' + f[0] + '" aria-pressed="' + (actFilter === f[0]) + '">' + f[1] + "</button>"; }).join("") + "</div>" +
      (!d ? '<p class="empty">Loading…</p>' : list.length ? list.map(actCard).join("") : '<p class="empty">Nothing here yet. Group adds and messages appear as they happen.</p>');
  }

  function loadActivity() {
    call("/attendance/wa-activity").then(function (data) {
      actData = data; store.set("att_wa_activity", data);
      var keep = $("actBody").scrollTop, open = [].map.call($("actBody").querySelectorAll(".act-card.is-open"), function (c) { return c.dataset.id; });
      renderActivity();
      open.forEach(function (id) { var c = $("actBody").querySelector('.act-card[data-id="' + id + '"]'); if (c) { c.classList.add("is-open"); c.querySelector(".act-top").setAttribute("aria-expanded", "true"); } });
      $("actBody").scrollTop = keep;
    }).catch(function (err) { if (!actData) $("actBody").innerHTML = '<p class="error">' + esc(err.status ? err.message : "You need network for this.") + "</p>"; });
  }

  function openActivity() {
    $("modal").close();
    history.pushState({ act: true }, "");
    renderActivity(); // what was seen last time shows at once; the fresh list replaces it
    $("act").inert = false;
    $("act").classList.add("open");
    loadActivity();
  }
  function closeActivity() { $("act").classList.remove("open"); $("act").inert = true; }

  /* ── Reminders and sign-in ── */

  function turnOnReminders() {
    if (!("serviceWorker" in navigator) || !window.PushManager) { toast("This browser cannot show reminders. On iPhone, add this page to the Home Screen first."); return; }
    toast("Turning reminders on…");
    Notification.requestPermission().then(function (perm) {
      if (perm !== "granted") throw new Error("Notifications are blocked. Allow them in the browser settings.");
      return navigator.serviceWorker.register("sw.js").then(function () { return navigator.serviceWorker.ready; });
    }).then(function (reg) {
      return call("/attendance/push-key").then(function (data) {
        var raw = atob((data.key + "===".slice((data.key.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
        var key = Uint8Array.from(raw, function (c) { return c.charCodeAt(0); });
        var subscribe = reg.pushManager.getSubscription().then(function (sub) { return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }); });
        // Some browsers never answer: say so rather than sit there.
        var slow = new Promise(function (_, reject) {
          setTimeout(function () { reject(new Error("This browser did not turn notifications on. Try Chrome, and check your network.")); }, 20000);
        });
        return Promise.race([subscribe, slow]);
      });
    }).then(function (sub) {
      return call("/attendance/subscribe", { subscription: sub.toJSON() });
    }).then(function (data) {
      store.set("att_push", true);
      if ($("modal").open) fillModal();
      toast(data.delivered ? "Reminders are on — a test notification was sent" : "Saved, but the test notification could not be sent");
      render();
    }).catch(function (err) { toast(err.message); });
  }

  function signOut() {
    // Names and numbers do not stay on a signed-out phone.
    Object.keys(localStorage).forEach(function (k) { if (/^att_(roster_|programs|token|push|user|wa_activity)/.test(k)) store.del(k); });
    token = ""; user = null; current = null; programs = [];
    closeSheet();
    closeActivity();
    $("modal").close();
    // Back to the team choice, not to a second sign-in page.
    location.replace("admin.html");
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
    else if (d.act === "older") { showOlder = true; renderList(); }
    else if (el.id === "back") history.back();
    else if (d.act === "del-event") {
      if (current && confirm("Delete \"" + current.title + "\"? This cannot be undone.")) {
        call("/attendance/delete-event", { id: current.id }).then(function () { store.set("att_roster_" + current.id, null); history.back(); }, function (err) { toast(err.message); });
      }
    }
    else if (el.id === "me") { fillModal(); $("modal").showModal(); }
    else if (d.act === "close-modal") $("modal").close();
    else if (d.act === "eye") {
      var pw = el.parentNode.querySelector("input"), show = pw.type === "password";
      pw.type = show ? "text" : "password";
      el.setAttribute("aria-pressed", String(show));
      el.setAttribute("aria-label", show ? "Hide password" : "Show password");
    }
    else if (d.open) { if (d.group) pendingGroup = d.open; openProgram(d.open); }
    else if (d.pick) $(d.pick).click();
    else if (d.details) detailsSheet(current.volunteers.filter(function (x) { return x.rowId === d.details; })[0]);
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
    } else if (d.act === "group") {
      if (waNow !== "online") toast("WhatsApp is not connected. Try again once it is back.");
      else groupSheet();
    }
    else if (d.act === "new-event") eventSheet();
    else if (d.act === "wa-activity") openActivity();
    else if (d.act === "act-close") history.back();
    else if (d.act === "act-filter") { actFilter = d.f; renderActivity(); }
    else if (d.act === "copy") copyText(d.text, el);
    else if (d.act === "paste-open") { var panel = $("pastePanel"); panel.hidden = !panel.hidden; el.setAttribute("aria-expanded", String(!panel.hidden)); if (!panel.hidden) $("pasteBox").focus(); }
    else if (d.act === "paste-read") readPasted();
    else if (d.act === "hand-open") handSheet(d.job);
    else if (d.act === "hand-all") { var hb = el.closest("form").querySelectorAll('input[name="phone"]:not(:disabled)'), allOn = [].every.call(hb, function (b) { return b.checked; }); [].forEach.call(hb, function (b) { b.checked = !allOn; }); el.textContent = allOn ? "Select all" : "Clear all"; }
    else if (d.act === "act-toggle") { var card = el.closest(".act-card"); var on = card.classList.toggle("is-open"); el.setAttribute("aria-expanded", String(on)); }
    else if (d.act === "remind") { closeSheet(); turnOnReminders(); }
    else if (d.act === "install") {
      if (installEvent) { var ev = installEvent; installEvent = null; closeSheet(); ev.prompt(); ev.userChoice.then(function (c) { if (c.outcome !== "accepted") snooze("att_nudge_install", 2); }); }
    } else if (d.act === "nudge-later") { snooze(d.key, Number(d.days)); closeSheet(); if (d.key === "att_nudge_install") setTimeout(function () { nudge(false); }, 400); }
    else if (d.act === "signout") {
      if (!queue.length || confirm(queue.length + " changes have not been sent yet. Sign out and send them after the next sign-in?")) signOut();
    } else if (d.nav) {
      if (current) {
        if (d.nav === "add") addSheet();
        else if (d.nav === "share") shareSheet(current);
        else if (d.nav === "qr") qrSheet(current.id);
        else if (d.nav === "summary") sendSummary();
        else $("view").scrollTo(0, 0);
      } else { tab = d.nav; render(); $("view").scrollTop = 0; }
    } else if (d.qr) qrSheet(d.qr);
    else if (d.act === "share-qr") shareQr();
    else if (d.copy) navigator.clipboard.writeText(d.copy).then(function () { toast("Link copied"); }, function () { toast("Could not copy"); });
    else if (d.stop) {
      call("/attendance/link", { id: d.stop, stop: true }).then(function () { closeSheet(); toast("Links sent earlier no longer work"); }).catch(failed);
    } else if (d.hint) {
      var p = JSON.parse(d.hint), f = $("addForm").elements;
      f.phone.value = p.phone; f.name.value = p.name; f.area.value = p.area; f.ie.value = monthValue(p.ie);
      $("hints").innerHTML = "";
    }
  });

  document.addEventListener("input", function (e) {
    if (e.target.id === "pasteBox" && $("readState")) $("readState").textContent = "";
    // Once a number is flagged, the message clears as soon as it is right.
    if (e.target.name === "phone" && e.target.getAttribute("aria-invalid")) checkPhone(e.target);
    if (e.target.id === "find") { query = e.target.value; renderRows(); }
    else if (e.target.form && e.target.form.id === "addForm" && (e.target.name === "phone" || e.target.name === "name")) suggest(e.target);
  });

  // A tap on the dimmed area (the dialog itself, not what is inside) closes it.
  $("modal").addEventListener("click", function (e) {
    var r = this.getBoundingClientRect();
    if (e.target === this && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) this.close();
  });

  document.addEventListener("change", function (e) {
    if (e.target.type === "file") readFile(e.target);
  });

  // Checked on leaving the field, never while first typing it.
  document.addEventListener("focusout", function (e) {
    if (e.target.name === "phone" && e.target.form) checkPhone(e.target);
  });

  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });
  document.addEventListener("change", function (e) { if (e.target.form && e.target.form.id === "groupForm" && e.target.name === "group") checkGroupMembers(e.target); });

  document.addEventListener("submit", function (e) {
    e.preventDefault();
    var form = e.target;
    if (form.id === "addForm") submitAdd(form);
    else if (form.id === "eventForm") submitEvent(form);
    else if (form.id === "groupForm") submitGroup(form);
    else if (form.id === "handForm") submitHand(form);
    else if (form.id === "listForm") submitList(form);
    else if (form.id === "detailsForm") submitDetails(form);
    else if (form.id === "login") {
      var button = form.querySelector("button");
      button.disabled = true;
      var slow = setTimeout(function () { button.textContent = "Signing in…"; }, 300);
      call("/vjn/login", { role: form.elements.role.value, password: form.elements.password.value }).then(function (data) {
        clearTimeout(slow);
        keepSession(data);
        render();
        loadPrograms().then(function () { nudge(true); });
        flush();
      }).catch(function (err) {
        clearTimeout(slow);
        button.disabled = false;
        button.textContent = "Sign in";
        form.querySelector(".error").textContent = err.status ? err.message : "Cannot reach the server. Check your network.";
        if (err.status === 401) {
          var box = form.querySelector(".pw"), field = box.querySelector("input");
          box.classList.remove("shake");
          void box.offsetWidth;
          box.classList.add("shake");
          field.focus();
          field.select();
        }
      });
    }
  });

  /* ── Nudges: install the app, turn reminders on ── */

  var installEvent = null;
  var DAY = 86400000;
  window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvent = e; });
  window.addEventListener("appinstalled", function () { store.set("att_installed", true); installEvent = null; closeSheet(); toast("App installed"); });

  /* Running from the home screen? Known for sure when opened that way; a phone that installed it earlier is remembered. */
  function isInstalled() {
    var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
    if (standalone) store.set("att_installed", true);
    return standalone || store.get("att_installed", false);
  }
  var snoozed = function (key) { return Date.now() - store.get(key, 0) < 0; };
  var snooze = function (key, days) { store.set(key, Date.now() + days * DAY); };

  function installSheet() {
    var ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    var how = installEvent ? '<div class="btn-row"><button type="button" class="btn primary" data-act="install">Install the app</button><button type="button" class="btn" data-act="nudge-later" data-key="att_nudge_install" data-days="2">Not now</button></div>'
      : '<p class="meta">' + (ios ? "Tap Share, then <b>Add to Home Screen</b>." : "Tap the menu (⋮), then <b>Install app</b>.") +
        '</p><div class="btn-row"><button type="button" class="btn primary" data-act="nudge-later" data-key="att_nudge_install" data-days="2">Got it</button></div>';
    openSheet("Install this app", '<p class="lead">Open attendance in one tap from your home screen.' + (ios ? " iPhone needs it installed for reminders." : "") + "</p>" + how);
  }

  function reminderSheet() {
    var blocked = window.Notification && Notification.permission === "denied";
    openSheet("Turn on reminders", '<p class="lead">You will be told the evening before an event, on the morning of it, and when it ends so you can mark who came.</p>' +
      (blocked ? '<p class="meta">Notifications are blocked for this site. Allow them in the browser or phone settings, then come back.</p><div class="btn-row"><button type="button" class="btn primary" data-act="nudge-later" data-key="att_nudge_remind" data-days="7">Got it</button></div>'
        : '<div class="btn-row"><button type="button" class="btn primary" data-act="remind">Turn on reminders</button><button type="button" class="btn" data-act="nudge-later" data-key="att_nudge_remind" data-days="1">Not now</button></div>'));
  }

  /* Right after sign-in (fresh) or when the page opens: install first, then reminders. Asks again later if put off. */
  function nudge(fresh) {
    if (!TEAM || !token || $("sheet").classList.contains("open") || ($("modal") && $("modal").open)) return;
    if (!isInstalled() && (fresh || !snoozed("att_nudge_install"))) return installSheet();
    if (!remindersOn() && "Notification" in window && (isInstalled() || !/iphone|ipad|ipod/i.test(navigator.userAgent)) && (fresh || !snoozed("att_nudge_remind"))) reminderSheet();
  }

  /* A notification opens its event: ?event=<id> on a fresh start, or a message from the service worker when the desk is already open. */
  function openFromNotice(id) {
    if (!TEAM || !token || !id) return;
    var go = function () { if (programs.some(function (p) { return p.id === id; })) openProgram(id); };
    if (programs.length) go(); else loadPrograms().then(go);
  }
  var wanted = new URLSearchParams(location.search).get("event");
  if (wanted && history.replaceState) history.replaceState(null, "", location.pathname);
  if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", function (e) { if (e.data && e.data.openEvent) openFromNotice(e.data.openEvent); });

  /* ── Start ── */

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(function () {});
    // A new version took over: reload so the phone runs it (there is no hard refresh on a phone).
    // Held back while a form is open or marks are waiting to be sent; the next open picks it up.
    var hadWorker = !!navigator.serviceWorker.controller, reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadWorker || reloaded) return;
      if ($("sheet").classList.contains("open") || queue.length) { toast("Updated. Close this and reopen the app to use the new version."); return; }
      reloaded = true; location.reload();
    });
  }
  saveQueue();
  checkWa();
  if (!TEAM) {
    if (current) current = withPending(current);
    render();
    loadRoster();
    flush();
  } else if (token) {
    render();
    loadPrograms().then(function () { if (wanted) openFromNotice(wanted); else setTimeout(function () { nudge(false); }, 1500); });
    flush();
    // A fresh token each visit, so a phone in use stays signed in.
    call("/vjn/refresh", { token: token }).then(function (data) { keepSession(data); paintMe(); }).catch(failed);
  } else render();
})();

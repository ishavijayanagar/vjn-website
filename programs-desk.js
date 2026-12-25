/* Programs team in admin.html, laid out like the attendance desk: the list is the
   home page, with a floating tab bar, a round Profile button and a profile drawer.
   It drives the existing admin controls, so admin.js keeps all the behaviour. */
(function () {
  "use strict";
  function $(id) { return document.getElementById(id); }
  var app = $("adminApp");
  if (!app) return;

  function svg(d) { return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + d + '"/></svg>'; }
  var TABS = [
    { page: "events", cls: "is-events", title: "Programs", label: "Programs", icon: "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM4 10h16M8 3v4M16 3v4" },
    { page: "programVolunteers", cls: "is-pv", title: "Volunteers", label: "Volunteers", icon: "M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 21a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8M18 14a7 7 0 0 1 4 7" },
  ];

  var dock = document.createElement("div");
  dock.className = "pd-dock";
  dock.hidden = true;
  dock.innerHTML =
    '<nav class="pd-nav" aria-label="Sections"><span class="pd-pill" aria-hidden="true"></span>' +
    TABS.map(function (t) { return '<button type="button" data-pd-tab="' + t.page + '">' + svg(t.icon) + t.label + "</button>"; }).join("") +
    '</nav><button type="button" class="pd-me" aria-haspopup="dialog">' + svg("M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 8 0 0 1 16 0") + "Profile</button>";
  document.body.appendChild(dock);

  var modal = document.createElement("dialog");
  modal.className = "pd-modal";
  modal.setAttribute("aria-labelledby", "pdName");
  document.body.appendChild(modal);

  var add = document.createElement("button");
  add.type = "button";
  add.className = "pd-new";
  add.textContent = "+ New program";
  add.hidden = true;
  app.querySelector(".admin-bar").appendChild(add);
  add.addEventListener("click", function () { $("addItemBtn").click(); });

  function currentTab() {
    if (document.body.getAttribute("data-role") !== "programs" || app.classList.contains("hidden")) return null;
    return TABS.filter(function (t) { return app.classList.contains(t.cls); })[0] || null;
  }

  function sync() {
    var tab = currentTab();
    dock.hidden = !tab;
    add.hidden = !tab || tab.page !== "events";
    if (add.disabled !== $("addItemBtn").disabled) add.disabled = $("addItemBtn").disabled;
    if (!tab) return;
    var title = $("adminPageTitle");
    if (title.textContent !== tab.title) title.textContent = tab.title;
    var on;
    dock.querySelectorAll("[data-pd-tab]").forEach(function (b) {
      if (b.getAttribute("data-pd-tab") === tab.page) { on = b; b.setAttribute("aria-current", "page"); }
      else b.removeAttribute("aria-current");
    });
    var pill = dock.querySelector(".pd-pill");
    pill.style.width = on.offsetWidth + "px";
    pill.style.transform = "translateX(" + on.offsetLeft + "px)";
  }

  var watch = new MutationObserver(sync);
  watch.observe(app, { attributes: true, attributeFilter: ["class"] });
  watch.observe(document.body, { attributes: true, attributeFilter: ["data-role"] });
  watch.observe($("addItemBtn"), { attributes: true, attributeFilter: ["disabled"] });
  watch.observe($("adminPageTitle"), { childList: true });
  window.addEventListener("resize", sync);

  function row(act, icon, label, extra) {
    return '<button type="button" class="pd-row' + (act === "logout" ? " danger" : "") + '" data-pd-act="' + act + '">' + svg(icon) +
      "<b>" + label + "</b>" + (extra || '<i aria-hidden="true">›</i>') + "</button>";
  }

  function openProfile() {
    var greet = $("hubGreeting");
    var name = greet.lastChild && greet.childNodes.length > 1 ? greet.lastChild.textContent : "Programs team";
    var alerts = $("queryNotifyBtn");
    var today = new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" });
    modal.innerHTML =
      '<div class="pd-head"><span class="pd-avatar" aria-hidden="true"></span><div><h2 id="pdName"></h2><p>' + today + "</p></div>" +
      '<button type="button" class="pd-close" data-pd-act="close" aria-label="Close">✕</button></div>' +
      '<div class="pd-list">' +
      '<div class="pd-pair">' + row("attendance", "M9 11l3 3 9-9M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h11", "Volunteer attendance", " ") +
      '<button type="button" class="pd-copy" data-pd-act="copy" aria-label="Copy the attendance link">Copy link</button></div>' +
      (alerts.hidden ? "" : row("alerts", "M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2ZM10 21h4", "Alerts", "<em>" + (alerts.classList.contains("is-on") ? "On" : "Turn on") + "</em>")) +
      row("settings", "M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4", "Settings") +
      row("logout", "M10 4H5v16h5M15 8l4 4-4 4M19 12H9", "Sign out") +
      "</div>";
    modal.querySelector("#pdName").textContent = name;
    modal.querySelector(".pd-avatar").textContent = name.charAt(0).toUpperCase();
    modal.showModal();
  }

  function copyLink(btn) {
    var url = new URL("volunteer-attendance.html", location.href).href;
    var done = function () { btn.textContent = "Copied"; };
    var fail = function () { prompt("Copy this link:", url); };
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, fail);
    else fail();
  }

  dock.addEventListener("click", function (e) {
    var b = e.target.closest("button");
    if (!b) return;
    if (b.classList.contains("pd-me")) { openProfile(); return; }
    var page = b.getAttribute("data-pd-tab");
    if (currentTab() && currentTab().page === page) return;
    var card = document.querySelector('.admin-card[data-admin-page="' + page + '"]');
    card.click();
  });

  modal.addEventListener("click", function (e) {
    // A tap on the dimmed area closes it.
    if (e.target === modal && e.clientY < modal.getBoundingClientRect().top) { modal.close(); return; }
    var b = e.target.closest("[data-pd-act]");
    if (!b) return;
    var act = b.getAttribute("data-pd-act");
    if (act === "copy") { copyLink(b); return; }
    modal.close();
    if (act === "attendance") window.open("volunteer-attendance.html", "_blank", "noopener");
    else if (act === "alerts") $("queryNotifyBtn").click();
    else if (act === "settings") $("settingsBtn").click();
    else if (act === "logout") $("logoutBtn").click();
  });

  sync();
})();

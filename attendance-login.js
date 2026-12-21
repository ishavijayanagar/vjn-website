/* Admin login screen → Attendance: the password is asked for in a bottom drawer,
   then the attendance app opens already signed in. */
(function () {
  "use strict";
  var drawer = document.getElementById("attDrawer");
  var opener = document.getElementById("attOpen");
  if (!drawer || !opener) return;
  var form = drawer.querySelector("form");
  var input = form.elements.password;
  var eye = drawer.querySelector(".admin-password-toggle");
  var error = drawer.querySelector(".att-drawer-error");
  var button = form.querySelector(".submit-btn");

  function reveal(on) {
    input.type = on ? "text" : "password";
    eye.setAttribute("aria-pressed", String(on));
    eye.setAttribute("aria-label", on ? "Hide password" : "Show password");
  }

  /* A wrong password: the field shakes and takes the cursor back. */
  function shake() {
    var box = input.closest(".admin-password-wrap");
    box.classList.remove("shake");
    void box.offsetWidth; // start again if it is still running
    box.classList.add("shake");
    input.focus();
    input.select();
  }

  opener.addEventListener("click", function () {
    // Already signed in on this phone: straight through.
    try { if (localStorage.getItem("att_token")) { location.href = "attendance.html"; return; } } catch (e) {}
    form.reset();
    reveal(false);
    error.textContent = "";
    drawer.showModal();
    input.focus();
  });

  eye.addEventListener("click", function () { reveal(input.type === "password"); });
  drawer.querySelector("[data-att-close]").addEventListener("click", function () { drawer.close(); });
  // A tap on the dimmed area closes it.
  drawer.addEventListener("click", function (e) {
    if (e.target === drawer && e.clientY < drawer.getBoundingClientRect().top) drawer.close();
  });

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    error.textContent = "";
    button.disabled = true;
    // Only said if it is slow, so a quick answer never flickers.
    var slow = setTimeout(function () { button.textContent = "Signing in…"; }, 300);
    fetch(String(window.SANDESHA_API_URL || "").replace(/\/$/, "") + "/vjn/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "attendance", password: input.value }),
    })
      .then(function (res) { return res.json(); })
      .finally(function () { clearTimeout(slow); })
      .then(function (data) {
        if (!data.token) throw Object.assign(new Error(data.error || "Login failed."), { shown: true });
        localStorage.setItem("att_token", JSON.stringify(data.token));
        localStorage.setItem("att_user", JSON.stringify(data.user || null));
        location.href = "attendance.html";
      })
      .catch(function (err) {
        error.textContent = err.shown ? err.message : "Cannot reach the server. Check your network.";
        button.disabled = false;
        button.textContent = "Sign in";
        if (err.shown) shake();
      });
  });
})();

/**
 * Progressive enhancement script shared by POC 3 and POC 4 dashboards.
 * Provides instant button pending states and in-place `<main>` HTML swaps on
 * form submissions and filter clicks so interactions feel instant without full
 * page reloads, while degrading gracefully to standard HTML navigation.
 */
export const DASHBOARD_ENHANCE_SCRIPT = `<script>
(function () {
  if (!window.fetch || !window.DOMParser || !window.FormData) return;

  function swapMain(html, nextUrl, push) {
    var doc = new DOMParser().parseFromString(html, "text/html");
    var nextMain = doc.querySelector("main.container");
    var curMain = document.querySelector("main.container");
    if (!nextMain || !curMain) {
      document.open();
      document.write(html);
      document.close();
      return;
    }
    var prevScroll = window.scrollY;
    curMain.replaceWith(nextMain);
    if (nextUrl && window.history && window.history.replaceState) {
      if (push) window.history.pushState({}, "", nextUrl);
      else window.history.replaceState({}, "", nextUrl);
    }
    window.scrollTo(0, prevScroll);
  }

  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if ((form.method || "get").toLowerCase() !== "post") return;
    e.preventDefault();

    var submitter = e.submitter instanceof HTMLElement ? e.submitter : form.querySelector('button[type="submit"], button:not([type])');
    var body = new FormData(form);
    if (submitter && submitter.name) {
      body.set(submitter.name, submitter.value || "");
    }

    var btns = form.querySelectorAll("button");
    btns.forEach(function (b) { b.disabled = true; b.style.opacity = "0.65"; });
    if (submitter) {
      submitter.dataset.origHtml = submitter.innerHTML;
      submitter.textContent = "Working...";
    }

    fetch(form.action, { method: "POST", body: body, credentials: "same-origin" })
      .then(function (res) {
        return res.text().then(function (html) { return { res: res, html: html }; });
      })
      .then(function (out) {
        if (!out.res.ok) {
          document.open();
          document.write(out.html);
          document.close();
          return;
        }
        swapMain(out.html, out.res.url, false);
      })
      .catch(function () {
        form.submit();
      });
  });

  document.addEventListener("click", function (e) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    var link = e.target instanceof Element ? e.target.closest("a.metric-card, nav.filter-bar a, a.reset-link, .attention-banner a") : null;
    if (!(link instanceof HTMLAnchorElement)) return;
    e.preventDefault();
    link.style.opacity = "0.65";
    fetch(link.href, { credentials: "same-origin" })
      .then(function (res) { return res.text().then(function (html) { return { res: res, html: html }; }); })
      .then(function (out) {
        swapMain(out.html, out.res.url || link.href, true);
      })
      .catch(function () {
        window.location.href = link.href;
      });
  });

  window.addEventListener("popstate", function () {
    fetch(window.location.href, { credentials: "same-origin" })
      .then(function (res) { return res.text(); })
      .then(function (html) { swapMain(html, window.location.href, false); })
      .catch(function () { window.location.reload(); });
  });
})();
</script>`;

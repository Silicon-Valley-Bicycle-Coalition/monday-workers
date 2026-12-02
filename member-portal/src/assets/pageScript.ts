// The small behaviours every page may need, loaded by page() on every page as a hashed,
// same-origin file (static.ts), so the baseline CSP can carry script-src 'self' and no page needs
// an inline handler. Listeners are delegated from document, so they also cover markup that
// portalTabs.ts swaps in after a tab click.
//
// - Footer language picker: choosing a language submits its form with the current path and query
//   as `to`, so /lang returns the member to the page they were on. Without script the form's
//   button-less <select> does nothing, as before.
// - Print buttons: a button with data-print prints the page (tax letter, org statement).
// - Matching gifts search frame: grows the #dd-search-frame iframe to the height its document
//   reports. Only messages from that frame's own window count, and the value is bounded.
//
// Plain ES5 so it parses in every browser the portal serves.
export const PAGE_JS = `(function () {
  document.addEventListener('change', function (event) {
    var select = event.target;
    if (!select || select.tagName !== 'SELECT' || select.name !== 'code') return;
    var form = select.form;
    if (!form || !form.classList.contains('site-footer-lang')) return;
    form.elements.to.value = location.pathname + location.search;
    form.submit();
  });

  document.addEventListener('click', function (event) {
    var target = event.target;
    var button = target && target.closest ? target.closest('button[data-print]') : null;
    if (button) window.print();
  });

  window.addEventListener('message', function (event) {
    var frame = document.getElementById('dd-search-frame');
    if (!frame || event.source !== frame.contentWindow) return;
    var height = event.data && event.data.ddSearchHeight;
    if (typeof height === 'number' && height > 0 && height < 10000) frame.style.height = Math.ceil(height) + 'px';
  });
})();
`;

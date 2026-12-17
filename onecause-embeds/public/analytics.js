// Google Analytics 4, the same property as bikesiliconvalley.org (G-2LL402KZR6).
// These pages run in an iframe on the OneCause event site, so the GA cookie is a third-party
// cookie there. SameSite=None;Secure lets browsers that still allow third-party cookies keep it;
// browsers that block them still send the page view, counted as a new visitor.
export const MEASUREMENT_ID = 'G-2LL402KZR6';

const w = globalThis;
w.dataLayer = w.dataLayer || [];
function gtag() { w.dataLayer.push(arguments); }
w.gtag = w.gtag || gtag;

w.gtag('js', new Date());
w.gtag('config', MEASUREMENT_ID, {
  cookie_flags: 'SameSite=None;Secure',
  content_group: 'OneCause 2027 embeds',
});

// tabs.html: one event each time a reader opens a tab, named by the tab's label.
if (typeof document !== 'undefined') {
  document.addEventListener('change', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.name !== 'svbc-tabs' || !input.checked) return;
    const label = document.querySelector(`label[for="${input.id}"]`);
    w.gtag('event', 'select_content', { content_type: 'event_tab', content_id: label?.textContent.trim() || input.id });
  });
}

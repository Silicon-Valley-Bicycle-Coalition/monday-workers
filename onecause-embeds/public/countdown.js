// Countdown to Connect Silicon Valley, ported from Collin's countdown_dinner.php.
// The PHP worked out the numbers once, when the page loaded. This runs in the browser and
// updates every few seconds, so it can be served as a static file.

// Friday, March 26, 2027 in Menlo Park. Daylight saving time starts March 14, 2027, so the
// offset is -07:00 (PDT).
export const EVENT_START = Date.parse('2027-03-26T17:30:00-07:00');
export const EVENT_END = Date.parse('2027-03-26T21:00:00-07:00');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Returns { phase: 'before', days, hours, minutes }, { phase: 'live' } or { phase: 'after' }.
// Same boundaries as the PHP: before the start, live from the start to the end inclusive.
export function countdownState(now) {
  if (now < EVENT_START) {
    const left = EVENT_START - now;
    return {
      phase: 'before',
      days: Math.floor(left / DAY),
      hours: Math.floor((left % DAY) / HOUR),
      minutes: Math.floor((left % HOUR) / MINUTE),
    };
  }
  if (now <= EVENT_END) return { phase: 'live' };
  return { phase: 'after' };
}

const pad = (n) => String(n).padStart(2, '0');
const plural = (n, one, many) => (n === 1 ? one : many);

function render(doc, state) {
  for (const id of ['before', 'live', 'after']) {
    doc.getElementById(id).hidden = id !== state.phase;
  }
  if (state.phase !== 'before') return;
  doc.getElementById('days').textContent = String(state.days);
  doc.getElementById('days-label').textContent = plural(state.days, 'Day', 'Days');
  doc.getElementById('hours').textContent = pad(state.hours);
  doc.getElementById('hours-label').textContent = plural(state.hours, 'Hour', 'Hours');
  doc.getElementById('minutes').textContent = pad(state.minutes);
  doc.getElementById('minutes-label').textContent = plural(state.minutes, 'Minute', 'Minutes');
}

if (typeof document !== 'undefined') {
  const tick = () => render(document, countdownState(Date.now()));
  tick();
  setInterval(tick, 5000);
}

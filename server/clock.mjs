// NYSE market clock. Holidays/early closes generated from pandas_market_calendars (NYSE).
const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03',
  '2026-09-07', '2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26',
  '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);
const EARLY_CLOSE = new Set(['2026-11-27', '2026-12-24', '2027-11-26']); // 1:00 pm ET

const nyParts = (d) => {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(d);
  const g = (t) => f.find((p) => p.type === t)?.value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, minutes: Number(g('hour')) * 60 + Number(g('minute')), seconds: Number(g('second')), weekday: g('weekday') };
};

export const OPEN_MIN = 9 * 60 + 30;
export const nyDate = (d = new Date()) => nyParts(d).date;
export const nyMinutes = (d = new Date()) => nyParts(d).minutes;
export const isTradingDay = (dateStr, weekday) => !['Sat', 'Sun'].includes(weekday) && !HOLIDAYS.has(dateStr);
export const closeMin = (dateStr) => (EARLY_CLOSE.has(dateStr) ? 13 * 60 : 16 * 60);

// Returns the UTC ms of a given New York wall-clock time on a given NY date.
function nyWallToUtc(dateStr, minutes) {
  const [y, m, d] = dateStr.split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
  for (let i = 0; i < 2; i++) {
    const p = nyParts(new Date(guess));
    const diff = (p.date === dateStr ? p.minutes : p.date < dateStr ? p.minutes - 1440 : p.minutes + 1440) - minutes;
    guess -= diff * 60000;
  }
  return guess;
}

/** Start of today's (NY) session in UTC ms — used for "today" stats. */
export const sessionStartMs = (d = new Date()) => nyWallToUtc(nyParts(d).date, OPEN_MIN);

export function marketStatus(now = new Date()) {
  const p = nyParts(now);
  const trading = isTradingDay(p.date, p.weekday);
  const close = closeMin(p.date);
  let state = 'closed';
  if (trading) {
    if (p.minutes >= OPEN_MIN && p.minutes < close) state = 'open';
    else if (p.minutes >= 4 * 60 && p.minutes < OPEN_MIN) state = 'pre';
    else if (p.minutes >= close && p.minutes < 20 * 60) state = 'after';
  }
  // next open / close timestamps
  let nextOpen = null;
  for (let i = 0; i < 10; i++) {
    const day = new Date(now.getTime() + i * 86400000);
    const q = nyParts(day);
    if (!isTradingDay(q.date, q.weekday)) continue;
    const t = nyWallToUtc(q.date, OPEN_MIN);
    if (t > now.getTime()) { nextOpen = t; break; }
  }
  const closeAt = trading ? nyWallToUtc(p.date, close) : null;
  return {
    state, nyDate: p.date, nyMinutes: p.minutes, trading, earlyClose: EARLY_CLOSE.has(p.date),
    holiday: HOLIDAYS.has(p.date), openAt: trading ? nyWallToUtc(p.date, OPEN_MIN) : null, closeAt, nextOpen,
    minutesToClose: state === 'open' ? close - p.minutes : null,
    minutesSinceOpen: state === 'open' ? p.minutes - OPEN_MIN : null,
  };
}

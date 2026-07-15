const css = getComputedStyle(document.documentElement);
const COLOR = {
  series1: css.getPropertyValue('--series-1').trim(),
  wash: css.getPropertyValue('--series-1-wash').trim(),
  grid: css.getPropertyValue('--grid').trim(),
  muted: css.getPropertyValue('--text-muted').trim(),
  secondary: css.getPropertyValue('--text-secondary').trim(),
};
Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';
Chart.defaults.font.size = 12;
Chart.defaults.color = COLOR.secondary;

const REFRESH_MS = 60000;
const PAGE_SIZE = 100;

let previousTopIds = null; // null = first load for this platform/date, no highlight yet
let events = []; // full loaded list, newest first, deduped by id
let noMoreOlder = false;
let currentPlatform = 'all';
let currentUser = '';
let currentDate = null; // null = server default (today/live) until /api/dates resolves it
let isLiveMode = true;
let sparkChart;
let secondsLeft = REFRESH_MS / 1000;

function renderSpark(series) {
  const labels = series.map((r) => r.bucket);
  const data = series.map((r) => r.count);
  if (sparkChart) {
    sparkChart.data.labels = labels;
    sparkChart.data.datasets[0].data = data;
    sparkChart.update();
    return;
  }
  sparkChart = new Chart(document.getElementById('sparkChart'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          data,
          borderColor: COLOR.series1,
          backgroundColor: COLOR.wash,
          fill: true,
          tension: 0.15,
          borderWidth: 2,
          pointRadius: 0,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (ctx) => ` ${fmtInt(ctx.parsed.y)} events` } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: COLOR.muted, maxTicksLimit: 8 } },
        y: { beginAtZero: true, grid: { color: COLOR.grid }, ticks: { color: COLOR.muted } },
      },
    },
  });
}

function showToast(msg) {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function rowHtml(ev) {
  const loc = [ev.city, ev.country].filter(Boolean).join(', ') || '—';
  return `<tr data-id="${escapeHtml(ev.id)}">
    <td>${fmtClock(ev.ts)}</td>
    <td><span class="event-name-badge">${escapeHtml(ev.name)}</span></td>
    <td>${escapeHtml(ev.platform || '—')}</td>
    <td>${escapeHtml(ev.device || '—')}</td>
    <td>${escapeHtml(loc)}</td>
    <td>${escapeHtml(ev.originalId || '—')}</td>
  </tr>`;
}

function renderFeed(newIds) {
  const body = document.getElementById('feedBody');
  const empty = document.getElementById('emptyNote');
  if (!events.length) {
    body.innerHTML = '';
    empty.textContent = 'No events found for this date / platform.';
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';
  body.innerHTML = events.map(rowHtml).join('');
  if (newIds && newIds.length) {
    newIds.forEach((id) => {
      const row = body.querySelector(`tr[data-id="${CSS.escape(id)}"]`);
      if (row) row.classList.add('new-row');
    });
    showToast(`${newIds.length} new event${newIds.length > 1 ? 's' : ''}`);
  }
}

function updateKpisFromEvents() {
  const now = Date.now();
  const last1m = isLiveMode ? events.filter((e) => now - e.ts <= 60000).length : null;
  const last5m = isLiveMode ? events.filter((e) => now - e.ts <= 300000).length : null;
  document.getElementById('kpi1m').textContent = last1m === null ? '—' : fmtInt(last1m);
  document.getElementById('kpi5m').textContent = last5m === null ? '—' : fmtInt(last5m);
  if (events[0]) {
    document.getElementById('kpiLatest').textContent = events[0].name;
    document.getElementById('kpiLatestSub').textContent = timeAgo(events[0].ts);
  } else {
    document.getElementById('kpiLatest').textContent = '—';
    document.getElementById('kpiLatestSub').textContent = ' ';
  }
}

function liveUrl(params) {
  const qs = new URLSearchParams({ limit: PAGE_SIZE, platform: currentPlatform, ...params });
  if (currentDate) qs.set('date', currentDate);
  if (currentUser) qs.set('user', currentUser);
  return `/api/live?${qs.toString()}`;
}

function updateModeUI() {
  const label1m = document.querySelector('#kpi1m').closest('.tile').querySelector('.label');
  const label5m = document.querySelector('#kpi5m').closest('.tile').querySelector('.label');
  const labelToday = document.querySelector('#kpiToday').closest('.tile').querySelector('.label');
  if (isLiveMode) {
    label1m.textContent = 'Last 1 minute';
    label5m.textContent = 'Last 5 minutes';
    labelToday.textContent = 'Events today';
    document.getElementById('sparkTitle').textContent = 'Events per minute — last 30 min';
    document.getElementById('sparkNote').textContent = 'auto-refreshes every 60s';
    document.getElementById('countdownWrap').style.display = '';
  } else {
    label1m.textContent = 'Last 1 min (n/a)';
    label5m.textContent = 'Last 5 min (n/a)';
    labelToday.textContent = 'Events that day';
    document.getElementById('sparkTitle').textContent = `Events per hour — ${ymdLabel(currentDate)}`;
    document.getElementById('sparkNote').textContent = 'historical day · not auto-refreshing';
    document.getElementById('countdownWrap').style.display = 'none';
  }
}

// Refetch the newest page and splice it onto whatever older "load more" tail we already have.
async function refreshTop() {
  const live = await fetchJSON(liveUrl({}));
  currentDate = live.date || currentDate;
  isLiveMode = live.isLive;
  updateModeUI();

  const newBatch = live.events;
  const newIds = new Set(newBatch.map((e) => e.id));
  const oldestNewTs = newBatch.length ? newBatch[newBatch.length - 1].ts : Infinity;
  const olderTail = events.filter((e) => !newIds.has(e.id) && e.ts < oldestNewTs);

  const freshlyArrived = previousTopIds && isLiveMode ? newBatch.filter((e) => !previousTopIds.has(e.id)).map((e) => e.id) : [];
  events = [...newBatch, ...olderTail];
  previousTopIds = newIds;

  renderFeed(freshlyArrived);
  renderSpark(live.series);
  updateKpisFromEvents();

  document.getElementById('kpiToday').textContent = fmtInt(live.total);
  const tableName = isLiveMode ? `events_intraday_${currentDate}` : `events_${currentDate}`;
  const platformNote = currentPlatform === 'all' ? '' : ` · ${currentPlatform}`;
  const userNote = currentUser ? ` · user contains "${currentUser}"` : '';
  document.getElementById('kpiTodayTable').textContent = `table ${tableName}${platformNote}${userNote}`;
}

async function loadMore() {
  const oldest = events[events.length - 1];
  if (!oldest) return refreshTop();
  const btn = document.getElementById('loadMoreBtn');
  btn.disabled = true;
  btn.textContent = 'Loading…';
  try {
    const live = await fetchJSON(liveUrl({ before: oldest.rawTs }));
    if (!live.events.length) {
      noMoreOlder = true;
      btn.textContent = 'No more events';
      return;
    }
    const seen = new Set(events.map((e) => e.id));
    const fresh = live.events.filter((e) => !seen.has(e.id));
    events = [...events, ...fresh];
    renderFeed(null);
    btn.textContent = 'Load more';
  } catch (e) {
    console.error(e);
    btn.textContent = 'Load more';
  } finally {
    btn.disabled = false;
  }
}

async function refresh() {
  try {
    await refreshTop();
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), true, `${isLiveMode ? 'live' : 'loaded'} · updated ${fmtClock(Date.now())}`);
  } catch (e) {
    console.error(e);
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), false, 'connection issue — retrying');
  } finally {
    secondsLeft = REFRESH_MS / 1000;
  }
}

function resetFeedState() {
  events = [];
  previousTopIds = null;
  noMoreOlder = false;
  document.getElementById('loadMoreBtn').textContent = 'Load more';
}

function switchPlatform(platform) {
  currentPlatform = platform;
  resetFeedState();
  [...document.querySelectorAll('#platformToggle button')].forEach((b) => b.classList.toggle('active', b.dataset.platform === platform));
  refresh();
}

function switchDate(date) {
  currentDate = date;
  resetFeedState();
  refresh();
}

let userFilterDebounce;
function switchUserFilter(value) {
  clearTimeout(userFilterDebounce);
  userFilterDebounce = setTimeout(() => {
    currentUser = value.trim();
    resetFeedState();
    refresh();
  }, 400);
}

async function loadDates() {
  const { today, dates } = await fetchJSON('/api/dates');
  currentDate = currentDate || today;
  const sel = document.getElementById('dateSelect');
  sel.innerHTML = dates
    .map((d) => `<option value="${d}" ${d === currentDate ? 'selected' : ''}>${d === today ? 'Today (live)' : ymdLabel(d)}</option>`)
    .join('');
}

document.getElementById('platformToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  switchPlatform(btn.dataset.platform);
});

document.getElementById('dateSelect').addEventListener('change', (e) => switchDate(e.target.value));
document.getElementById('userFilter').addEventListener('input', (e) => switchUserFilter(e.target.value));
document.getElementById('loadMoreBtn').addEventListener('click', loadMore);
document.getElementById('refreshNow').addEventListener('click', () => refresh());

setInterval(() => {
  if (!isLiveMode) return;
  secondsLeft = Math.max(0, secondsLeft - 1);
  document.getElementById('countdown').textContent = secondsLeft;
}, 1000);

loadDates().finally(refresh);
setInterval(() => {
  if (isLiveMode) refresh();
}, REFRESH_MS);

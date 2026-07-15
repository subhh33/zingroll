const css = getComputedStyle(document.documentElement);
const COLOR = {
  series1: css.getPropertyValue('--series-1').trim(),
  wash: css.getPropertyValue('--series-1-wash').trim(),
  grid: css.getPropertyValue('--grid').trim(),
  muted: css.getPropertyValue('--text-muted').trim(),
  secondary: css.getPropertyValue('--text-secondary').trim(),
  surface: css.getPropertyValue('--surface-1').trim(),
};

Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';
Chart.defaults.font.size = 12;
Chart.defaults.color = COLOR.secondary;

function hBarConfig(labels, data) {
  return {
    type: 'bar',
    data: {
      labels,
      datasets: [
        {
          data,
          backgroundColor: COLOR.series1,
          borderRadius: { topLeft: 0, bottomLeft: 0, topRight: 4, bottomRight: 4 },
          borderSkipped: false,
          barThickness: 18,
          categoryPercentage: 0.7,
        },
      ],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (ctx) => ` ${fmtInt(ctx.parsed.x)} events` } },
      },
      scales: {
        x: { beginAtZero: true, grid: { color: COLOR.grid }, ticks: { color: COLOR.muted, callback: fmtCompact } },
        y: { grid: { display: false }, ticks: { color: COLOR.secondary } },
      },
    },
  };
}

let trendChart, topEventsChart, platformChart, deviceChart, countryChart;

async function loadKpis() {
  const k = await fetchJSON('/api/kpis');
  document.getElementById('kpiToday').textContent = fmtInt(k.todayTotal);
  document.getElementById('kpiTodaySub').textContent = k.today ? `table events_intraday_${k.today}` : 'no live table yet';
  document.getElementById('kpiUsers').textContent = fmtInt(k.todayActiveUsers);
  document.getElementById('kpiTopEvent').textContent = k.topEventToday || '—';
  document.getElementById('kpiTopEventSub').textContent = k.topEventToday ? `${fmtInt(k.topEventTodayCount)} events today` : ' ';
  document.getElementById('kpi7d').textContent = fmtInt(k.last7Total);
}

async function loadTrend() {
  const rows = await fetchJSON('/api/trend?days=14');
  const labels = rows.map((r) => ymdLabel(r.date));
  const data = rows.map((r) => r.count);
  const liveIdx = rows.findIndex((r) => r.live);
  const pointRadius = rows.map((_, i) => (i === liveIdx ? 6 : 2));
  const pointBg = rows.map((_, i) => (i === liveIdx ? COLOR.series1 : COLOR.series1));
  const pointBorder = rows.map((_, i) => (i === liveIdx ? COLOR.surface : COLOR.series1));

  const cfg = {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          data,
          borderColor: COLOR.series1,
          backgroundColor: COLOR.wash,
          fill: true,
          tension: 0,
          borderWidth: 2,
          pointRadius,
          pointBackgroundColor: pointBg,
          pointBorderColor: pointBorder,
          pointBorderWidth: 2,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => ` ${fmtInt(ctx.parsed.y)} events${ctx.dataIndex === liveIdx ? ' (live, partial day)' : ''}`,
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: COLOR.muted } },
        y: { beginAtZero: true, grid: { color: COLOR.grid }, ticks: { color: COLOR.muted, callback: fmtCompact } },
      },
    },
  };

  if (trendChart) {
    trendChart.data = cfg.data;
    trendChart.update();
  } else {
    trendChart = new Chart(document.getElementById('trendChart'), cfg);
  }
  document.getElementById('trendNote').textContent = liveIdx >= 0 ? 'Last point is today, still filling in' : '';
}

async function loadTopEvents(scope) {
  const rows = await fetchJSON(`/api/top-events?scope=${scope}&limit=10`);
  const labels = rows.map((r) => r.name);
  const data = rows.map((r) => r.count);
  if (topEventsChart) {
    topEventsChart.data.labels = labels;
    topEventsChart.data.datasets[0].data = data;
    topEventsChart.update();
  } else {
    topEventsChart = new Chart(document.getElementById('topEventsChart'), hBarConfig(labels, data));
  }
}

async function loadBreakdown(dim, chartRefSetter, chartRefGetter, canvasId, scope) {
  const rows = await fetchJSON(`/api/breakdown?dim=${dim}&scope=${scope}&limit=8`);
  const labels = rows.map((r) => r.name || 'Unknown');
  const data = rows.map((r) => r.count);
  const existing = chartRefGetter();
  if (existing) {
    existing.data.labels = labels;
    existing.data.datasets[0].data = data;
    existing.update();
  } else {
    chartRefSetter(new Chart(document.getElementById(canvasId), hBarConfig(labels, data)));
  }
}

let currentScope = 'today';

async function refreshAll() {
  try {
    await Promise.all([
      loadKpis(),
      loadTrend(),
      loadTopEvents(currentScope),
      loadBreakdown('platform', (c) => (platformChart = c), () => platformChart, 'platformChart', currentScope),
      loadBreakdown('device', (c) => (deviceChart = c), () => deviceChart, 'deviceChart', currentScope),
      loadBreakdown('country', (c) => (countryChart = c), () => countryChart, 'countryChart', currentScope),
    ]);
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), true, `live · updated ${fmtClock(Date.now())}`);
  } catch (e) {
    console.error(e);
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), false, 'connection issue — retrying');
  }
}

document.getElementById('scopeToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  currentScope = btn.dataset.scope;
  [...document.querySelectorAll('#scopeToggle button')].forEach((b) => b.classList.toggle('active', b === btn));
  loadTopEvents(currentScope);
  loadBreakdown('platform', (c) => (platformChart = c), () => platformChart, 'platformChart', currentScope);
  loadBreakdown('device', (c) => (deviceChart = c), () => deviceChart, 'deviceChart', currentScope);
  loadBreakdown('country', (c) => (countryChart = c), () => countryChart, 'countryChart', currentScope);
});

refreshAll();
setInterval(refreshAll, 60000);

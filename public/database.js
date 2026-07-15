let allTables = [];
let selectedTable = null;
let currentRows = [];

function classify(name) {
  if (name.startsWith('events_intraday_')) return 'events_intraday';
  if (name.startsWith('events_')) return 'events';
  if (name.startsWith('pseudonymous_users_')) return 'pseudonymous_users';
  if (name.startsWith('users_')) return 'users';
  return 'other';
}

function tableRowHtml(t) {
  const kind = classify(t.name);
  const selected = t.name === selectedTable ? 'selected' : '';
  return `<tr class="table-row ${selected}" data-name="${escapeHtml(t.name)}">
    <td class="strong">${escapeHtml(t.name)}</td>
    <td><span class="type-badge t-${kind}">${kind}</span></td>
    <td>${fmtInt(t.rowCount)}</td>
    <td>${fmtBytes(t.sizeBytes)}</td>
    <td>${t.lastModified ? new Date(t.lastModified).toLocaleString() : '—'}</td>
  </tr>`;
}

function renderTables() {
  const filter = document.getElementById('tableFilter').value.trim().toLowerCase();
  const filtered = filter ? allTables.filter((t) => t.name.toLowerCase().includes(filter)) : allTables;
  document.getElementById('tablesBody').innerHTML = filtered.map(tableRowHtml).join('');
  document.getElementById('tablesEmpty').style.display = filtered.length ? 'none' : 'block';
}

async function loadTables() {
  const rows = await fetchJSON('/api/db/tables');
  allTables = rows;
  renderTables();
}

function renderSchema(cols) {
  document.getElementById('schemaBody').innerHTML = cols
    .map((c) => `<tr><td>${c.position}</td><td class="strong">${escapeHtml(c.name)}</td><td>${escapeHtml(c.type)}</td></tr>`)
    .join('');
  document.getElementById('schemaEmpty').style.display = cols.length ? 'none' : 'block';
}

function summarize(row, idx) {
  const bits = [];
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') continue; // skip structs/arrays in the summary line
    bits.push(`${k}: ${v}`);
    if (bits.length >= 4) break;
  }
  return `Row ${idx + 1}${bits.length ? ' — ' + escapeHtml(bits.join('  ·  ')) : ''}`;
}

function renderRows(filterText) {
  const filter = (filterText || '').trim().toLowerCase();
  const container = document.getElementById('rawRows');
  const filtered = currentRows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => !filter || JSON.stringify(r).toLowerCase().includes(filter));
  document.getElementById('rowsEmpty').style.display = filtered.length ? 'none' : 'block';
  if (!filtered.length && !currentRows.length) return;
  container.innerHTML = filtered
    .map(({ r, i }) => `<details ${i === 0 ? 'open' : ''}><summary>${summarize(r, i)}</summary><pre class="json-block">${escapeHtml(JSON.stringify(r, null, 2))}</pre></details>`)
    .join('');
}

async function loadSchemaAndRows(name) {
  selectedTable = name;
  renderTables();
  document.getElementById('schemaTableName').textContent = `— ${name}`;
  document.getElementById('rowsTableName').textContent = `— ${name}`;
  document.getElementById('schemaBody').innerHTML = '';
  document.getElementById('schemaEmpty').textContent = 'Loading schema…';
  document.getElementById('schemaEmpty').style.display = 'block';
  document.getElementById('rawRows').innerHTML = '';
  document.getElementById('rowsEmpty').textContent = 'Loading rows…';
  document.getElementById('rowsEmpty').style.display = 'block';

  const limit = document.getElementById('rowLimit').value;
  try {
    const [schema, rows] = await Promise.all([
      fetchJSON(`/api/db/schema?table=${encodeURIComponent(name)}`),
      fetchJSON(`/api/db/rows?table=${encodeURIComponent(name)}&limit=${limit}`),
    ]);
    renderSchema(schema);
    currentRows = rows;
    renderRows(document.getElementById('rowFilter').value);
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), true, `loaded ${name}`);
  } catch (e) {
    console.error(e);
    document.getElementById('schemaEmpty').textContent = 'Failed to load schema.';
    document.getElementById('rowsEmpty').textContent = 'Failed to load rows.';
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), false, 'error loading table');
  }
}

document.getElementById('tablesBody').addEventListener('click', (e) => {
  const row = e.target.closest('tr.table-row');
  if (!row) return;
  loadSchemaAndRows(row.dataset.name);
});

document.getElementById('tableFilter').addEventListener('input', renderTables);
document.getElementById('reloadTables').addEventListener('click', loadTables);
document.getElementById('reloadRows').addEventListener('click', () => selectedTable && loadSchemaAndRows(selectedTable));
document.getElementById('rowLimit').addEventListener('change', () => selectedTable && loadSchemaAndRows(selectedTable));
document.getElementById('rowFilter').addEventListener('input', (e) => renderRows(e.target.value));

loadTables()
  .then(() => setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), true, 'ready'))
  .catch((e) => {
    console.error(e);
    setStatusPill(document.getElementById('statusDot'), document.getElementById('statusText'), false, 'failed to load tables');
  });

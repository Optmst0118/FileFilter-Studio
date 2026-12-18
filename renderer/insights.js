'use strict';

const insights = (() => {
  const colors = ['#147ce5', '#40a792', '#8465ce', '#ec9a47', '#5288a7', '#cb6a93', '#8893a6'];
  const periods = [['today', '今天'], ['yesterday', '昨天'], ['7', '7 天'], ['30', '30 天'], ['all', '全部']];
  function volume(value) {
    let amount = Number(value) || 0;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let index = 0;
    while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index += 1; }
    return amount.toLocaleString('zh-CN', { maximumFractionDigits: index ? 1 : 0 }) + ' ' + units[index];
  }

  function segments(entries, current, action, label, style = 'glass-segments') {
    return '<div class="' + style + '" role="group" aria-label="' + ui.esc(label) + '">' + entries.map(([value, name]) =>
      '<button type="button" data-action="' + action + '" data-value="' + value + '" aria-pressed="'
      + (value === current) + '">' + name + '</button>').join('') + '</div>';
  }

  function tabs(active) {
    return segments([['records', '记录'], ['stats', '统计']], active, 'activity-tab', '归档记录视图', 'glass-segments');
  }

  function localDay(now, offset) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).getTime();
  }

  function dateRange(period, now) {
    if (period === 'all') return [-Infinity, Infinity];
    if (period === 'yesterday') return [localDay(now, -1), localDay(now, 0)];
    return [localDay(now, period === 'today' ? 0 : 1 - Number(period)), localDay(now, 1)];
  }

  function periodControl(period) {
    return segments(periods, period, 'stats-period', '归档时间范围', 'glass-segments');
  }

  function records(data, period, openReceipt, detail) {
    const now = new Date();
    const [from, until] = dateRange(period, now);
    const thresholds = [0, -1, -6, -29].map((offset) => localDay(now, offset));
    const groups = ['今天', '昨天', '最近 7 天', '最近 30 天', '更早'].map((name) => ({ name, rows: [] }));
    for (const row of [...data.receipts].sort((a, b) => b.date - a.date)) {
      if (row.date < from || row.date >= until) continue;
      const index = thresholds.findIndex((threshold) => row.date >= threshold);
      groups[index < 0 ? thresholds.length : index].rows.push(row);
    }
    const controls = '<div class="insight-controls">' + periodControl(period)
      + ui.iconButton('open-receipts', 'finder', '在 Finder 中查看归档记录', 'small receipt-finder') + '</div>';
    return controls + ui.activity(groups, data.receipts.length ? '此范围内没有归档记录' : '还没有归档记录', openReceipt, detail);
  }

  const measure = (metric, entry) => metric === 'files' ? entry.count : entry.bytes;
  const display = (metric, value) => metric === 'files' ? ui.integer(value) + ' 个' : volume(value);
  const dayKey = (date) => {
    const time = new Date(date);
    return time.getFullYear() + '-' + String(time.getMonth() + 1).padStart(2, '0') + '-' + String(time.getDate()).padStart(2, '0');
  };
  const portion = (n, d) => d ? Math.max(0, Math.min(100, n / d * 100)) : 0;

  function summarize(rows, key, metric) {
    const groups = new Map();
    for (const row of rows) {
      const group = key(row);
      const entry = groups.get(group) || { key: group, count: 0, bytes: 0 };
      entry.count += 1;
      entry.bytes += row.bytes ?? 0;
      groups.set(group, entry);
    }
    return [...groups.values()].sort((a, b) => measure(metric, b) - measure(metric, a) || b.count - a.count);
  }

  function archiveCalendar(byDay, start, end, selected, max) {
    const cells = [];
    const first = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const singleDay = dayKey(start) === dayKey(end);
    const offset = first.getDay();
    for (const day = new Date(first); day <= end; day.setDate(day.getDate() + 1)) {
      const key = dayKey(day);
      const { count = 0, bytes = 0 } = byDay.get(key) || {};
      const level = Math.ceil(count / max * 4);
      const column = Math.floor((offset + cells.length) / 7) + 1;
      const row = singleDay ? 2 : day.getDay() + 2;
      const label = key + ' · ' + display('files', count) + ' · ' + volume(bytes);
      const firstOfMonth = day.getDate() === 1 && column > 1;
      cells.push('<button type="button" class="archive-day" data-action="stats-time" data-value="' + key
        + '" data-level="' + level + '" aria-pressed="' + (selected === key)
        + '" title="' + label + '" aria-label="' + label + '" style="grid-area:' + row + ' / ' + column
        + '"></button>' + (!cells.length || firstOfMonth
          ? '<span class="archive-month" style="grid-column:' + column + '" aria-hidden="true">' + (day.getMonth() + 1) + '月</span>' : ''));
    }
    return '<div class="archive-heatmap' + (singleDay ? ' single-day' : '')
      + '" role="group" aria-label="按日查看归档数量"><div class="archive-weeks">'
      + cells.join('') + '</div></div>';
  }

  function chartStats(history, options) {
    const { period, metric, time, folder, restored, limit } = options;
    const now = new Date();
    const [from, until] = dateRange(period, now);
    const rows = history.filter((r) => (restored || !r.restored) && r.date >= from && r.date < until);
    const sum = rows.reduce((total, row) => total + (row.bytes ?? 0), 0);
    const destinations = summarize(rows, (r) => r.folder, metric);
    const bucket = (r) => dayKey(r.date);
    const trend = summarize(folder ? rows.filter((r) => r.folder === folder) : rows, bucket, 'files');
    const trendByKey = new Map(trend.map((r) => [r.key, r]));
    const earliest = rows.reduce((date, row) => Math.min(date, row.date), now.getTime());
    const latest = rows.reduce((date, row) => Math.max(date, row.date), now.getTime());
    const start = new Date(period === 'all' ? earliest : from);
    const end = new Date(period === 'all' ? latest : until - 1);
    const maxTime = trend[0]?.count || 0;
    const ranking = time ? summarize(rows.filter((r) => bucket(r) === time), (r) => r.folder, metric) : destinations;
    const focused = rows.filter((r) => (!time || bucket(r) === time) && (!folder || r.folder === folder))
      .sort((a, b) => b.date - a.date);
    const maxFolder = Math.max(1, ...ranking.map((r) => measure(metric, r)));
    const shown = ranking.slice(0, 8);
    const sameNames = new Map();
    for (const r of ranking) {
      const name = ui.leaf(r.key);
      sameNames.set(name, (sameNames.get(name) || 0) + 1);
    }
    const full = ranking.reduce((total, r) => total + measure(metric, r), 0);
    const ranks = ranking.map((r, index) => {
      const color = index < shown.length ? colors[index % colors.length] : colors.at(-1);
      return '<button type="button" class="insight-rank" data-action="stats-folder" data-value="' + ui.esc(r.key)
        + '" aria-pressed="' + (folder === r.key) + '" title="' + ui.esc(ui.shortPath(r.key))
        + '"><span><i style="--rank-color:' + color + '"></i><b>' + ui.esc(ui.leaf(r.key))
        + '</b>' + (sameNames.get(ui.leaf(r.key)) > 1 ? '<small>' + ui.esc(ui.shortPath(r.key)) + '</small>' : '')
        + '</span><strong>'
        + display(metric, measure(metric, r)) + '</strong><span class="rank-track"><i style="--rank-color:' + color
        + ';width:' + portion(measure(metric, r), maxFolder) + '%"></i></span></button>';
    }).join('');
    let at = 0;
    const slices = shown.flatMap((r, index) => {
      const width = portion(measure(metric, r), full);
      if (!width) return [];
      const start = at;
      at += width;
      return [colors[index % colors.length] + ' ' + start + '% ' + at + '%'];
    });
    if (at < 100) slices.push('var(--line-strong) ' + at + '% 100%');
    const ring = '<div class="insight-ring" style="--ring-fill:conic-gradient(' + slices.join(',') + ')" aria-hidden="true">'
      + '<span><b>' + ui.integer(ranking.length) + '</b><small>个去向</small></span></div>';
    const controls = '<div class="insight-controls">' + periodControl(period)
      + segments([['bytes','大小'],['files','数量']], metric, 'stats-metric', '统计指标', 'glass-segments')
      + '<label class="restore-filter"><input type="checkbox" id="stats-restored"' + (restored ? ' checked' : '') + '> 含已撤回</label></div>';
    const detailLabel = [time, folder && ui.leaf(folder)].filter(Boolean).join(' · ');
    const items = focused.slice(0, limit).map((item) => '<div class="activity-row insight-file-row">'
      + ui.glyph('file') + '<div class="activity-copy"><strong class="receipt-label">' + ui.esc(ui.leaf(item.dst))
      + '</strong><small title="' + ui.esc(ui.shortPath(item.folder)) + '">' + ui.glyph('folder') + ui.esc(ui.leaf(item.folder)) + '</small></div><small>'
      + ui.esc(dayKey(item.date)) + (item.restored ? ' · 已撤回' : '') + '</small><b>' + (item.bytes == null ? '—' : volume(item.bytes))
      + '</b></div>').join('');
    return controls + (!rows.length ? '<div class="empty">' + ui.empty('archive', '此范围内还没有归档') + '</div>' :
      '<div class="insight-totals"><div><small>归档文件</small><strong>' + ui.integer(rows.length) + '</strong></div>'
      + '<div><small>归档大小</small><strong>' + volume(sum) + '</strong></div><div><small>归档去向</small><strong>'
      + ui.integer(destinations.length) + '</strong></div></div>'
      + '<div class="insight-grid"><section class="insight-panel"><div class="section-head"><h2>归档趋势</h2><span class="muted">'
      + (time || display('files', maxTime))
      + '</span></div>' + archiveCalendar(trendByKey, start, end, time, Math.max(4, maxTime)) + '</section>'
      + '<section class="insight-panel"><div class="section-head"><h2>文件去向</h2><span class="muted">'
      + (time || (metric === 'files' ? '按数量' : '按大小')) + '</span></div><div class="insight-destinations">'
      + ring + '<div class="insight-ranks">' + ranks + '</div></div></section></div>'
      + '<section class="insight-details"><div class="section-head"><h2>文件明细 <small>' + ui.integer(focused.length) + '</small></h2>'
      + (detailLabel ? ui.button('stats-clear', detailLabel + ' ×', { className: 'quiet' }) : '') + '</div>'
      + (items ? '<div class="group">' + items + '</div>' : '<div class="empty">' + ui.empty('archive', '没有符合筛选的文件') + '</div>')
      + (focused.length > limit ? ui.button('stats-more', '显示更多', { className: 'quiet' }) : '') + '</section>');
  }

  function semanticOverview(data, filter) {
    const { examples, analyzed } = data.recognition;
    const files = analyzed.filter((row) => filter === 'all' || (filter === 'used' ? row.source === 'model' : row.learned));
    const trained = examples.slice(0, 8).map((sample) => '<details class="learned-entry" data-insight-key="' + ui.esc(sample.key)
      + '"><summary>' + ui.glyph('check-circle') + '<span><strong>' + ui.esc(sample.name) + '</strong><small>'
      + ui.esc(ui.leaf(sample.dest)) + '</small></span><span class="learned-pill">已学习</span>' + ui.glyph('chevron')
      + '</summary><div class="learned-detail"><span title="' + ui.esc(ui.shortPath(sample.dest)) + '">'
      + ui.esc(ui.shortPath(sample.dest)) + '</span><small>' + (sample.hasContent ? '名称与正文' : '文件名')
      + ' · ' + ui.esc(dayKey(sample.at)) + '</small></div></details>').join('');
    const rows = files.slice(0, 35).map((r) => '<button type="button" class="analysis-row" data-action="analysis-file" data-value="'
      + ui.esc(r.path) + '">' + ui.glyph('recognition') + '<span><strong>' + ui.esc(r.name) + '</strong><small>'
      + ui.esc(r.best || '无候选') + ' · ' + r.compared + ' 个候选</small></span>'
      + (r.learned ? '<span class="learned-pill">手动样本</span>' : '')
      + '<span class="analysis-score">' + (Number.isFinite(r.sim) ? r.sim.toFixed(2) : '—') + '</span>' + ui.glyph('chevron') + '</button>').join('');
    return '<section class="semantic-section"><div class="section-head"><h2>语义分析</h2>'
      + segments([['all','全部'],['used','已匹配'],['learned','手动样本']], filter, 'semantic-filter', '语义分析筛选')
      + '</div>' + (rows ? '<div class="group">' + rows + '</div>' : '<div class="insight-empty">暂无匹配此条件的分析</div>')
      + '</section><section class="semantic-section"><div class="section-head"><h2>手动分配样本 <small>'
      + ui.integer(examples.length) + '</small></h2></div>'
      + (trained ? '<div class="group learned-group">' + trained + '</div>' : '<div class="insight-empty">暂无手动样本</div>') + '</section>';
  }

  return { tabs, records, chartStats, semanticOverview };
})();

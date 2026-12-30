'use strict';

const ui = (() => {
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
  }

  const glyph = (name, extra = '') => '<span class="symbol i-' + name + ' ' + extra + '" aria-hidden="true"></span>';
  const sourceLabels = {
    lexicon: '课程词表', model: '语义模型', rule: '文件规则', code: '课程编号', 'course-terms': '内置课程词',
  };
  const fileKind = (row) => row.isDir ? '文件夹' : (/\.([^./]+)$/.exec(row.name)?.[1].toUpperCase() || '文件');
  const leaf = (p) => String(p || '').split(/[\\/]+/).filter(Boolean).at(-1) || '';
  function parentPath(path) {
    const i = path.startsWith('/') ? path.lastIndexOf('/') : Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    if (i < 0) return '';
    return path.slice(0, i === 0 || (i === 2 && path[1] === ':') ? i + 1 : i);
  }
  const shortPath = (p) => String(p || '')
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/, '~')
    .replace(/^~[\\/]Library[\\/]CloudStorage[\\/]OneDrive-[^\\/]+(?=[\\/]|$)/, 'OneDrive');
  const integer = (n) => Number(n || 0).toLocaleString('zh-CN');

  function iconButton(action, icon, label, classes = '', value = null) {
    return '<button type="button" class="icon-button ' + classes + '" data-action="' + action + '" title="'
      + esc(label) + '" aria-label="' + esc(label) + '"'
      + (value == null ? '' : ' data-value="' + esc(value) + '"') + '>' + glyph(icon) + '</button>';
  }

  function button(action, text, opts = {}) {
    return '<button type="button" class="button ' + (opts.className || '') + '" data-action="' + action + '"'
      + (opts.value != null ? ' data-value="' + esc(opts.value) + '"' : '')
      + (opts.title ? ' title="' + esc(opts.title) + '"' : '') + (opts.disabled ? ' disabled' : '') + '>' + (opts.icon ? glyph(opts.icon) : '') + esc(text) + '</button>';
  }

  function info(text) {
    return '<span class="tip" tabindex="0" aria-label="' + esc(text) + '" data-tip="' + esc(text) + '">' + glyph('info') + '</span>';
  }

  function empty(icon, message, action = '') {
    return glyph(icon) + '<strong>' + esc(message) + '</strong>' + action;
  }

  function fileIcon(row, mini = false) {
    const ext = fileKind(row).toLowerCase();
    let icon = 'file';
    if (row.isDir) icon = 'folder';
    else if (ext === 'pdf') icon = 'pdf';
    else if (/^(png|jpg|jpeg|webp|heic|gif|tiff?)$/.test(ext)) icon = 'photo';
    else if (/^(zip|rar|7z|dmg|pkg|tar)$/.test(ext)) icon = 'package';
    else if (/^(mp4|mov|mkv|mp3|aac|wav)$/.test(ext)) icon = 'media';
    if (row.state === 'cloud') icon = 'cloud';
    return '<span class="file-glyph' + (icon === 'file' ? ' neutral' : '') + (icon === 'cloud' ? ' cloud-file' : '') + '"'
      + (mini && !row.isDir && row.state !== 'cloud' ? ' data-thumbnail="' + esc(row.path) + '"' : '') + '>' + glyph(icon) + '</span>';
  }

  function fileStatus(row) {
    if (row.moving) return ['正在下载并移动', 'moving'];
    if (row.state === 'held') return [row.note, 'held'];
    if (['due', 'due_bin'].includes(row.dueState || row.state)) return ['已到期', 'due'];
    if (row.state === 'skipped') return ['已跳过', ''];
    if (row.assigned) return [row.days < 1 ? '今天归档' : Math.ceil(row.days) + ' 天后归档', ''];
    if (row.adopted) return ['已采纳', 'ready'];
    if (row.suggestion) return ['有建议', 'ready'];
    return ['待整理', ''];
  }

  function fileRow(row, index, selected) {
    const [status, modifier] = fileStatus(row);
    const icon = { due: 'clock', held: 'clock', ready: 'check-circle', moving: 'cloud' }[modifier]
      || (row.assigned ? 'check' : row.state === 'skipped' ? 'lock' : '');
    const target = row.assigned ? row.dest : row.suggestion || ((row.dueState || row.state) === 'due_bin' ? row.dest : '');
    const line = target ? ((row.assigned || row.adopted) ? '' : row.suggestion ? '建议 · ' : '到期去向 · ') + leaf(target)
      : (row.note || [fileKind(row), !row.isDir && row.size].filter(Boolean).join(' · '));
    return '<div class="file-row" id="file-option-' + index + '" role="option" aria-posinset="' + (index + 1)
      + '" aria-selected="' + selected + '" data-index="' + index + '" data-path="' + esc(row.path)
      + '"' + (row.state !== 'skipped' && !row.review && !row.moving ? ' draggable="true"' : '')
      + (row.moving ? ' aria-busy="true"' : '')
      + (row.isDir ? ' data-folder-context="' + esc(row.path) + '"' : '') + '>'
      + fileIcon(row, true) + '<div class="file-text"><span class="file-name" title="' + esc(row.name) + '">' + esc(row.name)
      + '</span><span class="file-line" title="' + esc(line) + '">' + esc(line) + '</span></div>'
      + (icon ? '<span class="file-status ' + modifier + '" title="' + esc(status) + '" aria-label="' + esc(status)
        + '">' + glyph(icon) + '</span>' : '') + '</div>';
  }

  function folderTile(p, { drop = false } = {}) {
    return '<div class="folder-tile' + (drop ? ' can-drop' : '') + '" title="' + esc(p) + '" data-folder-context="' + esc(p) + '"'
      + (drop ? ' data-drop="' + esc(p) + '"' : '') + '>' + glyph('folder')
      + '<span class="folder-name">' + esc(leaf(p)) + '</span></div>';
  }

  function inspector(row, recent) {
    if (!row) return '<div class="empty">' + empty('file', '未选择文件') + '</div>';
    const cloud = row.state === 'cloud';
    const cloudDrop = (cloud || row.cloudFolder) && !row.moving && !row.review;
    const skipped = row.moving || row.state === 'skipped' || Boolean(row.review);
    const destination = row.assigned ? row.dest : row.suggestion || ((row.dueState || row.state) === 'due_bin' ? row.dest : null);
    const title = row.assigned || row.adopted ? '归档去向' : row.suggestion ? '建议去向' : '归档去向';
    const tools = '<div class="inspector-tools">'
      + (cloud ? iconButton('download-cloud', 'cloud', '下载到本地', '', row.path) : '')
      + (cloudDrop ? iconButton('move-cloud-picker', 'open', '下载并立即移动…') : '')
      + (row.isDir
        ? iconButton('folder-menu', 'ellipsis', '文件夹菜单')
        : iconButton('preview-file', 'scan', '预览文件（空格）')
          + iconButton('open-file', 'open', '打开文件')
          + iconButton('reveal-file', 'finder', '在 Finder 中显示'))
      + (!skipped || (cloud && row.suggestion) ? iconButton('explain', 'recognition', '识别依据' + (row.source ? ' · ' + (sourceLabels[row.source] || '') : '')) : '')
      + (skipped ? '' : iconButton('trash', 'trash', '移到废纸篓', 'trash-action')) + '</div>';
    const suggestion = !row.assigned && row.suggestion;
    const target = skipped
      ? '<div class="inspector-section">' + (cloud && destination
        ? '<h3 class="section-label">' + title + '</h3>' + folderTile(destination, { drop: cloudDrop })
        : '<p class="muted">' + esc(row.note) + '</p>')
        + (cloudDrop ? '<button type="button" class="drop-target" data-drop-picker data-action="move-cloud-picker">'
          + glyph('open') + '<span>其他位置…</span></button>' : '') + '</div>'
      : '<div class="inspector-section"><h3 class="section-label">' + title + '</h3>'
        + (destination ? folderTile(destination, { drop: row.assigned || Boolean(row.suggestion) }) : '')
        + (row.assigned && row.state === 'staged' ? '<div class="file-timing">' + glyph('clock') + esc(row.due) + '</div>' : '')
        + '<div class="inspector-actions">'
        + (suggestion ? iconButton('accept', 'check', '手动采纳此建议') : '')
        + (destination ? iconButton('pick-folder', 'open', '更改文件夹…')
          : button('pick-folder', '选择文件夹…', { className: 'primary', icon: 'folder' }))
        + ((row.assigned || row.adopted) ? iconButton('unassign', 'close', '取消指定') : '') + '</div>'
        + '</div>';

    const pickerTarget = cloudDrop ? target.replace('data-action="pick-folder"', 'data-drop-picker data-action="pick-folder"') : target;
    const recentFolders = recent.filter((item) => item.path !== destination).slice(0, 3);
    const recentBlock = (skipped && !cloudDrop) || !recentFolders.length ? '' : '<div class="inspector-section"><h3 class="section-label">最近使用</h3>'
      + recentFolders.map((item) => '<button type="button" class="drop-target" data-action="assign-recent" data-value="'
        + esc(item.path) + '" data-drop="' + esc(item.path) + '" data-folder-context="' + esc(item.path)
        + '" title="' + esc(shortPath(item.path)) + '">'
        + glyph('folder') + '<span>' + esc(flow.folderName(item.path)) + '</span></button>').join('') + '</div>';

    return '<div class="inspector-top"' + (row.isDir ? ' data-folder-context="' + esc(row.path) + '"' : ' data-file-context="' + esc(row.path) + '"') + '>' + fileIcon(row) + '<div><h2>' + esc(row.name) + '</h2><p>'
      + esc([fileKind(row), !row.isDir && row.size].filter(Boolean).join(' · ')) + '</p></div></div>'
      + (row.isDir ? '' : '<div class="preview-media" id="media-preview" aria-label="文件预览" hidden></div>')
      + tools + pickerTarget + recentBlock;
  }

  function inspectorStack(rows, active) {
    const front = active || rows[0];
    const stack = [front, ...rows.filter((row) => row !== front)].slice(0, 3);
    const layers = stack.map((row, index) => '<div class="preview-stack-layer" data-layer="' + index + '" aria-hidden="true">'
      + fileIcon(row, true) + '</div>').reverse().join('');
    return '<div class="multi-preview"><div class="preview-stack">' + layers + '</div>'
      + '<h2>' + integer(rows.length) + ' 项</h2><span title="' + esc(front.name) + '">' + esc(front.name) + '</span></div>';
  }

  function percent(n, d) {
    return d ? Math.max(0, Math.min(100, n / d * 100)) : 0;
  }

  function bar(used, checked, total) {
    return '<div class="chart-track" aria-hidden="true"><div class="used" style="width:' + percent(used, total)
      + '%"></div><div class="checked" style="width:' + percent(checked - used, total) + '%"></div></div>';
  }

  function channel(title, icon, checked, used, total, status, help) {
    return '<article class="channel"><header class="channel-head">' + glyph(icon) + '<h3>' + esc(title) + '</h3>'
      + info(help + ' ' + status) + '</header>' + bar(used, checked, total)
      + '<div class="chart-key"><span><i class="used-key"></i>用于建议 <b>' + integer(used)
      + '</b></span><span><i class="checked-key"></i>共分析 <b>' + integer(checked)
      + '</b></span></div></article>';
  }

  function recognition(data) {
    const { total, suggested, lexiconChecked, lexiconUsed, modelCompared, modelUsed, modelState } = data.recognition;
    const courses = data.syllabus.courses.filter((course) => !course.missing).length;
    const modelStatus = { off: '已关闭', ready: 'MiniLM · 本机', unavailable: '模型暂不可用' };
    return {
      summary: '<div class="recognition-summary"><div class="recognition-number"><strong>'
        + integer(suggested) + '</strong><span>/ ' + integer(total) + ' 份文件有建议</span></div>'
        + bar(suggested, suggested, total) + '</div>',
      channels: '<div class="channel-grid">'
        + channel('课程词表', 'book', lexiconChecked, lexiconUsed, total,
          courses ? courses + ' 门课程 · ' + integer(data.syllabus.total) + ' 个关键词' : '未建立课程词表',
          '统计当前收件箱。浅色表示分析后未用于建议的文件，深色表示词表实际提供了去向。内置课程词与课程编号单独归类。')
        + channel('语义模型', 'model', modelCompared, modelUsed, total, modelStatus[modelState] || '模型暂不可用',
          '比较文件和目标文件夹的相似度。共分析包含没有形成建议的文件。一个文件可能同时经过词表和模型。')
        + '</div>',
    };
  }

  function courseLibrary(data) {
    const courses = data.syllabus.courses;
    const header = '<div class="section-head"><h2>词表来源</h2>'
      + iconButton('rebuild', 'refresh', '更新词表') + '</div>';
    if (!courses.length) {
      return '<section class="course-section">' + header + '<div class="insight-empty">暂无课程词表</div></section>';
    }
    return '<section class="course-section">' + header + '<div class="group">' + courses.map((course) => {
      const sources = course.sources.map((s) => s.name).join(' · ');
      const count = course.stats?.keywords || 0;
      return '<details class="course-row" data-course="' + esc(course.code) + '"><summary><span class="course-title">'
        + esc(course.title || course.folder) + '</span><span class="course-info">'
        + (course.missing ? '未找到大纲' : integer(count) + ' 个词') + glyph('chevron')
        + '</span></summary><div class="course-body">'
        + (sources ? '<p class="course-sources">' + esc(sources) + '</p>' : '')
        + '<div class="chips">' + course.keywords.map((k) => '<span class="chip" title="'
          + esc([k.src, k.week && '第 ' + k.week + ' 周', k.sec].filter(Boolean).join(' · ')) + '">' + esc(k.k) + '</span>').join('')
        + '</div></div></details>';
    }).join('') + '</div></section>';
  }

  const reasons = {
    'no-keyword': '未命中关键词', 'single-keyword': '命中词较少', 'no-phrase': '缺少明确短语',
    'below-threshold': '未达到采用线', 'weak-core': '主要证据不足', ambiguous: '候选课程接近',
  };
  const semanticState = {
    'not-run': '本次未使用', off: '已关闭', unavailable: '模型暂不可用',
    'no-folders': '没有可比较的文件夹', 'no-input': '没有可比较的内容',
  };

  function evidence(data) {
    const lexical = data.lexical.map((result) => {
      const scale = Math.max(1, result.score, result.threshold || 0) * 1.12;
      const label = result.synthetic ? '内置课程词' : result.scope === 'content' ? '正文' : '文件名';
      const resultText = result.accepted ? '已命中' : (reasons[result.reason] || '未采用');
      const total = result.threshold ? result.score.toFixed(1) + ' / ' + result.threshold.toFixed(1) + ' 分' : '';
      const marker = result.threshold ? '<i title="采用线" style="left:' + percent(result.threshold, scale) + '%"></i>' : '';
      return '<div class="lex-check"><div class="rank-title"><span>' + esc(label) + ' · ' + esc(resultText)
        + '</span><b>' + esc(total) + '</b></div>'
        + (total ? '<div class="evidence-score"><div style="width:' + percent(result.score, scale) + '%"></div>' + marker + '</div>' : '')
        + (result.label ? '<h4>' + esc(result.label) + '</h4>' : '')
        + (result.count ? '<p>' + integer(result.count) + ' 个命中词</p>' : '')
        + '<div class="chips">' + result.evidence.map((e) => '<span class="chip" title="'
          + esc([e.src, e.week && '第 ' + e.week + ' 周', e.sec, '+' + e.gain + ' 分'].filter(Boolean).join(' · '))
          + '">' + esc(e.k) + '</span>').join('') + '</div></div>';
    }).join('');
    const s = data.semantic;
    const metric = (label, score, learned = false) => {
      if (!Number.isFinite(score)) return '';
      const width = Math.min(1, Math.abs(score)) * 50;
      return '<div class="semantic-metric' + (learned ? ' learned' : '') + '"><span>' + esc(label)
        + '</span><div class="metric-track" aria-hidden="true"><i style="left:' + (score < 0 ? 50 - width : 50)
        + '%;width:' + width + '%"></i></div><b>' + score.toFixed(2) + '</b></div>';
    };
    const candidates = (s.rows || []).map((row, i) => '<details class="semantic-candidate"'
      + (i === 0 ? ' open' : '') + '><summary title="' + esc(shortPath(row.dir)) + '"><span>' + esc(row.folder) + '</span>'
      + (i === 0 && data.source === 'model' ? '<span class="candidate-used">已采用</span>' : '')
      + '<b>' + row.sim.toFixed(2) + '</b>' + glyph('chevron') + '</summary><div class="candidate-scores">'
      + metric('文件名', row.nm) + (s.hasContent ? metric('文件名与正文', row.full) : '')
      + (row.example ? metric('手动样本', row.example.score, row.exampleUsed)
        + '<p class="sample-match" title="' + esc(row.example.name) + '">'
        + esc(row.example.name) + (row.exampleUsed ? '<span class="learned-pill">已提高评分</span>' : '') + '</p>' : '')
      + '</div></details>').join('');
    const inputs = s.inputs
      ? '<dl class="semantic-inputs"><dt>分析名称</dt><dd>' + esc(s.inputs.name || '—') + '</dd>'
        + (s.hasContent ? '<dt>正文</dt><dd>' + integer(s.inputs.contentChars) + ' 字符</dd>' : '') + '</dl>' : '';
    const result = data.courseCode && data.source === 'code' ? '文件名含课程编号 ' + data.courseCode
      : data.source ? '建议依据 · ' + sourceLabels[data.source] : '未形成去向建议';
    return '<p class="sheet-caption">' + esc(result) + (data.learned ? ' · 使用上次指定的文件夹' : '')
      + (data.nameOnly ? ' · 仅分析文件名和属性' : '') + '</p>'
      + '<div class="evidence-grid"><section class="evidence-panel"><h3>课程词表</h3>'
      + (lexical || '<p>本次未匹配词表</p>') + '</section>'
      + '<section class="evidence-panel"><h3>语义相似度 ' + info('余弦相似度，范围为 −1 到 1。分数越高，文件与目标文件夹越相似。') + '</h3>'
      + (s.compared ? inputs + '<p>' + integer(s.compared) + ' 个候选'
        + (s.rows?.length > 1 ? ' · 前两名分差 ' + (s.rows[0].sim - s.rows[1].sim).toFixed(2) : '')
        + '</p>' + candidates : '<p>' + esc(semanticState[s.status] || '未进行比较') + '</p>')
      + '</section></div>';
  }

  function receiptDetails(file, details) {
    if (!details) return '<div class="receipt-detail" role="status">正在读取…</div>';
    if (details.error) return '<div class="receipt-detail" role="status">' + esc(details.error) + '</div>';
    const labels = {
      moved: '已归档', conflict_renamed: '已重命名归档', maintenance_moved: '已移动',
      trashed: '已移到废纸篓', maintenance_trashed: '已移到废纸篓', restored: '已撤回',
      blocked: '已阻止', failed: '未完成', interrupted: '待核对', restore_interrupted: '撤回待核对',
      copied_source_kept: '已复制 · 保留原件', duplicate_removed: '已移除重复项', legacy_duplicate_removed: '已移除重复项',
    };
    const folder = (path, name, icon = 'folder') => '<span class="receipt-endpoint" title="' + esc(path || name) + '">'
      + glyph(icon) + '<span>' + esc(name) + '</span></span>';
    const groups = Map.groupBy(details, (item) => JSON.stringify([parentPath(item.source), item.trash ? null : item.destination && parentPath(item.destination),
      item.trash]));
    const lanes = [...groups.values()].map((items) => {
      const first = items[0];
      const from = parentPath(first.source);
      const to = first.destination && parentPath(first.destination);
      return '<section class="receipt-lane"><div class="receipt-route">'
        + folder(from, leaf(from)) + glyph('chevron')
        + (first.trash ? folder(null, '废纸篓', 'trash') : folder(to, to ? leaf(to) : '原位置'))
        + (items.length > 1 ? '<small>' + integer(items.length) + ' 项</small>' : '')
        + '</div><ul class="receipt-items">' + items.map((item) => {
          const status = labels[item.status] || '待核对';
          const paths = [item.source, item.destination, item.restoredTo].filter(Boolean);
          return '<li><details><summary>' + glyph(item.trash ? 'trash' : 'file')
            + '<span title="' + esc(item.name) + '">' + esc(item.name) + '</span>'
            + (item.status !== 'moved' || item.reason ? '<small>' + esc(status) + '</small>' : '')
            + glyph('chevron') + '</summary><div class="receipt-paths">'
            + paths.map(path => '<code>' + esc(path) + '</code>').join(glyph('chevron'))
            + (item.reason ? '<small>' + esc(item.reason) + '</small>' : '') + '</div></details>'
            + (item.restorable ? '<button type="button" data-action="rollback" data-value="' + esc(file) + '" data-receipt-item="'
              + item.index + '" class="icon-button small receipt-undo" title="撤回此项" aria-label="撤回 ' + esc(item.name) + '">' + glyph('arrow') + '</button>' : '')
            + '</li>';
        }).join('') + '</ul></section>';
    }).join('');
    return '<div class="receipt-detail">' + lanes + (details.length > 1 && details.some((item) => item.restorable)
      ? '<div class="receipt-actions">' + button('rollback', '撤回此批', { value: file, icon: 'arrow' }) + '</div>' : '') + '</div>';
  }

  function activity(groups, emptyLabel, openReceipt, detail) {
    const sections = groups.filter((group) => group.rows.length).map(({ name, rows }) =>
      '<section class="receipt-group"><h2>' + esc(name) + '</h2><div class="group">' + rows.map((r) => {
        const open = r.file === openReceipt;
        const files = (r.names || []).join('、');
        const counts = [integer(r.count) + ' 项', r.in_trash && integer(r.in_trash) + ' 项移到废纸篓'].filter(Boolean).join(' · ');
        return '<div class="receipt-record"><button type="button" class="activity-row receipt-disclosure" data-action="receipt-detail" data-value="'
          + esc(r.file) + '" aria-expanded="' + open + '">' + glyph('archive') + '<span class="activity-copy"><strong class="receipt-label">'
          + esc(files || r.when) + '</strong><small>' + esc(counts) + '</small></span>'
          + '<time datetime="' + new Date(r.date).toISOString() + '">' + esc(r.when) + '</time>' + glyph('chevron') + '</button>'
          + (open ? receiptDetails(r.file, detail) : '') + '</div>';
      }).join('') + '</div></section>').join('');
    return sections || '<div class="empty">' + empty('archive', emptyLabel) + '</div>';
  }

  function settingRow(name, control, { id, help } = {}) {
    return '<div class="setting-row"><div class="setting-label">'
      + (id ? '<label for="' + id + '">' + esc(name) + '</label>' : '<span>' + esc(name) + '</span>')
      + (help ? info(help) : '') + '</div><div class="field">' + control + '</div></div>';
  }

  function settings(data, theme) {
    const s = data.settings;
    const section = (title, rows, action = '') => '<section class="settings-group"><div class="section-head"><h2>'
      + title + '</h2>' + action + '</div><div class="settings-card">' + rows + '</div></section>';
    const toggle = (id, on) => '<input type="checkbox" role="switch" id="' + id + '"' + (on ? ' checked' : '') + '>';
    const themeControl = '<div class="segmented" role="group" aria-label="外观">' + [['system', '系统'], ['light', '浅色'], ['dark', '深色']]
      .map(([value, label]) => '<button type="button" data-action="theme" data-value="' + value
        + '" aria-pressed="' + (value === theme) + '">' + label + '</button>').join('') + '</div>';
    const input = (id, value, min, max, step, label) => '<input type="number" id="' + id + '" min="' + min + '" max="' + max
      + '" step="' + step + '" value="' + Number(value) + '">' + button('save-' + id, '保存', { title: label });
    const locations = s.watch.map((dir) => '<div class="setting-row watch-row" data-folder-context="' + esc(dir) + '"><span>'
      + glyph('folder') + '<span class="watch-name" title="' + esc(shortPath(dir)) + '">' + esc(leaf(dir) === 'Downloads' ? '下载文件夹' : leaf(dir)) + '</span></span>'
      + (s.watch.length > 1 ? iconButton('watch-remove', 'close', '移除 ' + shortPath(dir), '', dir) : '')
      + '</div>').join('');
    return section('通用', settingRow('外观', themeControl)
      + settingRow('登录时启动', toggle('launch', s.login_installed), { id: 'launch' })
      + (s.supports_dock === false ? '' : settingRow('在 Dock 中显示图标', toggle('dock', s.show_dock), { id: 'dock' })))
      + section('监视位置', locations, iconButton('watch-add', 'folder-plus', '添加监视文件夹…'))
      + section('归档', settingRow('暂存天数', input('days', s.staging_days, 0, 3650, 1, '保存暂存天数'), { id: 'days' })
        + settingRow('自动采纳建议', toggle('auto-adopt', s.auto_adopt), { id: 'auto-adopt', help: '匹配成功后先确定去向，点击一键归档时移动文件。' })
        + settingRow('到期自动归档', toggle('auto', s.auto_archive), { id: 'auto', help: '关闭后，在收件箱中逐批预览并手动确认归档。' }))
      + section('识别', settingRow('读取文件正文', toggle('content', s.content_match), { id: 'content', help: '用于匹配词表与语义。关闭后只使用文件名。' })
        + settingRow('课程词表判定线', input('threshold', s.threshold, 0.1, 10000, 'any', '保存词表判定线'), { id: 'threshold' })
        + settingRow('识别缓存', button('clear-cache', '清除…')))
      + section('维护', settingRow('规则文件', button('rules', '打开'))
        + settingRow('目录维护', button('maintenance', '检查…'))
        + settingRow('故障排查', button('logs', '查看日志')));
  }

  function archive(items) {
    const rows = items.map((item) => '<tr><td>' + esc(shortPath(item.src)) + '</td><td>' + esc(shortPath(item.dst))
      + '</td><td>' + esc(item.reason || ({ conflict_renamed: '重命名保留', download: '下载后移动' }[item.status] || '移动'))
      + '</td></tr>').join('');
    return '<table class="archive-table"><thead><tr><th scope="col">来源</th><th scope="col">目标</th><th scope="col">结果</th></tr></thead><tbody>'
      + rows + '</tbody></table>';
  }

  return { esc, glyph, fileIcon, empty, button, iconButton, leaf, parentPath, shortPath, integer, fileRow, fileStatus, inspector, inspectorStack, recognition,
    courseLibrary, activity, settings, evidence, archive };
})();

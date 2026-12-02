import {previewWebp} from './image-spec.mjs?v=053c8d7e6f52e09b';

export const states = {uploading: '上传未完成', submitted: '待审核', approved: '已通过', rejected: '未通过', imported: '已入库', abandoned: '已关闭'};
const pageSize = 30;
const node = id => document.getElementById(id);

function text(tag, value) {
  const result = document.createElement(tag);
  result.textContent = value;
  return result;
}

function formatReference(row) {
  const ref = row.reference;
  if (ref.type === 'page') return 'p.' + ref.pages.join('/');
  if (ref.type === 'timecode') {
    const seconds = Math.floor(ref.startMs / 1000);
    const fraction = ref.startMs % 1000;
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
      + (fraction ? '.' + String(fraction).padStart(3, '0') : '');
  }
  if (ref.type === 'image' && ref.number !== null) return '图 ' + ref.number;
  return '';
}

export function installGalleries({rpc, download, place, role, signedIn, cleanup, copyToken}) {
  const dialog = node('photo-dialog');
  const image = node('preview-image');
  let previewVersion = 0;
  let previewUrl;
  const groups = {
    shared: {list: node('shared-photos'), status: node('shared-status'), more: node('more-photos'), rows: [], urls: new Set(), version: 0},
    review: {list: node('review-photos'), status: node('review-status'), more: node('more-review'), rows: [], urls: new Set(), version: 0},
  };

  function resetPreview() {
    previewVersion++;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    image.hidden = true;
    image.removeAttribute('src');
  }

  async function preview(row) {
    const caption = [row.placeName, row.workTitle, formatReference(row)].filter(Boolean).join(' · ');
    resetPreview();
    const attempt = previewVersion;
    node('preview-title').textContent = caption;
    node('preview-status').textContent = '正在加载大图…';
    if (!dialog.open) dialog.showModal();
    try {
      const url = await previewWebp(await download(row.displayPath));
      if (previewVersion !== attempt) { URL.revokeObjectURL(url); return; }
      previewUrl = url;
      image.src = url;
      image.alt = caption;
      image.hidden = false;
      node('preview-status').textContent = '';
    } catch {
      if (previewVersion === attempt) node('preview-status').textContent = '暂时无法显示大图。';
    }
  }
  dialog.addEventListener('close', resetPreview);
  image.addEventListener('error', () => { node('preview-status').textContent = '大图无法解码。'; });

  function empty(group) {
    for (const url of group.urls) URL.revokeObjectURL(url);
    group.urls.clear();
    group.list.replaceChildren();
    group.rows = [];
    group.more.hidden = true;
    group.status.textContent = '';
  }

  function addThumbnail(card, row, group, version) {
    if (['uploading', 'abandoned'].includes(row.status)) return;
    const trigger = text('button', '加载缩略图…');
    trigger.className = 'image-button';
    trigger.type = 'button';
    trigger.disabled = true;
    trigger.addEventListener('click', () => void preview(row));
    card.append(trigger);
    void (async () => {
      try {
        const url = await previewWebp(await download(row.thumbPath));
        if (version !== group.version) { URL.revokeObjectURL(url); return; }
        group.urls.add(url);
        const img = document.createElement('img');
        img.alt = '打开大图';
        img.src = url;
        img.loading = 'lazy';
        img.addEventListener('error', () => { trigger.textContent = '缩略图无法解码'; });
        trigger.replaceChildren(img);
        trigger.disabled = false;
      } catch {
        if (version === group.version) trigger.textContent = '缩略图暂不可用';
      }
    })();
  }

  function sharedCard(row, group, version) {
    const card = document.createElement('li');
    addThumbnail(card, row, group, version);
    card.append(text('span', [row.workTitle, formatReference(row)].filter(Boolean).join(' · ')), text('strong', states[row.status]));
    if (row.reviewNote) card.append(text('span', row.reviewNote));
    return card;
  }

  function reviewCard(row, group, version) {
    const card = document.createElement('li');
    addThumbnail(card, row, group, version);
    const detail = document.createElement('div');
    const date = new Date(row.submittedAt || row.createdAt).toLocaleString('zh-CN');
    detail.append(text('p', [row.placeName || row.placeId, row.workTitle, formatReference(row)].filter(Boolean).join(' · ')));
    detail.append(text('p', states[row.status] + ' · ' + date + (row.displayPermission ? ' · 提交者已确认展示权限' : '')));
    detail.append(text('code', row.id));
    if (row.reviewNote) detail.append(text('p', row.reviewNote));
    if (row.status === 'submitted') {
      const actions = document.createElement('div');
      actions.className = 'account-controls';
      const note = document.createElement('textarea');
      note.maxLength = 1000;
      note.rows = 2;
      note.placeholder = '审核意见（退回时必填）';
      note.setAttribute('aria-label', note.placeholder);
      detail.append(note);
      for (const [state, label] of [['approved', '通过'], ['rejected', '退回']]) {
        const button = text('button', label);
        button.type = 'button';
        button.addEventListener('click', async () => {
          if (state === 'rejected' && !note.value.trim()) { note.focus(); return; }
          for (const control of actions.children) control.disabled = true;
          try {
            await rpc('photo_review', {p_id: row.id, p_status: state, p_note: note.value});
            await Promise.all([load('review'), load('shared')]);
          } catch (error) { group.status.textContent = error.message; }
          finally { for (const control of actions.children) control.disabled = false; }
        });
        actions.append(button);
      }
      detail.append(actions);
    }
    if (row.canCleanup) {
      const clear = text('button', '清理过期文件');
      clear.type = 'button';
      clear.addEventListener('click', async () => {
        if (!confirm('清理这条过期上传的文件并保留记录？')) return;
        clear.disabled = true;
        try {
          await cleanup(row.id);
          await Promise.all([load('review'), load('shared')]);
          group.status.textContent = '过期文件已清理。';
        } catch (error) { group.status.textContent = error.message; }
        finally { clear.disabled = false; }
      });
      detail.append(clear);
    }
    card.append(detail);
    return card;
  }

  async function load(kind, more = false) {
    const group = groups[kind];
    const target = place();
    const isReview = kind === 'review';
    if ((isReview && role() !== 'maintainer') || (!isReview && !target)) return;
    const version = ++group.version;
    const offset = more ? group.rows.length : 0;
    group.status.textContent = '正在读取…';
    group.more.disabled = true;
    try {
      const filter = node('review-filter').value;
      const next = await rpc('photo_list', {p_place: isReview ? null : target, p_status: isReview ? filter : null, p_offset: offset});
      if (version !== group.version) return;
      const all = more ? [...group.rows] : [];
      const ids = new Set(all.map(row => row.id));
      all.push(...next.filter(row => !ids.has(row.id)));
      empty(group);
      group.rows = all;
      group.list.append(...all.map(row => (isReview ? reviewCard : sharedCard)(row, group, version)));
      group.more.hidden = next.length < pageSize;
      group.status.textContent = all.length ? '' : isReview ? '当前没有符合条件的记录。' : '此地点还没有共享配图。';
    } catch (error) {
      if (version === group.version) group.status.textContent = error.message;
    } finally { if (version === group.version) group.more.disabled = false; }
  }

  function clear() {
    dialog.close();
    resetPreview();
    for (const group of Object.values(groups)) { group.version++; empty(group); }
    node('shared-section').hidden = true;
  }

  function select() {
    dialog.close();
    resetPreview();
    groups.shared.version++;
    empty(groups.shared);
    node('shared-section').hidden = !place();
    void load('shared');
  }

  const refresh = () => load('shared');
  node('refresh-photos').addEventListener('click', () => void refresh());
  node('more-photos').addEventListener('click', () => void load('shared', true));
  node('more-review').addEventListener('click', () => void load('review', true));
  node('review-filter').addEventListener('change', () => void load('review'));
  node('copy-review-ids').addEventListener('click', async () => {
    const group = groups.review;
    const approved = group.rows.filter(row => row.status === 'approved');
    try {
      if (!approved.length) throw new Error('先选择「已通过」并加载要导入的记录。');
      await navigator.clipboard.writeText(approved.map(row => row.id).join('\n'));
      group.status.textContent = '已复制 ' + approved.length + ' 个记录 ID。';
    } catch (error) { group.status.textContent = error.message; }
  });
  node('copy-session').addEventListener('click', async () => {
    try {
      await copyToken();
      groups.review.status.textContent = '已复制临时会话。粘贴到本机导入器后，请清除剪贴板。';
    } catch (error) { groups.review.status.textContent = error.message; }
  });
  function refreshWhenVisible() {
    if (signedIn() && !document.hidden && place() && !dialog.open) void refresh();
  }
  window.addEventListener('focus', refreshWhenVisible);
  document.addEventListener('visibilitychange', refreshWhenVisible);
  setInterval(refreshWhenVisible, 30000);

  return {clear, select, refresh, review: () => load('review')};
}

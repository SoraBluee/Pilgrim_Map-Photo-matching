import config from './public-config.mjs?v=289065a3c329ceb6';
import profile from './image-profile.mjs?v=289065a3c329ceb6';
import {createAccountSession, openAccount, openAccountManagement, signOutAccount} from './account.mjs?v=289065a3c329ceb6';
import {previewWebp, sha256} from './image-spec.mjs?v=289065a3c329ceb6';
import {installGalleries, states} from './workbench-gallery.mjs?v=289065a3c329ceb6';

const node = id => document.getElementById(id);
const status = text => node('account-status').textContent = text;
const storageName = 'place-photo-submissions';
const galleryBucket = 'place-photo-gallery';

const messages = {
  catalog_revision_changed: '地点目录已更新。核对当前地点和出处后再提交。',
  entry_place_mismatch: '当前出处条目已不再关联此地点。',
  invalid_timecode: '截图时间超出有效范围。',
  inactive_place_or_work: '这个地点或出处已停用。',
  missing_upload_objects: '两份照片还未上传完成，请重试。',
  too_many_unfinished_uploads: '未完成的上传太多，请先完成已有批次。',
  cleanup_unavailable: '这条记录尚未到期或状态已变化，请刷新。',
  cleanup_incomplete: '还有文件未清理，请重试。',
  review_conflict: '这张图已被审核，请刷新列表。',
  invalid_review: '请输入退回原因，最多 1000 字符。',
  invalid_place: '请填写有效的地点名称和地图坐标。',
  place_coordinate_exists: '相同坐标已有记录，请在地图地点列表中查找。',
  catalog_not_initialized: '请先同步地点目录，再添加地点。',
};

function backendError(error) {
  const reason = new Error(messages[error?.message] || '操作未完成，请检查网络后重试。');
  reason.code = error?.code;
  reason.detail = error?.message;
  return reason;
}

function rowNode(text) {
  const label = document.createElement('span');
  label.textContent = text;
  const state = document.createElement('span');
  const row = document.createElement('li');
  row.append(label, state);
  return {row, state};
}

function processInWorker(worker, file, index) {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({data}) => {
      if (data.index !== index) return;
      if (data.error) reject(new Error(data.error));
      else resolve(data.images);
    };
    worker.onerror = () => reject(new Error('浏览器无法启动压图模块。'));
    worker.postMessage({file, index});
  });
}

export function startShared(view) {
  if (!globalThis.supabase?.createClient) throw new Error('工作台缺少 Supabase 客户端资源。');
  const workbenchSession = createAccountSession('workbench');
  const placeDialog = node('place-dialog');
  const placeForm = node('add-place-form');
  let sdk, member, userId, selectedPlace;
  let queue = [], worker, queueVersion = 0, busy = false, processing = false;
  let authRevision = 0;
  let galleryRequest;
  const galleryUrls = new Set();
  const galleries = installGalleries({rpc, download, place: () => selectedPlace, role: () => member?.role,
    signedIn: () => Boolean(member), cleanup: async id => {
      const paths = await rpc('photo_cleanup_claim', {p_id: id});
      if (paths.length) {
        const {error} = await bucket().remove(paths);
        if (error) throw backendError(error);
      }
      await rpc('photo_cleanup_finish', {p_id: id});
    }, copyToken: async () => {
      const session = (await sdk?.auth.getSession())?.data?.session;
      if (!session?.access_token || member?.role !== 'maintainer') throw new Error('请重新登录维护者账号。');
      await navigator.clipboard.writeText(session.access_token);
    }});

  async function rpc(name, args = {}) {
    if (!sdk) throw new Error('请先登录。');
    const caller = sdk;
    const attempt = authRevision;
    const {data, error} = await caller.rpc(name, args);
    if (caller !== sdk || attempt !== authRevision) throw new Error('会话已结束。');
    if (error?.code === '42501' || error?.code === 'PGRST301') {
      signOut('会话已失效，请重新登录。');
      throw new Error('会话已失效，请重新登录。');
    }
    if (error) throw backendError(error);
    return data;
  }

  function bucket() { return sdk.storage.from(storageName); }

  async function readMedia(bucket, path, signal) {
    const caller = sdk;
    const attempt = authRevision;
    const session = (await caller?.auth.getSession())?.data?.session;
    if (!session?.access_token || caller !== sdk || attempt !== authRevision) throw new Error('会话已结束。');
    const timeout = AbortSignal.timeout(20000);
    const response = await fetch(config.supabaseUrl + '/functions/v1/photo-media', {
      method: 'POST', cache: 'no-store', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {'Content-Type': 'application/json', apikey: config.publishableKey,
        Authorization: 'Bearer ' + session.access_token},
      body: JSON.stringify({bucket, path}),
    });
    if (caller !== sdk || attempt !== authRevision) throw new Error('会话已结束。');
    if (!response.ok) {
      const reason = new Error('无法读取照片，请检查权限或网络后重试。');
      reason.status = response.status;
      throw reason;
    }
    return response.blob();
  }

  function download(path) { return readMedia(storageName, path); }

  function clearExisting() {
    galleryRequest?.abort();
    for (const url of galleryUrls) URL.revokeObjectURL(url);
    galleryUrls.clear();
  }

  function showExisting(entries) {
    clearExisting();
    galleryRequest = new AbortController();
    const signal = galleryRequest.signal;
    const list = node('synced');
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.textContent = '还没有照片';
      list.append(empty);
      return;
    }
    for (const {image, label} of entries) {
      const {row, state} = rowNode(label);
      state.textContent = '加载缩略图…';
      list.append(row);
      void (async () => {
        try {
          const key = image.object;
          if (!/^[a-f0-9]{64}\.webp$/.test(key)) throw new Error('图片地址无效。');
          const data = await readMedia(galleryBucket, key, signal);
          if (signal.aborted) return;
          if (await sha256(data) + '.webp' !== key) throw new Error('无法验证缩略图。');
          const url = await previewWebp(data);
          if (signal.aborted) {
            URL.revokeObjectURL(url);
            return;
          }
          galleryUrls.add(url);
          const thumbnail = document.createElement('img');
          thumbnail.alt = '';
          thumbnail.addEventListener('error', () => { state.textContent = '缩略图无法解码。'; });
          state.textContent = '';
          thumbnail.src = url;
          row.prepend(thumbnail);
        } catch {
          if (!signal.aborted) state.textContent = '缩略图暂不可用。';
        }
      })();
    }
  }

  function clearQueue() {
    queueVersion++;
    worker?.terminate();
    worker = undefined;
    processing = false;
    for (const item of queue) if (item.preview) URL.revokeObjectURL(item.preview);
    queue = [];
    view.selection.replaceChildren();
  }

  function signOut(message, revoke = true) {
    sdk = undefined;
    authRevision++;
    member = userId = selectedPlace = undefined;
    clearQueue();
    view.setBusy(false);
    view.fields.disabled = false;
    busy = false;
    galleries.clear();
    clearExisting();
    view.clearPlaces();
    signOutAccount(revoke);
    if (revoke) workbenchSession.signOut();
    if (placeDialog.open) placeDialog.close();
    for (const id of ['workspace', 'logout', 'change-password', 'review-section', 'manage-accounts', 'add-place', 'copy-place-id']) node(id).hidden = true;
    for (const id of ['login', 'owner-entry']) node(id).hidden = false;
    status(message);
  }

  function disableLogin(disabled) {
    for (const id of ['login', 'owner-entry']) node(id).disabled = disabled;
  }

  async function loadAccount(accountId, attempt, changed = false) {
    const current = await rpc('photo_me');
    if (attempt !== authRevision) return;
    if (!current?.role) {
      signOut('账号未获授权或已停用。');
      return;
    }
    const catalog = await rpc('photo_catalog');
    if (attempt !== authRevision) return;
    userId = accountId;
    member = current;
    const superAdmin = member.superAdmin === true;
    for (const id of ['workspace', 'logout']) node(id).hidden = false;
    node('change-password').hidden = superAdmin;
    node('manage-accounts').hidden = !superAdmin;
    node('add-place').hidden = !catalog.revision;
    for (const id of ['login', 'owner-entry']) node(id).hidden = true;
    node('review-section').hidden = member.role !== 'maintainer';
    status(changed ? '密码已更新。' : !catalog.revision ? '地点目录尚未同步。'
      : superAdmin ? '已登录 · 超级管理员'
        : member.initialPassword ? '已登录，可使用「修改密码」更新初始密码。' : '已登录。');
    await view.loadPlaces(catalog, changed);
    if (attempt === authRevision && member?.role === 'maintainer') void galleries.review();
  }

  async function restoreAccount() {
    const attempt = ++authRevision;
    disableLogin(true);
    status('正在恢复登录…');
    try {
      const {data, error} = await workbenchSession.sdk.auth.getSession();
      if (attempt !== authRevision) return;
      if (error) throw error;
      if (!data.session?.user?.id) {
        status('使用管理员发放的 UUID 和密码登录。');
        return;
      }
      sdk = workbenchSession.sdk;
      await loadAccount(data.session.user.id, attempt);
    } catch {
      if (attempt === authRevision) signOut('暂时无法恢复登录，请检查网络后刷新重试。', false);
    } finally {
      disableLogin(false);
    }
  }

  async function access(mode, button) {
    button.disabled = true;
    const signIn = mode !== 'change-password';
    if (signIn) disableLogin(true);
    let attempt = authRevision;
    try {
      const result = await openAccount(mode, member?.memberUuid);
      if (!result || attempt !== authRevision) return;
      if (result.changed && !result.session) {
        signOut('密码已更新，请使用新密码登录。');
        return;
      }
      attempt = ++authRevision;
      const auth = await workbenchSession.accept(result.session);
      if (attempt !== authRevision) return;
      if (auth.error || !auth.data?.user?.id) throw new Error('无法接受账户会话，请重试。');
      sdk = workbenchSession.sdk;
      if (signIn && mode === 'login') signOutAccount();
      if (result.changed) { clearQueue(); updateControls(); }
      await loadAccount(auth.data.user.id, attempt, result.changed);
    } catch (error) {
      if (attempt === authRevision) signOut(error.message, false);
    } finally {
      button.disabled = false;
      if (signIn) disableLogin(false);
    }
  }

  node('login').addEventListener('click', event => void access('login', event.currentTarget));
  node('owner-entry').addEventListener('click', event => void access('owner-workbench-login', event.currentTarget));
  node('manage-accounts').addEventListener('click', openAccountManagement);
  window.addEventListener('storage', event => {
    if (event.key === workbenchSession.signedOutKey && event.newValue) signOut('已退出。', false);
  });
  workbenchSession.sdk.auth.onAuthStateChange((event, next) => {
    const attempt = authRevision;
    if (event === 'SIGNED_OUT' && member) {
      setTimeout(() => {
        if (attempt === authRevision) signOut('会话已失效，请重新登录。');
      }, 0);
    }
    if (event === 'SIGNED_IN' && member && next?.user?.id !== userId) {
      setTimeout(() => {
        if (attempt !== authRevision) return;
        signOut('正在恢复登录…', false);
        void restoreAccount();
      }, 0);
    }
  });
  node('change-password').addEventListener('click', event => {
    if (!canDiscard()) return;
    void access('change-password', event.currentTarget);
  });
  node('clear-selection').addEventListener('click', () => {
    if (!canDiscard()) return;
    view.files.value = '';
    clearQueue();
    updateControls();
    view.status('');
  });
  node('logout').addEventListener('click', () => { if (canDiscard()) signOut('已退出。'); });

  node('add-place').addEventListener('click', () => {
    placeForm.reset();
    node('add-place-status').textContent = '';
    placeDialog.showModal();
    node('new-place-name').focus();
  });
  node('cancel-place').addEventListener('click', () => placeDialog.close());
  node('copy-place-id').addEventListener('click', async () => {
    if (member?.role !== 'maintainer' || !selectedPlace) return;
    try {
      await navigator.clipboard.writeText(selectedPlace);
      view.status('已复制地点 ID。');
    } catch {
      view.status('地点 ID：' + selectedPlace);
    }
  });
  placeDialog.addEventListener('cancel', event => {
    if (node('save-place').disabled) event.preventDefault();
  });
  placeForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = node('save-place');
    if (!member || button.disabled) return;
    const name = node('new-place-name').value.trim();
    const input = node('new-place-coordinates').value.normalize('NFKC').trim();
    const parts = input.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/);
    const lat = parts ? Number(parts[1]) : NaN;
    const lng = parts ? Number(parts[2]) : NaN;
    const feedback = node('add-place-status');
    if (!name || !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) {
      feedback.textContent = '请填写地点名称，并按纬度、经度顺序输入有效坐标。';
      return;
    }
    button.disabled = node('cancel-place').disabled = true;
    const attempt = authRevision;
    let id;
    try {
      feedback.textContent = '正在保存…';
      id = await rpc('photo_add_place', {p_name: name, p_lat: lat, p_lng: lng});
      const catalog = await rpc('photo_catalog');
      if (attempt !== authRevision) return;
      const canFocus = !busy && !queue.some(item => !item.done);
      await view.loadPlaces(catalog, true, canFocus ? id : undefined);
      placeDialog.close();
      status('已添加地点「' + name + '」。');
    } catch (error) {
      if (attempt === authRevision) feedback.textContent = id
        ? '地点已保存，暂时无法刷新列表。可以重试或刷新页面。' : error.message;
    } finally {
      button.disabled = node('cancel-place').disabled = false;
    }
  });

  function canDiscard() {
    return !busy && (!queue.some(item => !item.done) || confirm('还包含未提交的照片，继续会清除本批预览。继续吗？'));
  }

  function updateControls() {
    const pending = queue.some(item => item.display && !item.done);
    const retry = queue.some(item => item.args && !item.done);
    node('files').disabled = busy || retry;
    for (const id of ['source', 'time', 'approved']) node(id).disabled = busy || retry;
    node('clear-selection').hidden = !queue.length;
    node('clear-selection').disabled = busy;
    node('submit-photos').disabled = busy || processing || !pending || !view.source.value || !node('approved').checked;
    node('submit-photos').textContent = retry ? '重试未完成的提交' : '提交共享配图';
  }

  async function selectFiles(files) {
    clearQueue();
    if (!files.length) { updateControls(); return; }
    if (files.length > 12) {
      view.files.value = '';
      view.status('每批可选择 1–12 张照片。');
      updateControls();
      return;
    }
    const version = queueVersion;
    processing = true;
    view.status('正在压缩照片…');
    queue = files.map(file => ({...rowNode(file.name), id: crypto.randomUUID(), confirmed: new Set()}));
    view.selection.append(...queue.map(item => item.row));
    updateControls();
    try { worker = new Worker(new URL('./image-worker.mjs?v=289065a3c329ceb6', import.meta.url), {type: 'module'}); }
    catch {
      processing = false;
      view.status('浏览器无法启动压图模块。');
      updateControls();
      return;
    }
    const currentWorker = worker;
    for (const [index, file] of files.entries()) {
      const item = queue[index];
      item.state.textContent = '正在压缩…';
      try {
        const [display, thumb] = await processInWorker(currentWorker, file, index);
        if (version !== queueVersion) return;
        item.display = new Blob([display.data], {type: 'image/webp'});
        item.thumb = new Blob([thumb.data], {type: 'image/webp'});
        item.width = display.width;
        item.height = display.height;
        item.displaySha = await sha256(item.display);
        item.thumbSha = await sha256(item.thumb);
        if (version !== queueVersion) return;
        item.preview = URL.createObjectURL(item.thumb);
        const image = document.createElement('img');
        image.src = item.preview;
        image.alt = '';
        item.row.prepend(image);
        item.state.textContent = '待提交';
      } catch (error) {
        if (version !== queueVersion) return;
        item.display = undefined;
        item.state.textContent = error.message;
      }
    }
    currentWorker.terminate();
    worker = undefined;
    processing = false;
    view.status(queue.some(item => item.display) ? '确认照片和出处后提交。' : '本批没有可提交的照片。');
    updateControls();
  }

  async function uploadVariation(item, field, path) {
    if (item.confirmed.has(field)) return;
    let image;
    try { image = await download(path); }
    catch (error) { if (error.status !== 404) throw error; }
    if (image) {
      if (image.size !== item[field].size || await sha256(image) !== item[field + 'Sha']) {
        throw new Error('已保存文件与本批照片不匹配。');
      }
    } else {
      const {error} = await bucket().upload(path, item[field], {upsert: false, contentType: 'image/webp', cacheControl: '0'});
      if (error) throw backendError(error);
    }
    item.confirmed.add(field);
  }

  async function submit({placeId, workId, entryId, timecode, revision, permission}) {
    if (!sdk || busy || processing) return;
    if (!permission) throw new Error('请确认这些照片可用于项目展示。');
    if (!revision) throw new Error('地点目录尚未同步。');
    const current = sdk;
    const prefix = userId;
    busy = true;
    view.fields.disabled = true;
    view.setBusy(true);
    updateControls();
    let refreshed = false;
    try {
      for (const item of queue.filter(item => item.display && !item.done)) {
        if (current !== sdk) return;
        item.state.textContent = '正在上传…';
        item.args ||= {p_id: item.id, p_place: placeId, p_work: workId, p_entry: entryId, p_timecode: timecode,
          p_revision: revision, p_permission: permission, p_profile: profile.id, p_width: item.width, p_height: item.height,
          p_display_sha: item.displaySha, p_display_bytes: item.display.size,
          p_thumb_sha: item.thumbSha, p_thumb_bytes: item.thumb.size};
        try {
          let state = await rpc('photo_begin', item.args);
          if (state === 'uploading') {
            await uploadVariation(item, 'display', prefix + '/' + item.id + '/display.webp');
            await uploadVariation(item, 'thumb', prefix + '/' + item.id + '/thumb.webp');
            state = await rpc('photo_finish', {p_id: item.id});
          }
          if (!states[state] || state === 'uploading') throw new Error('上传尚未完成，请重试。');
          item.done = true;
          item.closed = state === 'abandoned';
          item.state.textContent = item.closed ? '上传已过期，请重新选择这张照片。' : states[state];
        } catch (error) {
          if (current !== sdk) return;
          if (['catalog_revision_changed', 'entry_place_mismatch', 'inactive_place_or_work', 'invalid_timecode',
            'too_many_unfinished_uploads', 'display_permission_required'].includes(error.detail)) item.args = undefined;
          item.state.textContent = error.message;
          refreshed ||= error.detail === 'catalog_revision_changed';
        }
      }
      if (refreshed) await view.loadPlaces(await rpc('photo_catalog'), true);
      if (current !== sdk) return;
      const pending = queue.some(item => item.display && !item.done);
      view.status(pending ? '有照片未完成，可重试本批。'
        : queue.some(item => item.closed) ? '有照片的上传已过期，请重新选图。' : '提交完成。');
      void galleries.refresh();
    } finally {
      if (current === sdk) {
        busy = false;
        view.fields.disabled = false;
        view.setBusy(false);
        updateControls();
      }
    }
  }

  void restoreAccount();
  return {selectFiles, submit, updateControls, showExisting, currentPlace: () => selectedPlace,
    canChangePlace: id => id === selectedPlace || canDiscard(),
    choosePlace(id) {
      selectedPlace = id;
      node('copy-place-id').hidden = member?.role !== 'maintainer';
      galleries.select();
    }};
}

import config from './public-config.mjs?v=289065a3c329ceb6';

const node = id => document.getElementById(id);
const dialog = node('account-dialog');
const ownerForm = node('owner-login');
const memberForm = node('member-form');
const panel = node('owner-panel');
const feedback = text => { node('portal-status').textContent = text; };
const errors = {
  invalid_credentials: '账号或密码不正确，请核对后重试。',
  try_later: '尝试次数过多，请稍后再试。',
  owner_required: '管理员会话已失效，请重新登录。',
  origin_denied: '当前页面无法使用验证服务，请刷新工作台后重试。',
  invalid_new_password: '新密码至少 12 个字符，且必须与当前密码不同。',
  password_change_failed: '改密未完成。请检查新密码是否符合规则，再重试。',
  account_reset_pending: '密码重置尚未完成。账号已暂停访问，请稍后重新重置。',
  account_transition_failed: '账号状态已变化，请刷新后重试。',
};
export function createAccountSession(scope) {
  const storageKey = 'reona-photo:' + new URL(config.supabaseUrl).host + ':' +
    new URL(config.workbenchUrl).pathname + ':' + scope;
  const signedOutKey = storageKey + ':signed-out';
  const memory = new Map();
  const read = key => {
    try { return localStorage.getItem(key) ?? memory.get(key) ?? null; }
    catch { return memory.get(key) ?? null; }
  };
  const write = (key, value) => {
    try { localStorage.setItem(key, value); memory.delete(key); }
    catch { memory.set(key, value); }
  };
  const remove = key => {
    memory.delete(key);
    try { localStorage.removeItem(key); } catch {}
  };
  let accessToken;
  const sdk = globalThis.supabase.createClient(config.supabaseUrl, config.publishableKey, {auth: {
    persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey,
    storage: {
      getItem: key => read(signedOutKey) ? null : read(key),
      setItem: (key, value) => { if (!read(signedOutKey)) write(key, value); },
      removeItem: remove,
    },
  }});
  sdk.auth.onAuthStateChange((_event, current) => { accessToken = current?.access_token; });
  return {
    sdk, signedOutKey,
    accept(next) {
      remove(signedOutKey);
      return sdk.auth.setSession(next);
    },
    signOut() {
      let oldToken = accessToken;
      try { oldToken = JSON.parse(read(storageKey))?.access_token ?? oldToken; } catch {}
      accessToken = undefined;
      // Clear before the network request. A late refresh must not restore an ended session.
      write(signedOutKey, '1');
      remove(storageKey);
      if (oldToken) void fetch(config.supabaseUrl + '/auth/v1/logout?scope=local', {
        method: 'POST', cache: 'no-store', redirect: 'error', keepalive: true,
        headers: {apikey: config.publishableKey, Authorization: 'Bearer ' + oldToken},
      }).catch(() => {});
    },
  };
}

let pending;
let ownerRevision = 0;
let updating = false;
let managementSession;
function management() {
  if (!managementSession) {
    managementSession = createAccountSession('management');
    window.addEventListener('storage', event => {
      if (event.key === managementSession.signedOutKey && event.newValue) signOutAccount(false);
    });
  }
  return managementSession;
}

async function ownerAccessToken() {
  const {data, error} = await management().sdk.auth.getSession();
  if (error) throw new Error('暂时无法恢复管理员会话，请稍后重试。');
  return data.session?.access_token;
}

async function call(action, payload = {}, token, signal) {
  const headers = {'Content-Type': 'application/json', apikey: config.publishableKey};
  if (token) headers.Authorization = 'Bearer ' + token;
  let response;
  try {
    const timeout = AbortSignal.timeout(30000);
    response = await fetch(config.supabaseUrl + '/functions/v1/photo-accounts', {
      method: 'POST', headers, cache: 'no-store', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify({action, ...payload}),
    });
  } catch {
    throw new Error('当前网络无法连接验证服务，请稍后重试。');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    if (data?.error === 'owner_required' && token && token === await ownerAccessToken().catch(() => undefined)) {
      clearManagement(true);
      if (dialog.open) void openAccountManagement();
    }
    throw new Error(errors[data?.error] || '暂时无法完成该操作，请稍后重试。');
  }
  return data;
}

function clearCredentials() {
  node('credentials').textContent = '';
  node('credentials-panel').hidden = true;
}

function clearManagement(revoke) {
  ownerRevision++;
  if (revoke) management().signOut();
  node('accounts').replaceChildren();
  clearCredentials();
}

function settle(result = null) {
  const request = pending;
  pending = undefined;
  request?.controller.abort();
  memberForm.reset();
  ownerForm.reset();
  clearCredentials();
  if (dialog.open) dialog.close();
  request?.resolve(result);
}

function display(section, title) {
  memberForm.hidden = section !== memberForm;
  ownerForm.hidden = section !== ownerForm;
  panel.hidden = section !== panel;
  node('account-title').textContent = title;
  node('close-account').textContent = section === panel ? '返回工作台' : '取消';
  feedback('');
  if (!dialog.open) dialog.showModal();
}

export function openAccount(mode, memberUuid) {
  const owner = mode === 'owner-workbench-login' || mode === 'owner-login';
  const changing = mode === 'change-password';
  const member = node('member-uuid');
  if (!owner) {
    member.value = changing ? memberUuid : '';
    member.readOnly = changing;
    node('new-password-field').hidden = !changing;
    node('new-password').required = changing;
    node('member-submit').textContent = changing ? '保存新密码' : '登录';
  }
  return new Promise(resolve => {
    pending = {mode, resolve, controller: new AbortController()};
    display(owner ? ownerForm : memberForm, owner ? '超级管理员登录' : changing ? '修改成员密码' : '成员登录');
    (owner ? node('owner-password') : changing ? node('member-password') : member).focus();
  });
}

export async function openAccountManagement() {
  const revision = ownerRevision;
  try {
    if (!await ownerAccessToken()) {
      if (revision === ownerRevision) void openAccount('owner-login');
      return;
    }
    if (revision !== ownerRevision) return;
    display(panel, '成员账号管理');
    await loadAccounts();
  } catch (error) {
    if (revision === ownerRevision) {
      display(panel, '成员账号管理');
      feedback(error.message);
    }
  }
}

export function signOutAccount(revoke = true) {
  clearManagement(revoke);
  settle();
}

function dismiss() {
  if (!updating) settle();
}
node('close-account').addEventListener('click', dismiss);
dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });

async function submitCredentials(button, task, fields) {
  const request = pending;
  if (!request) return;
  button.disabled = true;
  feedback('正在验证…');
  try {
    const result = await task(request);
    if (pending !== request) return;
    if (!result) throw new Error('验证服务未返回有效会话，请重试。');
    for (const field of fields) field.value = '';
    if (result.managementSession) {
      const {error} = await management().accept(result.managementSession);
      if (error) throw new Error('无法保存管理员会话，请重试。');
      if (pending !== request) { clearManagement(true); return; }
      ownerRevision++;
    }
    if (request.mode === 'owner-login') {
      pending = undefined;
      request.resolve(true);
      openAccountManagement();
    } else {
      settle(result);
    }
  } catch (error) {
    if (pending === request) feedback(error.message);
  } finally {
    if (pending === request) for (const field of fields) field.value = '';
    button.disabled = false;
  }
}

memberForm.addEventListener('submit', event => {
  event.preventDefault();
  const current = node('member-password');
  const next = node('new-password');
  const memberUuid = node('member-uuid').value.trim();
  void submitCredentials(node('member-submit'), async request => {
    const changing = request.mode === 'change-password';
    const data = await call(request.mode, {memberUuid, password:current.value,
      newPassword:changing ? next.value : undefined}, undefined, request.controller.signal);
    return changing ? data.changed && data : data.session && data;
  }, [current, next]);
});

ownerForm.addEventListener('submit', event => {
  event.preventDefault();
  const field = node('owner-password');
  void submitCredentials(node('owner-submit'), async request => {
    const data = await call(request.mode, {password:field.value}, undefined, request.controller.signal);
    if (request.mode === 'owner-login' || data.session) return data.managementSession && data;
    return null;
  }, [field]);
});

async function loadAccounts() {
  const revision = ownerRevision;
  const token = await ownerAccessToken();
  if (!token) { if (dialog.open && revision === ownerRevision) void openAccount('owner-login'); return; }
  const {members} = await call('list', {}, token);
  if (revision !== ownerRevision) return;
  node('accounts').replaceChildren(...members.map(member => {
    const row = document.createElement('li');
    const title = document.createElement('code');
    title.textContent = member.member_uuid;
    const state = {active: '启用', disabled: '停用', resetting: '等待密码重置'}[member.state];
    const details = document.createElement('span');
    details.textContent = (member.role === 'maintainer' ? '维护者' : '贡献者') + ' · ' + state;
    row.append(title, details);
    for (const [action, label] of [['reset', '重置密码'], ['disable', '停用']]) {
      if (action === 'disable' && member.state === 'disabled') continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        if (!updating && confirm(label + ' ' + member.member_uuid + '？现有会话将失效。')) {
          void manage(button, action, {memberUuid: member.member_uuid});
        }
      });
      row.append(button);
    }
    return row;
  }));
}

async function manage(button, action, payload) {
  if (updating) return;
  const revision = ownerRevision;
  updating = true;
  button.disabled = node('close-account').disabled = node('owner-logout').disabled = true;
  clearCredentials();
  feedback('正在处理…');
  try {
    const token = await ownerAccessToken();
    if (revision !== ownerRevision) return;
    if (!token) { void openAccount('owner-login'); return; }
    const data = await call(action, payload, token);
    if (revision !== ownerRevision) return;
    if (data.initialPassword) {
      node('credentials').textContent = 'UUID ' + data.memberUuid + '\n初始密码 ' + data.initialPassword;
      node('credentials-panel').hidden = false;
      feedback('初始密码仅在本次显示。');
    } else feedback('账号已停用。');
    await loadAccounts();
  } catch (error) { feedback(error.message); }
  finally {
    updating = false;
    button.disabled = node('close-account').disabled = node('owner-logout').disabled = false;
  }
}

node('create-member').addEventListener('click', event => void manage(event.target, 'create', {role: node('new-role').value}));
node('clear-credentials').addEventListener('click', clearCredentials);
node('reload-accounts').addEventListener('click', () => {
  if (!updating) void loadAccounts().catch(error => feedback(error.message));
});
node('owner-logout').addEventListener('click', () => signOutAccount());

export const channel = 'reona-shared-photos-v1';

export function matches(event, origin, peer) {
  return event.origin === origin && event.source === peer && event.data?.channel === channel;
}

export function openPortal(url, mode, memberUuid) {
  const origin = new URL(url).origin;
  const nonce = crypto.randomUUID();
  const popup = window.open(url, '_blank', 'popup,width=530,height=670');
  if (!popup) return Promise.reject(new Error('浏览器拦截了账户窗口，请允许弹窗后重试。'));
  return new Promise((resolve, reject) => {
    let initialized = false;
    function finish(result, error) {
      window.removeEventListener('message', message);
      clearInterval(poll);
      clearTimeout(deadline);
      popup.close();
      if (error) reject(error);
      else resolve(result);
    }
    function message(event) {
      if (!matches(event, origin, popup)) return;
      const data = event.data;
      if (data.type === 'ready' && !initialized) {
        initialized = true;
        popup.postMessage({channel, type: 'init', nonce, mode, memberUuid}, origin);
        return;
      }
      if (!initialized || data.nonce !== nonce) return;
      if (data.type === 'cancel') finish(null);
      else if (mode === 'login' && data.type === 'session' && data.session?.access_token && data.session?.refresh_token) {
        finish(data.session);
      } else if (mode === 'change-password' && data.type === 'changed') finish({changed: true});
    }
    window.addEventListener('message', message);
    const poll = setInterval(() => { if (popup.closed) finish(null); }, 400);
    const deadline = setTimeout(() => finish(null, new Error('账户窗口已超时，请重试。')), 5 * 60 * 1000);
  });
}

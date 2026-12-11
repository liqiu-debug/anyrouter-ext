/** Content script on agentrouter.org: syncs New-Api-User ID from localStorage to background. */
(() => {
  let lastSentApiUser = null;

  function trySyncUser() {
    try {
      const raw = window.localStorage.getItem('user');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const rawId = parsed?.id;
      const idStr = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
      if (!/^\d+$/.test(idStr) || Number(idStr) <= 0) return;
      if (lastSentApiUser === idStr) return;

      lastSentApiUser = idStr;
      const username = String(parsed?.display_name || parsed?.username || '').trim();
      chrome.runtime
        .sendMessage({
          type: 'AGENTROUTER_SYNC_USER',
          apiUser: idStr,
          username,
          origin: window.location.origin,
          __incognito: Boolean(chrome.extension?.inIncognitoContext),
        })
        .catch(() => {});
    } catch {
      // ignore localStorage or JSON parse errors
    }
  }

  trySyncUser();
  setTimeout(trySyncUser, 500);
  setTimeout(trySyncUser, 1500);
  setTimeout(trySyncUser, 3000);
  setTimeout(trySyncUser, 6000);
  window.addEventListener('storage', trySyncUser);
})();

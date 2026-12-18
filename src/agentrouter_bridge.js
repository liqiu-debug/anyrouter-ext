/** Content script on agentrouter.org: syncs New-Api-User ID and cached user profile from localStorage to background. */
(() => {
  let lastSentFingerprint = null;

  function trySyncUser() {
    try {
      const raw = window.localStorage.getItem('user');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const rawId = parsed?.id;
      const idStr = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';
      if (!/^\d+$/.test(idStr) || Number(idStr) <= 0) return;

      const userProfile = {
        id: idStr,
        username: String(parsed?.username || ''),
        displayName: String(parsed?.display_name || parsed?.username || '').trim(),
        group: String(parsed?.group || ''),
        quota: Number(parsed?.quota) || 0,
        usedQuota: Number(parsed?.used_quota) || 0,
        requestCount: Number(parsed?.request_count) || 0,
        githubId: String(parsed?.github_id || '').trim(),
        linuxdoId: String(parsed?.linux_do_id || '').trim(),
      };
      const fingerprint = `${idStr}|${userProfile.quota}|${userProfile.usedQuota}|${userProfile.githubId}|${userProfile.linuxdoId}`;
      if (lastSentFingerprint === fingerprint) return;

      lastSentFingerprint = fingerprint;
      chrome.runtime
        .sendMessage({
          type: 'AGENTROUTER_SYNC_USER',
          apiUser: idStr,
          username: userProfile.displayName,
          userProfile,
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

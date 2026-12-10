/** Context detection & storage/cookie-store isolation helpers for regular vs. incognito profiles. */

let detectedIncognito =
  globalThis.chrome?.extension?.inIncognitoContext === true ? true : null;

export function setIncognitoContext(flag) {
  if (typeof flag === 'boolean') {
    detectedIncognito = flag;
  }
}

export async function resolveIncognitoContext() {
  if (detectedIncognito !== null) {
    return detectedIncognito;
  }

  try {
    const stores = await chrome.cookies?.getAllCookieStores?.();
    if (Array.isArray(stores) && stores.length > 0) {
      const hasNormalStore = stores.some(
        (s) => s && (s.incognito === false || s.id === '0')
      );
      const hasIncogStore = stores.some(
        (s) => s && (s.incognito === true || (s.id && s.id !== '0'))
      );
      if (hasIncogStore && !hasNormalStore) {
        detectedIncognito = true;
        return true;
      }
      if (hasNormalStore && !hasIncogStore) {
        detectedIncognito = false;
        return false;
      }
    }
  } catch {
    // ignore cookie store lookup error
  }

  try {
    const wins = await chrome.windows?.getAll?.();
    if (Array.isArray(wins) && wins.length > 0) {
      const allIncognito = wins.every((w) => w && w.incognito === true);
      detectedIncognito = allIncognito;
      return allIncognito;
    }
  } catch {
    // ignore windows lookup error
  }

  return false;
}

export async function getContextCookieStoreId() {
  const incog = await resolveIncognitoContext();
  try {
    const stores = await chrome.cookies?.getAllCookieStores?.();
    if (!Array.isArray(stores) || stores.length === 0) {
      return undefined;
    }
    if (incog) {
      const incogStore =
        stores.find((s) => s && s.incognito === true) ||
        stores.find((s) => s && s.id && s.id !== '0');
      return incogStore?.id ?? '1';
    }
    const normalStore =
      stores.find((s) => s && s.incognito === false) ||
      stores.find((s) => s && s.id === '0');
    return normalStore?.id ?? '0';
  } catch {
    return undefined;
  }
}

export async function getScopedStorageKey(baseKey) {
  const incog = await resolveIncognitoContext();
  return incog ? `incognito:${baseKey}` : baseKey;
}

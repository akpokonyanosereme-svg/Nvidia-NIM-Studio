const USER_API_KEY_STORAGE_KEY = 'nvidia_nim_user_api_key_v1';
const USER_API_KEY_MODE_KEY = 'nvidia_nim_user_api_key_mode_v1';

export type ApiKeyStorageMode = 'session' | 'local';

export function loadUserApiKey(): string {
  try {
    const sessionVal = window.sessionStorage.getItem(USER_API_KEY_STORAGE_KEY);
    if (sessionVal && sessionVal.trim()) {
      return sessionVal.trim();
    }
    const localVal = window.localStorage.getItem(USER_API_KEY_STORAGE_KEY);
    if (localVal && localVal.trim()) {
      return localVal.trim();
    }
    return '';
  } catch {
    return '';
  }
}

export function getUserApiKeyStorageMode(): ApiKeyStorageMode {
  try {
    const sessionVal = window.sessionStorage.getItem(USER_API_KEY_STORAGE_KEY);
    if (sessionVal && sessionVal.trim()) {
      return 'session';
    }
    const localVal = window.localStorage.getItem(USER_API_KEY_STORAGE_KEY);
    if (localVal && localVal.trim()) {
      return 'local';
    }
    const modePref = window.localStorage.getItem(USER_API_KEY_MODE_KEY);
    return modePref === 'local' ? 'local' : 'session';
  } catch {
    return 'session';
  }
}

export function saveUserApiKey(key: string, mode: ApiKeyStorageMode): void {
  const trimmed = key.trim();
  try {
    if (!trimmed) {
      window.sessionStorage.removeItem(USER_API_KEY_STORAGE_KEY);
      window.localStorage.removeItem(USER_API_KEY_STORAGE_KEY);
      return;
    }

    window.localStorage.setItem(USER_API_KEY_MODE_KEY, mode);
    if (mode === 'local') {
      window.localStorage.setItem(USER_API_KEY_STORAGE_KEY, trimmed);
      window.sessionStorage.removeItem(USER_API_KEY_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(USER_API_KEY_STORAGE_KEY, trimmed);
      window.localStorage.removeItem(USER_API_KEY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors cleanly
  }
}

export function clearUserApiKey(): void {
  try {
    window.sessionStorage.removeItem(USER_API_KEY_STORAGE_KEY);
    window.localStorage.removeItem(USER_API_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage access errors cleanly
  }
}

export function getApiAuthHeaders(): Record<string, string> {
  const key = loadUserApiKey();
  return key ? { 'X-Nvidia-Api-Key': key } : {};
}

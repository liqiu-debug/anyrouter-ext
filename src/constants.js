/** Shared extension constants and default configuration. */

export const SITE_IDS = {
  ANYROUTER: 'anyrouter',
  AGENTROUTER: 'agentrouter',
};

export const DEFAULT_BASE_URL = 'https://anyrouter.top';
export const DEFAULT_AGENTROUTER_BASE_URL = 'https://agentrouter.org';

export const DEFAULT_MODELS = [
  'gpt-6.1-sol',
  'gemini-4-neon-cc-format',
  'gpt-6-astra',
  'gemini-4-neon',
  'gemini-4-carbon',
  'claude-fable-5-2',
  'claude-3-5-haiku-20241022',
  'claude-3-5-sonnet-20241022',
  'claude-3-7-sonnet-20250219',
  'claude-opus-4-1-20250805',
  'claude-opus-4-20250514',
  'claude-opus-4-5-20251101',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-sonnet-4-20250514',
  'claude-sonnet-4-5-20250929',
  'gemini-2.5-pro',
  'gpt-5-codex',
  'gpt-6-astra-cc-format',
];

export const HOURS_OPTIONS = [1, 6, 12, 24];

export const DEFAULT_QUOTA_PER_UNIT = 500000;

export const AGENTROUTER_CHECKIN_REWARD_USD = 25;
export const AGENTROUTER_REWARD_MIN_USD = 20;
export const AGENTROUTER_REWARD_MAX_USD = 30;
export const AGENTROUTER_WAF_COOLDOWN_MS = 15 * 60 * 1000;

export const DEFAULT_CONFIG = {
  activeSite: SITE_IDS.ANYROUTER, // 'anyrouter' | 'agentrouter'
  baseUrl: DEFAULT_BASE_URL,
  selectedModels: [...DEFAULT_MODELS],
  hours: 24,
  authMode: 'auto', // 'auto' | 'manual'
  manualToken: '',
  showExtraModels: false,
  badgeEnabled: true,
  autoRefreshMinutes: 0, // 0 | 1 | 5 | 15
  sortBy: 'custom', // 'custom' | 'rate_desc' | 'rate_asc' | 'latency_asc' | 'name_asc'
  filterBy: 'all', // 'all' | 'available' | 'issue'
  autoCheckinOnVisit: true,
  checkinNotifyEnabled: true,
  agentrouterBaseUrl: DEFAULT_AGENTROUTER_BASE_URL,
  agentrouterAuthMode: 'auto', // 'auto' | 'token'
  agentrouterApiUser: '',
  agentrouterAccessToken: '',
  agentrouterAutoCheckin: true,
  agentrouterOauthProvider: 'auto', // 'auto' | 'github' | 'linuxdo' | 'none'
  agentrouterFilterBy: 'all', // 'all' | 'available' | 'issue'
  agentrouterSortBy: 'default', // 'default' | 'rate_desc' | 'rate_asc' | 'ttft_asc' | 'latency_asc' | 'name_asc'
};

export const STORAGE_KEYS = {
  CONFIG: 'anyrouter_config_v1',
  CACHE: 'anyrouter_metrics_cache_v1',
  SESSION_AUTH: 'anyrouter_session_auth_v1',
  CHECKIN_STATE: 'anyrouter_checkin_state_v1',
  AGENTROUTER_STATE: 'agentrouter_state_v1',
  AGENTROUTER_CACHE: 'agentrouter_model_status_cache_v1',
};

export const ALARM_NAME = 'anyrouter_auto_refresh';

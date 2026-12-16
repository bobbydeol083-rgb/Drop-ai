// Drop AI preset library admin — API client.
// Copyright by Dork Industry.

const getToken = () => sessionStorage.getItem('dropai-admin-token') || '';
const getKey = () => sessionStorage.getItem('dropai-admin-key') || ''; // legacy fallback

async function req(path, { method = 'GET', body, form } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers['x-admin-token'] = token;
  else headers['x-admin-key'] = getKey(); // legacy fallback
  const opts = { method, headers };
  if (form) {
    opts.body = form; // multipart — browser sets content-type
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

export const api = {
  key: getKey,
  setKey: (k) => sessionStorage.setItem('dropai-admin-key', k),
  clearKey: () => sessionStorage.removeItem('dropai-admin-key'),
  login: (username, password) => fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  }).then(async (r) => {
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'login failed');
    sessionStorage.setItem('dropai-admin-token', d.token);
    return d;
  }),
  logout: () => {
    const token = getToken();
    sessionStorage.removeItem('dropai-admin-token');
    sessionStorage.removeItem('dropai-admin-key');
    if (token) fetch('/api/admin/logout', { method: 'POST', headers: { 'x-admin-token': token } }).catch(() => {});
  },
  isLoggedIn: () => !!getToken() || !!getKey(),
  async checkKey() {
    await req('/api/admin/presets');
    return true;
  },
  overview: () => req('/api/admin/overview'),
  // presets
  listPresets: () => req('/api/admin/presets').then((d) => d.items),
  createPreset: (form) => req('/api/admin/presets', { method: 'POST', form }).then((d) => d.item),
  updatePreset: (id, body) => req(`/api/admin/presets/${id}`, { method: 'PUT', body }).then((d) => d.item),
  deletePreset: (id, hard) =>
    req(`/api/admin/presets/${id}${hard ? '?hard=1' : ''}`, { method: 'DELETE' }),
  addFiles: (id, form) => req(`/api/admin/presets/${id}/files`, { method: 'POST', form }).then((d) => d.item),
  removeFile: (id, relPath) =>
    req(`/api/admin/presets/${id}/files/${encodeURIComponent(relPath)}`, { method: 'DELETE' }).then((d) => d.item),
  // categories
  listCategories: () => req('/api/admin/categories').then((d) => d.items),
  createCategory: (body) => req('/api/admin/categories', { method: 'POST', body }).then((d) => d.item),
  updateCategory: (id, body) => req(`/api/admin/categories/${id}`, { method: 'PUT', body }).then((d) => d.item),
  deleteCategory: (id) => req(`/api/admin/categories/${id}`, { method: 'DELETE' }),
  // devices + IP blocks
  listDevices: () => req('/api/admin/devices').then((d) => d.items),
  updateDevice: (id, body) => req(`/api/admin/devices/${id}`, { method: 'PUT', body }).then((d) => d.item),
  listIpBlocks: () => req('/api/admin/ip-blocks').then((d) => d.items),
  createIpBlock: (body) => req('/api/admin/ip-blocks', { method: 'POST', body }).then((d) => d.item),
  deleteIpBlock: (id) => req(`/api/admin/ip-blocks/${id}`, { method: 'DELETE' }),
  listDownloads: (q) => req(`/api/admin/downloads${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((d) => d.items),
  // Phase E: banners (home page slider)
  listBanners: () => req('/api/admin/banners').then((d) => d.items),
  createBanner: (form) => req('/api/admin/banners', { method: 'POST', form }).then((d) => d.item),
  createBannerJson: (body) => req('/api/admin/banners', { method: 'POST', body }).then((d) => d.item),
  updateBanner: (id, body) => req(`/api/admin/banners/${id}`, { method: 'PUT', body }).then((d) => d.item),
  updateBannerForm: (id, form) => req(`/api/admin/banners/${id}`, { method: 'PUT', form }).then((d) => d.item),
  deleteBanner: (id) => req(`/api/admin/banners/${id}`, { method: 'DELETE' }),
  // Phase E: OTA versions
  listVersions: () => req('/api/admin/versions').then((d) => d.items),
  publishVersion: (body) => req('/api/admin/versions', { method: 'POST', body }).then((d) => d.item),
  deleteVersion: (id) => req(`/api/admin/versions/${id}`, { method: 'DELETE' }),
  // users + subscriptions
  listUsers: (q) => req(`/api/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((d) => d.items),
  updateUser: (id, body) => req(`/api/admin/users/${id}`, { method: 'PUT', body }).then((d) => d.item),
  listOrders: () => req('/api/admin/orders').then((d) => d.items),
  listPlans: () => req('/api/admin/plans').then((d) => d.items),
  createPlan: (body) => req('/api/admin/plans', { method: 'POST', body }).then((d) => d.item),
  updatePlan: (id, body) => req(`/api/admin/plans/${id}`, { method: 'PUT', body }).then((d) => d.item),
  getSettings: () => req('/api/admin/settings'),
  updateSetting: (key, value) => req('/api/admin/settings', { method: 'PUT', body: { key, value } }),
  saveSmtp: (body) => req('/api/admin/settings/smtp', { method: 'PUT', body }),
  testSmtp: () => req('/api/admin/settings/smtp/test', { method: 'POST', body: {} }),
  storageStatus: () => req('/api/admin/storage/status'),
  driveAccounts: () => req('/api/admin/storage/drive-accounts').then((d) => d.items),
  saveDriveAccounts: (accounts) => req('/api/admin/storage/drive-accounts', { method: 'PUT', body: { accounts } }).then((d) => d.items),
  cacheStats: () => req('/api/admin/storage/cache'),
  clearCache: () => req('/api/admin/storage/cache', { method: 'DELETE' }),
  // chat access review (review-gated LLM chat)
  listChatAccess: () => req('/api/admin/chat-access').then((d) => d.items),
  reviewChatAccess: (id, action) => req(`/api/admin/chat-access/${id}`, { method: 'POST', body: { action } }),
  // legacy (kept working, hidden from UI)
  listFilters: () => req('/api/admin/filters').then((d) => d.items),
  types: () => req('/api/presets/meta/types').then((d) => d.types),
};

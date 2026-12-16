// Drop AI — dynamic backend URL configuration.
// The backend URL can be changed without rebuilding the app.
// Priority: 1) userData/backend-config.json 2) DROP_AI_BACKEND_URL env 3) default
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_URL = 'https://mcpagent.cloud';

let cachedUrl = null;
let configDir = null;

export function setBackendConfigDir(dir) {
  configDir = dir;
  cachedUrl = null; // reset cache
}

export function getBackendUrl() {
  if (cachedUrl) return cachedUrl;

  // 1. Check userData config file
  if (configDir) {
    try {
      const configPath = path.join(configDir, 'backend-config.json');
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (config.backendUrl && typeof config.backendUrl === 'string') {
          cachedUrl = config.backendUrl.replace(/\/$/, ''); // remove trailing slash
          return cachedUrl;
        }
      }
    } catch {
      // ignore, fall through
    }
  }

  // 2. Check environment variable
  if (process.env.DROP_AI_BACKEND_URL) {
    cachedUrl = process.env.DROP_AI_BACKEND_URL.replace(/\/$/, '');
    return cachedUrl;
  }
  if (process.env.DROP_AI_LIBRARY_URL) {
    cachedUrl = process.env.DROP_AI_LIBRARY_URL.replace(/\/$/, '');
    return cachedUrl;
  }

  // 3. Default
  cachedUrl = DEFAULT_URL;
  return cachedUrl;
}

export function setBackendUrl(url) {
  if (!configDir) throw new Error('Config dir not set');
  const cleanUrl = String(url).trim().replace(/\/$/, '');
  if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
    throw new Error('URL must start with http:// or https://');
  }
  const configPath = path.join(configDir, 'backend-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ backendUrl: cleanUrl }, null, 2));
  cachedUrl = cleanUrl;
  return cleanUrl;
}

export function resetBackendUrl() {
  cachedUrl = null;
}

import { existsSync } from 'node:fs';

// CI uses its installed Playwright Chromium; local Windows can reuse Chrome.
export function browserLaunchOptions() {
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const executablePath = process.env.TANGRAM_BROWSER_EXECUTABLE ||
    (process.platform === 'win32' && !process.env.CI && existsSync(chrome) ? chrome : undefined);
  return { headless: true, ...(executablePath ? { executablePath } : {}) };
}

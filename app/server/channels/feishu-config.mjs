import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

export const hashCode = value => createHash('sha256').update(String(value)).digest('hex');

export function loadFeishuConfig(path) {
  if (!existsSync(path)) return null;
  let config;
  try { config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('飞书配置无法读取，请重新运行配置向导；原文件已保留'); }
  if (config.enabled === false) return null;
  if (!/^cli_[a-zA-Z0-9_-]+$/.test(config.appId || '') || typeof config.appSecret !== 'string' || !config.appSecret.trim() || /[\r\n]/.test(config.appSecret)) {
    throw new Error('飞书应用凭证尚未填写完整，请运行配置向导');
  }
  const allowedOpenIds = Array.isArray(config.allowedOpenIds) ? config.allowedOpenIds : [];
  if (!allowedOpenIds.every(id => typeof id === 'string' && /^ou_[a-zA-Z0-9_-]+$/.test(id))) throw new Error('飞书允许用户配置无效');
  if (!allowedOpenIds.length && !/^[a-f0-9]{64}$/.test(config.pairingHash || '')) throw new Error('飞书需要配置允许用户或首次绑定码');
  return {...config, allowedOpenIds};
}

export function newPairing() {
  const code = randomBytes(6).toString('hex');
  return { code, pairingHash: hashCode(code), pairingExpiresAt: Date.now() + 30 * 60 * 1000 };
}

export function matchesPairing(config, text, now = Date.now()) {
  const match = /^绑定\s+([a-f0-9]{12})$/i.exec(String(text).trim());
  if (!match || !config.pairingHash || !(config.pairingExpiresAt > now)) return false;
  return timingSafeEqual(Buffer.from(hashCode(match[1].toLowerCase()), 'hex'), Buffer.from(config.pairingHash, 'hex'));
}

export function saveFeishuConfig(path, config) {
  mkdirSync(dirname(path), { recursive:true });
  const tmp = path + '.' + randomBytes(6).toString('hex') + '.tmp';
  writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', {mode:0o600, flush:true});
  renameSync(tmp, path);
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

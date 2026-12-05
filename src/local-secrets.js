import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function localSecrets(userData) {
  const directory = join(userData, 'credentials-v1');
  const keyFile = join(directory, 'master.key');

  function file(id) {
    if (!/^(openai|anthropic|compatible|worker|inbox-(?:wechat|qq)|(?:mcp|model)-[a-f0-9-]{36})$/.test(id)) throw new Error('密钥标识无效');
    return join(directory, id);
  }

  function encryptionKey() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!existsSync(keyFile)) {
      writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true });
    }
    return readFileSync(keyFile);
  }

  return {
    hasSecret: id => existsSync(file(id)),
    readSecret(id) {
      const target = file(id);
      if (!existsSync(target)) return '';
      try {
        const bytes = readFileSync(target);
        const decipher = createDecipheriv('aes-256-gcm', readFileSync(keyFile), bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(id));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('无法读取本地凭据，请在设置中重新填写');
      }
    },
    writeSecret(id, value) {
      const target = file(id);
      if (!value) {
        rmSync(target, { force: true });
        return;
      }
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey(), nonce);
      cipher.setAAD(Buffer.from(id));
      const content = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const tmp = target + '.' + randomUUID();
      try {
        writeFileSync(tmp, Buffer.concat([nonce, cipher.getAuthTag(), content]), { flag: 'wx', mode: 0o600, flush: true });
        renameSync(tmp, target);
      } finally {
        rmSync(tmp, { force: true });
      }
    },
  };
}

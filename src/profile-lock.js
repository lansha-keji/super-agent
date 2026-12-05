import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';

// Electron's instance lock can be scoped differently across installed copies.
// Hold a separate OS-backed lock on the directory that stores the chat and inbox.
export function lockProfile(directory) {
  mkdirSync(directory,{recursive:true});
  const db=new DatabaseSync(join(directory,'instance.sqlite'));
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) {
    db.close();
    if (error.errcode===5) throw Error('另一个 Super Agent 正在使用这份会话记录，请先退出已打开的版本。');
    throw error;
  }
  return db;
}

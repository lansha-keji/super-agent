// Stage the standalone interpreter at build time. App launches are entirely offline.
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';

const version='3.13.14', release='20260718';
const digest='06469835e1b0f73bcdb6c498a1d60ce579cc43a980754490a6f1e30062f43850';
const cache=resolve('output/.runtime-cache');
const archive=join(cache,'python-'+version+'-arm64.tar.gz');
const url='https://releases.astral.sh/github/python-build-standalone/releases/download/'+release+
  '/cpython-'+version+'%2B'+release+'-aarch64-apple-darwin-install_only_stripped.tar.gz';
const destination=process.argv[2];
if (!destination || !existsSync(join(destination,'app.asar'))) throw Error('需要已打包的 Apple Silicon 应用 Resources 目录');
const valid=file=>existsSync(file) && createHash('sha256').update(readFileSync(file)).digest('hex')===digest;
mkdirSync(cache,{recursive:true});
if (!valid(archive)) {
  const part=archive+'.'+randomUUID();
  try {
    execFileSync('/usr/bin/curl',['--fail','--location','--silent','--show-error','--retry','2','--max-time','180','-o',part,url],{stdio:'inherit'});
    if (!valid(part)) throw Error('Python 运行时校验失败');
    renameSync(part,archive);
  } finally { rmSync(part,{force:true}); }
}
execFileSync('/usr/bin/tar',['-xzf',archive,'-C',destination]);
writeFileSync(join(destination,'python/lib/python3.13/EXTERNALLY-MANAGED'),
  '[externally-managed]\nError=Create a virtual environment for server-specific dependencies.\n');
execFileSync(join(resolve(destination),'python/bin/python3'),['-IB','-c','import json, ssl, sqlite3; assert sqlite3.sqlite_version']);

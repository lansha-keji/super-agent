import {copyFileSync} from 'node:fs';
import {codexBinary} from '../src/codex-exec.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
if (process.platform === 'darwin') {
  const dir = fileURLToPath(new URL('.',import.meta.url));
  copyFileSync(codexBinary(),dir+'codex');
  const arch = process.arch === 'x64' ? 'x86_64' : 'arm64';
  execFileSync('xcrun',['swiftc','-parse-as-library','-O','-target',arch+'-apple-macos14.0',dir+'ChatWindowReader.swift',dir+'DesktopActions.swift','-o',dir+'chat-window-reader'],{stdio:'inherit'});
}

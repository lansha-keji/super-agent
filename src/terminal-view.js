import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

export function terminalView(host, input, resize) {
  const term = new Terminal({ cursorBlink: true, fontFamily: 'Menlo, monospace', fontSize: 13, scrollback: 5000,
    theme: { background: '#191a1b', foreground: '#ededeb' } });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  term.onData(input);
  term.onResize(resize);
  const observer = new ResizeObserver(() => { if (host.clientWidth && host.clientHeight) fit.fit(); });
  observer.observe(host);
  return { write: text => term.write(text), focus: () => term.focus(), dispose() { observer.disconnect(); term.dispose(); } };
}

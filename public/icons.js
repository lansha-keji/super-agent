const paths = {
  routes:'<path d="M3 5h7l7 7-7 7H3l7-7z" fill="currentColor" stroke="none"/><path d="m14 5 7 7-7 7" stroke-width="3"/>',
  pin:'<path d="m8 4 9 0-2 5 3 4v2H6v-2l3-4zM12 15v6"/>',
  pulse:'<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  inbox: '<path d="m3 14 3-9h12l3 9v5H3z M3 14h5l2 3h4l2-3h5"/>',
  mcp: '<path d="m3 13 9-9a3 3 0 0 1 4 4l-8 8a1.4 1.4 0 0 1-2-2l8-8m2 2 1-1a3 3 0 0 1 4 4l-9 9 2 2"/>',
  fork: '<path d="M3 12h6l8-8m-5 0h5v5m-6 4 6 6m-5 0h5v-5"/>',
  feedback: '<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-4l-3 3-3-3H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5h8m-8 4h4"/>',
  'new-chat': '<path d="M12 3a9 9 0 1 0 0 18h8v-7a9 9 0 0 0-8-11Zm0 6v6m-3-3h6"/>',
  companion: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="10" r="3"/><path d="M6 19a6 6 0 0 1 12 0"/>',
  trash: '<path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14m-9 4v6m4-6v6"/>',
  gauge: '<path d="M5 18a9 9 0 1 1 14 0m-7-6 6-6"/><circle cx="12" cy="12" r="2"/>',
  'chevron-right': '<path d="m9 5 7 7-7 7"/>',
  globe: '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
  hand: '<path d="M7 13V7a1.5 1.5 0 0 1 3 0v5-8a1.5 1.5 0 0 1 3 0v8-7a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v6c0 5-2 7-6 7-2 0-4-1-5-3l-4-6a1.5 1.5 0 0 1 2-2l2 3"/>',
  'right-panel': '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M16 4v16"/>',
  expand: '<path d="M14 4h6v6M4 14v6h6"/>',
  copy: '<rect x="3" y="8" width="14" height="12" rx="3"/><path d="M8 8V6a2 2 0 0 1 2-2h3l2 2h4a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2"/>',
  'file-search': '<path d="M12 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v2m-5-7v5h5"/><circle cx="16" cy="15" r="3.5"/><path d="m19 18 3 3"/>',
  vscode: '<path fill="#178aca" stroke="none" d="m17 2 5 2v16l-5 2-10-8-4 3-2-1 4-5-4-4 2-1 4 3zm0 5-7 5 7 5z"/>',
  cloud: '<path d="M7 18a4 4 0 1 1 .8-7.9 5 5 0 0 1 9.7 1.4 3.3 3.3 0 0 1-.6 6.5H7Z"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  team: '<circle cx="9" cy="8" r="3"/><path d="M3 19v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M16 5a3 3 0 0 1 0 6m5 8v-2a4 4 0 0 0-3-4"/>',
  sidebar: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14"/>',
  edit: '<rect x="4" y="4" width="15" height="15" rx="2"/><path d="m12 12 7-7 2 2-7 7-3 1z" fill="var(--icon-background,none)"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
  'folder-plus': '<path d="M3 18V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M12 10v6 M9 13h6"/>',
  folder: '<path d="M3 18V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9m-9 4h4"/>',
  settings: '<path d="M5 4v16m7-16v16m7-16v16"/><circle cx="5" cy="9" r="2" fill="var(--icon-background)"/><circle cx="12" cy="15" r="2" fill="var(--icon-background)"/><circle cx="19" cy="9" r="2" fill="var(--icon-background)"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  diff: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h5m-2.5-2.5v5M11 15h5"/>',
  browser: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18m-14-3h.01M10 6h.01"/>',
  back: '<path d="m14 5-7 7 7 7M7 12h14"/>',
  forward: '<path d="m10 5 7 7-7 7m7-7H3"/>',
  terminal: '<path d="m5 7 5 5-5 5m8 0h6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-left': '<path d="m15 6-6 6 6 6"/>',
  'arrow-up-right': '<path d="M7 17 17 7M8 7h9v9"/>',
  'arrow-up': '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  shield: '<path d="M12 21c4-2 7-5 7-10V6l-7-3-7 3v5c0 5 3 8 7 10Z"/><path d="m9 12 2 2 4-4"/>',
  square: '<rect x="7" y="7" width="10" height="10" rx="1" fill="currentColor"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  refresh: '<path d="M19 9a7 7 0 1 0 0 6m0-10v4h-4"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>',
  sparkle: '<path d="m12 3 1.8 6.2L20 11l-6.2 1.8L12 19l-1.8-6.2L4 11l6.2-1.8L12 3Z"/><path d="m19 14 .9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9L19 14Z"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  chat: '<path d="M4 6h16v11h-9l-4 3v-3H4z"/>',
};

export function contextRing(percent) {
  const fill = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="9" opacity=".25"/>' +
    '<circle cx="12" cy="12" r="9" pathLength="100" transform="rotate(-90 12 12)" stroke-dasharray="' + fill + ' 100"/></svg>';
}

export function icon(name) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (paths[name] ?? '') + '</svg>';
}

export function installIcons(root = document) {
  for (const element of root.querySelectorAll('[data-icon]')) {
    if (!element.firstElementChild?.matches('svg')) element.insertAdjacentHTML('afterbegin', icon(element.dataset.icon));
  }
}

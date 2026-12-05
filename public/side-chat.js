import { icon } from './icons.js';

export function sideChats({ $, node, button, dock, rpc, project, ensureProject, parent, selection, modelIssue, renderItem, esc, errorText }) {
  const chats = new Map();
  const counts = new Map();

  async function open(existing,openOriginal) {
    if (!existing && !project() && !(await ensureProject())) return;
    if (existing && chats.has(existing.id)) return chats.get(existing.id).show();
    const projectId = existing?.projectId ?? project().id, parentId = parent(), modelSelection = selection();
    const root = node('section', 'side-chat'), log = node('div', 'side-transcript');
    const compose = node('form', 'side-compose'), input = node('textarea'), error = node('div', 'turn-error');
    const heading = node('h3', 'side-empty', openOriginal ? '暂无消息' : '侧边聊天');
    input.placeholder = '在侧边聊天中提问';
    input.setAttribute('aria-label', input.placeholder);
    input.rows = 2;
    const send = button('', submit, 'send');
    send.innerHTML = icon('arrow-up');
    send.setAttribute('aria-label', '发送侧边消息');
    const stop = button('', () => rpc('turn/interrupt', { id: thread.id }), 'send');
    stop.innerHTML = icon('square');
    stop.setAttribute('aria-label', '停止侧边聊天');
    compose.append(input, send, stop);
    if (openOriginal) {
      const titlebar=node('div','diff-heading');
      titlebar.append(node('strong','',existing.title),button('打开原会话',openOriginal,'subtle'));
      root.append(titlebar,log);
    } else root.append(log,error,compose);
    let thread = existing, pending = false, closed = false, frame;
    const key = existing?.id ?? crypto.randomUUID();
    const number = (counts.get(parentId) ?? 0) + 1;
    if (!existing) counts.set(parentId, number);
    const title = existing?.title ?? (number === 1 ? '侧边聊天' : '侧边聊天 ' + number);
    const busy = () => thread?.turns.at(-1)?.status === 'running';
    function controls() {
      send.hidden = !!busy();
      stop.hidden = !busy();
      send.disabled = pending || !input.value.trim() || thread?.archived;
    }
    function draw() {
      const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 64;
      const fragment = document.createDocumentFragment();
      for (const turn of thread?.turns ?? []) {
        for (const item of turn.items) {
          const row = renderItem(item, turn, thread.id);
          if (row) { if(item.type==='user') row.dataset.turn=turn.id; fragment.append(row); }
        }
        if (turn.error) fragment.append(node('p', 'turn-error', turn.error));
      }
      log.replaceChildren(fragment.childNodes.length ? fragment : heading);
      if (stick) log.scrollTop = log.scrollHeight;
      controls();
    }
    async function submit() {
      if (closed || pending || busy() || !input.value.trim()) return;
      const text = input.value.trim();
      pending = true;
      controls();
      try {
        error.textContent = '';
        if (!thread) {
          const issue = modelIssue(modelSelection);
          if (issue) throw new Error(issue);
          thread = await rpc('thread/start', { projectId, parentId, modelSelection, sideChat: true });
          if (closed) return;
          chats.set(thread.id, chat);
        }
        await rpc('turn/start', { id: thread.id, text, team: false });
        input.value = '';
      } catch (e) { error.textContent = errorText(e); }
      finally { pending = false; controls(); }
    }
    input.oninput = controls;
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        void submit();
      }
    };
    compose.onsubmit = e => { e.preventDefault(); void submit(); };
    const chat = {
      show: () => dock.open('side', key, title, () => {
        $('#side-panel').replaceChildren(root);
        draw();
        input.focus();
      }, () => {
        closed = true;
        cancelAnimationFrame(frame);
        if (thread) chats.delete(thread.id);
        if (!openOriginal && (busy() || (pending && thread))) void esc(() => rpc('turn/interrupt', { id: thread.id }))();
      }),
      event(method, p) {
        if (method === 'turn/started') {
          if (!thread.turns.some(t => t.id === p.turn.id)) thread.turns.push(p.turn);
        } else {
          const turn = thread.turns.find(t => t.id === p.turnId);
          if (!turn) return;
          if (method === 'turn/completed') Object.assign(turn, { status: p.status, error: p.error });
          else if (method === 'item/removed') turn.items=turn.items.filter(item=>item.id!==p.id);
          else if (method === 'item/updated') {
            const idx = turn.items.findIndex(i => i.id === p.item.id);
            if (idx < 0) turn.items.push(p.item);
            else turn.items[idx] = p.item;
          } else if (method === 'item/textDelta') {
            const item = turn.items.find(i => i.id === p.id);
            if (item) item.text += p.delta;
          } else return;
        }
        if (!frame) frame = requestAnimationFrame(() => { frame = null; if (root.isConnected) draw(); });
      },
    };
    if (thread) chats.set(thread.id, chat);
    return chat.show();
  }
  return { open, event: (method, params) => chats.get(params?.threadId)?.event(method, params) };
}

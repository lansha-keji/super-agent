import { createHmac, timingSafeEqual } from 'node:crypto';

export function githubEvent(headers, bytes, secret, projectId) {
  if (!secret || !projectId) throw Error('未配置 GitHub 事件入口');
  const signature = Buffer.from(headers['x-hub-signature-256'] || '');
  const expected = Buffer.from('sha256=' + createHmac('sha256',secret).update(bytes).digest('hex'));
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw Error('GitHub 签名无效');
  const kind = headers['x-github-event'];
  const p = JSON.parse(bytes.toString('utf8'));
  if (kind==='ping' || !['issues','issue_comment','pull_request_review_comment'].includes(kind)) return null;
  if (!['opened','created','edited','reopened'].includes(p.action) || p.sender?.type==='Bot') return null;
  const issue=p.issue || p.pull_request;
  const subject=p.comment?.body ?? [issue?.title,issue?.body].filter(Boolean).join('\n');
  return {projectId, id:headers['x-github-delivery'], source:'github', type:'message',
    topic:[p.repository?.full_name,issue?.number].join('#'), text:String(subject||'').slice(0,6000)};
}

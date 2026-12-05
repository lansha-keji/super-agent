import {internalUpdate,finalGoalReport} from '../public/assignment-updates.js';
import {randomUUID} from 'node:crypto';

// Reports may still be waiting to be appended to a busy coordinator's chat.
export function dispatchedResult(thread, turnId, delivered=[]) {
  if (!thread) return;
  const beats=thread.heartbeats ?? [];
  const reminders=beats.filter(b=>b.sourceTurnId===turnId && b.state!=='cancelled');
  const reports=[...thread.turns,...(thread.backgroundReviews??[]).flatMap(r=>r.turns.filter(t=>t.assignmentReport))];
  const source=thread.turns.find(t=>t.id===turnId);
  const phase=source?.goalReview?.phase;
  const final=['passed','blocked'].includes(phase) && reports.findLast(t=>finalGoalReport(t,turnId) && t.id.startsWith('goal-'+turnId+'-'+phase+'-') && t.assignmentReport?.dispatchTurnId===turnId);
  const visible=t=>t.reminderSource===turnId || !source?.goalReview ||
    (final ? t.id===final.id : !finalGoalReport(t,turnId) && !internalUpdate(t));
  const report=reports.find(t=>!t.internalReport && visible(t) && !delivered.includes(t.id) && t.status==='completed' &&
    (t.reminderSource===turnId || t.heartbeatDispatch===turnId || t.assignmentReport?.dispatchTurnId===turnId) &&
    t.items.some(i=>i.type==='assistant' && i.text?.trim()));
  if (report) {
    const text=report.items.findLast(i=>i.type==='assistant' && i.text?.trim()).text;
    return {text:[report.assignmentReport?.label,text].filter(Boolean).join('\n'),reportId:report.id};
  }
  const pending=reminders.some(b=>b.state==='pending' || b.reviewId && !thread.turns.some(t=>t.id===b.reviewId));
  if (!beats.some(b=>b.dispatchTurnId===turnId && b.dispatchKey)) return pending?{pending:true}:undefined;
  if (!['passed','blocked'].includes(phase)) return {pending:true};
  const prefix='goal-'+turnId+'-'+phase+'-';
  if (!reports.some(r=>r.id.startsWith(prefix) && r.assignmentReport?.dispatchTurnId===turnId)) return {pending:true};
  return pending?{pending:true}:undefined;
}

// The inbox commits the gateway cursor and this receipt in one transaction.
export class QQDialog {
  constructor(db,{lookup,start,dispatch,reply,notify,cancelPending}) {
    Object.assign(this,{db,lookup,start,dispatch,reply,notify,cancelPending});
    db.exec(`CREATE TABLE IF NOT EXISTS qq_dialog(
      account TEXT, msg TEXT, turnId TEXT UNIQUE, target TEXT, prompt TEXT, phase TEXT,
      error TEXT, PRIMARY KEY(account,msg));
      CREATE TABLE IF NOT EXISTS qq_report_sent(turnId TEXT,reportId TEXT,PRIMARY KEY(turnId,reportId));
      CREATE INDEX IF NOT EXISTS qq_dialog_active ON qq_dialog(phase);
      UPDATE qq_dialog SET phase='unknown',error='发送时应用退出，平台接收状态待核对' WHERE phase='sending';`);
    if (!db.prepare('PRAGMA table_info(qq_dialog)').all().some(c=>c.name==='seq')) {
      db.exec("ALTER TABLE qq_dialog ADD COLUMN seq INTEGER NOT NULL DEFAULT 0; UPDATE qq_dialog SET seq=1 WHERE phase='watching'");
    }
    db.exec('CREATE TABLE IF NOT EXISTS qq_report_errors(turnId TEXT,reportId TEXT,error TEXT,PRIMARY KEY(turnId,reportId))');
    db.exec('CREATE TABLE IF NOT EXISTS qq_report_recovered(turnId TEXT PRIMARY KEY)');
    this.recoverOld=true;
  }
  enqueue(account,m) {
    this.db.prepare("INSERT OR IGNORE INTO qq_dialog(account,msg,turnId,target,prompt,phase,error) VALUES(?,?,?,?,?,'queued',NULL)")
      .run(account,m.id,randomUUID(),m.reply.to,m.text);
  }
  recent() {
    return this.db.prepare('SELECT turnId,phase,error FROM qq_dialog ORDER BY rowid DESC LIMIT 5').all();
  }
  disconnect() {
    this.controller?.abort();
    for (const {turnId} of this.db.prepare("SELECT turnId FROM qq_dialog WHERE phase IN ('queued','running')").all()) this.cancelPending?.(turnId);
    this.db.prepare("UPDATE qq_dialog SET phase='cancelled',prompt=NULL,target=NULL WHERE phase IN ('queued','running','watching','sending')").run();
  }
  async tick() {
    if (this.closed || this.controller) return;
    const controller=this.controller=new AbortController();
    try {
      if (this.recoverOld) {
        // Recover subscriptions, never resubmit the original project command.
        for (const row of this.db.prepare("SELECT turnId FROM qq_dialog WHERE phase='failed' AND target IS NOT NULL AND turnId NOT IN (SELECT turnId FROM qq_report_recovered) AND turnId NOT IN (SELECT turnId FROM qq_report_errors)").all()) {
          const source=this.lookup(row.turnId);
          if (source?.goalReview && (source.goalReview.phase==='waiting' || Date.now()-source.startedAt<86400000) && this.dispatch?.(row.turnId)) {
            this.db.prepare("UPDATE qq_dialog SET phase='watching' WHERE turnId=?").run(row.turnId);
            this.db.prepare('INSERT OR IGNORE INTO qq_report_recovered VALUES(?)').run(row.turnId);
          }
        }
        this.recoverOld=false;
      }
      for (const row of this.db.prepare("SELECT * FROM qq_dialog WHERE phase='watching' ORDER BY rowid").all()) {
        const seen=this.db.prepare('SELECT reportId FROM qq_report_sent WHERE turnId=? UNION SELECT reportId FROM qq_report_errors WHERE turnId=?').all(row.turnId,row.turnId).map(r=>r.reportId);
        const result=this.dispatch(row.turnId,seen);
        if (!result) {
          const failure=this.db.prepare('SELECT error FROM qq_report_errors WHERE turnId=? ORDER BY rowid DESC LIMIT 1').get(row.turnId);
          this.update(row,failure?'failed':'sent',failure?.error);
          continue;
        }
        if (result?.text) {
          await this.send(row,result.text,2,result.reportId?'watching':'sent',controller.signal,result.reportId);
          return;
        }
      }
      // Register incoming messages in the same persistent command queue as the desktop.
      for (const row of this.db.prepare("SELECT * FROM qq_dialog WHERE phase='queued' ORDER BY rowid").all()) {
        if (!this.lookup(row.turnId)) {
          try {
            if (!this.start(row.prompt,row.turnId)) break;
          } catch (error) {
            this.notify('QQ 指令提交失败 · '+error.message);
            await this.send(row,'指令提交失败 · '+error.message,1,'sent',controller.signal);
            return;
          }
        }
        this.update(row,'running');
      }
      for (const row of this.db.prepare("SELECT * FROM qq_dialog WHERE phase='running' ORDER BY rowid").all()) {
        const turn=this.lookup(row.turnId);
        if (!turn || ['running','queued','blocked'].includes(turn.status)) continue;
        const answer=turn.items?.findLast(i=>i.type==='assistant' && i.status!=='running' && i.text?.trim())?.text;
        if (turn.status==='completed' && !answer) continue;
        const text=[answer,turn.error || ({cancelled:'指令已取消',interrupted:'任务已停止',failed:'任务执行失败'})[turn.status]].filter(Boolean).join('\n\n');
        if (!text) continue;
        const followup=['completed','failed'].includes(turn.status) && this.dispatch?.(row.turnId);
        if (followup && turn.dispatchHandoff) { this.update(row,'watching'); continue; }
        await this.send(row,text,1,followup?'watching':'sent',controller.signal);
        return;
      }
    } catch (error) {
      if (!this.closed && !controller.signal.aborted) this.notify('QQ 对话处理异常 · '+error.message);
    } finally { this.controller=null; }
  }
  update(row,phase,error=null) {
    this.db.prepare('UPDATE qq_dialog SET phase=?,error=?,prompt=NULL WHERE turnId=?').run(phase,error,row.turnId);
  }
  async send(row,content,seq,next,signal,reportId) {
    const claimed=this.db.prepare("UPDATE qq_dialog SET phase='sending',prompt=NULL WHERE turnId=? AND phase=?").run(row.turnId,row.phase);
    if (!claimed.changes) return;
    try {
      // QQ text messages cannot navigate a desktop-only task link. Preserve its label.
      const text=content.replace(/\[([^\]\n]+)\]\(#work\/[\w-]+\/[\w-]+\)/g,'$1（Mac 任务记录）');
      const chars=Array.from(text);
      let sequence=Math.max(seq,row.seq+1);
      for (let offset=0;offset<chars.length;offset+=1800) {
        const part=chars.slice(offset,offset+1800).join('');
        this.db.prepare('UPDATE qq_dialog SET seq=? WHERE turnId=?').run(sequence,row.turnId);
        await this.reply('qq',row.account,{to:row.target,messageId:row.msg,group:false,ownerOnly:true,proactive:!!reportId && (sequence>4 || Date.now()-(this.lookup(row.turnId)?.startedAt??Date.now())>=3600000),seq:sequence},part,row.turnId,signal);
        signal.throwIfAborted();
        sequence++;
      }
      if (reportId) this.db.prepare('INSERT OR IGNORE INTO qq_report_sent VALUES(?,?)').run(row.turnId,reportId);
      this.update(row,next);
    } catch (error) {
      if (!this.closed && !signal.aborted) {
        const reason=String(error.message).slice(0,350);
        if (next==='watching') {
          this.db.prepare('INSERT OR REPLACE INTO qq_report_errors VALUES(?,?,?)').run(row.turnId,reportId??'foreground',reason);
          this.update(row,'watching',reason);
        } else this.update(row,'failed',reason);
        this.notify('QQ 回复未确认 · '+error.message);
      }
    }
  }
  close() { this.closed=true;this.controller?.abort(); }
}

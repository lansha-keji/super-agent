// Uses the inbox database so classification and the repair receipt commit together.
export class FeedbackRepairs {
  constructor(db,{route,receipt,reply,notify}) {
    Object.assign(this,{db,route,receipt,reply,notify});
    db.exec(`CREATE TABLE IF NOT EXISTS feedback(
      id INTEGER PRIMARY KEY, channel TEXT, account TEXT, project TEXT, summary TEXT, target TEXT,
      eventKey TEXT, phase TEXT DEFAULT 'queued', outcome TEXT, draft TEXT, error TEXT, due INTEGER DEFAULT 0);
      UPDATE feedback SET phase='manual',error='上次退出时正在发送，平台接收状态待核对' WHERE phase='sending';`);
  }
  enqueue(id,row,summary) {
    this.db.prepare('INSERT INTO feedback(id,channel,account,project,summary,target) VALUES(?,?,?,?,?,?)')
      .run(id,row.channel,row.account,row.project,summary,row.target);
  }
  list() {
    return this.db.prepare('SELECT id,channel,summary,phase,outcome,draft,error FROM feedback ORDER BY id DESC LIMIT 20').all();
  }
  disconnect(channel) {
    this.db.prepare("UPDATE feedback SET target=NULL WHERE channel=?").run(channel);
  }
  async tick() {
    if (this.busy || this.closed) return;
    const row=this.db.prepare("SELECT * FROM feedback WHERE phase IN ('queued','working','ready') AND due<=? ORDER BY due,id LIMIT 1").get(Date.now());
    if (!row) return;
    const controller=this.busy=new AbortController();
    try {
      if (row.phase==='queued') {
        const key=await this.route({id:String(row.id),projectId:row.project,source:'inbox-'+row.channel,summary:row.summary});
        if (!this.closed) this.db.prepare("UPDATE feedback SET phase='working',eventKey=? WHERE id=?").run(key,row.id);
      } else if (row.phase==='working') {
        const r=this.receipt(row.eventKey);
        if (!['completed','failed','inconclusive','dismissed'].includes(r.state)) {
          this.db.prepare('UPDATE feedback SET due=? WHERE id=?').run(Date.now()+2000,row.id);
          return;
        }
        const fixed=r.state==='completed' && r.applied;
        const draft='关于你反馈的问题（反馈单 '+row.id+'），'+(fixed?'已修复项目代码并复查。线上恢复情况仍待确认。':
          r.state==='dismissed'?'已核查，现有项目记录未能证实该故障。如仍有问题，请补充出错页面和发生时间。':'已核查，目前还不能确认修复。请补充出错页面、发生时间或复现步骤。');
        const outcome=(fixed?'已修复本机项目':'待核实')+' · '+(r.error||r.result||r.state);
        this.db.prepare('UPDATE feedback SET phase=?,outcome=?,draft=?,error=NULL WHERE id=?').run(row.target?'ready':'manual',outcome,draft,row.id);
        this.notify(row.channel,'反馈单 '+row.id+' · '+outcome);
      } else {
        if (!row.target) { this.db.prepare("UPDATE feedback SET phase='manual' WHERE id=?").run(row.id); return; }
        this.db.prepare("UPDATE feedback SET phase='sending' WHERE id=?").run(row.id);
        await this.reply(row.channel,row.account,JSON.parse(row.target),row.draft,String(row.id),controller.signal);
        controller.signal.throwIfAborted();
        this.db.prepare("UPDATE feedback SET phase='sent',target=NULL WHERE id=?").run(row.id);
      }
    } catch (error) {
      if (this.closed) return;
      this.db.prepare("UPDATE feedback SET phase='manual',target=NULL,error=? WHERE id=?").run(String(error.message).slice(0,280),row.id);
      this.notify(row.channel,'反馈单 '+row.id+' 需要处理 · '+error.message);
    } finally { this.busy=null; }
  }
  close() { this.closed=true; this.busy?.abort(); }
}

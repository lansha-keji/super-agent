import { openEventStore } from './event-store.js';
import {eventHost} from './event-host.js';

export function hostedEvents(directory,config,filterConfig) {
  const store=openEventStore(directory);
  const host=eventHost({...store,directory,config:()=>config,filterConfig:()=>filterConfig});
  return {stop:()=>host.router.stop().finally(store.close), async request(path,method,body){
    if(path==='/events/projects'&&method==='GET') return host.projects();
    if(path==='/events/projects'&&method==='POST') return host.register(body);
    if(path==='/events'&&method==='POST')return host.router.ingest(body);
    if(path==='/events/report'&&method==='POST')return host.router.report(body);
    if(path.startsWith('/events/receipts/')&&method==='GET')return host.router.receipt(path.slice('/events/receipts/'.length));
    if(path.startsWith('/events/batches/')&&method==='GET')return host.detail(path.slice('/events/batches/'.length));
    throw Error('未知的事件接口');
  }};
}

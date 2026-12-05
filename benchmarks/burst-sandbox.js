// Production RPC and the selected model, with project and conversation data in a fresh directory.
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.js';
import {createService} from '../src/service.js';
import {ModelSettings} from '../src/model-settings.js';
import {localSecrets} from '../src/local-secrets.js';

export function burstSandbox(prefix) {
  const directory=realpathSync(mkdtempSync(join(tmpdir(),prefix)));
  const roots=join(directory,'projects'),stateDir=join(directory,'state');
  const data=join(homedir(),'Library/Application Support/Super Agent');
  const {modelSettings}=JSON.parse(readFileSync(join(data,'state.json'),'utf8'));
  const config=new ModelSettings({state:{modelSettings}},localSecrets(data)).config();
  const profile=modelSettings.profiles.find(p=>p.id===config.profileId);
  const store=new Store(stateDir);
  store.state.modelSettings={profiles:[profile],defaultSelection:{profileId:profile.id,model:config.model}};
  store.save();
  let selected;
  const app=createService({directory:stateDir,chooseFolder:()=>selected,emit(){},
    readSecret:id=>id===profile.secretId?config.key:'',writeSecret(){throw Error('read-only');}});
  async function addProject(name,files={}){
    selected=join(roots,name);
    mkdirSync(selected,{recursive:true});
    for(const [file,data] of Object.entries(files))writeFileSync(join(selected,file),data);
    const project=await app.request('project/add');
    return app.request('thread/start',{projectId:project.id});
  }
  return {directory,roots,config,app,addProject};
}

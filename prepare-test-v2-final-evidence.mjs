#!/usr/bin/env node
// Local evidence preparation only. No remote writes, deployment or deletion.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
const sha=b=>createHash('sha256').update(b).digest('hex');
const digest=o=>sha(JSON.stringify(o));
const json=async p=>JSON.parse(await fs.readFile(p,'utf8'));
const exists=async p=>{try{await fs.access(p);return true;}catch{return false;}};
const originalRun='20261214T191924Z_inactive_history_plan';
const originalDigest='c2cc6525eec05f7c14ce8e563476ba54ef29975994113749fd215ccba06473bc';
const originalR2Sha='aefc991e3ffe8de97131f67ed45ddd3e691c704b4820f74e4346c3e3f5cf8594';
const supplementarySha='bdcdf430b3656b0026ce741068cfe5ff1cb79466dc9d3e075d285e8b691e5560';
const repo=await fs.realpath(process.cwd());
const origin=execFileSync('git',['config','--get','remote.origin.url'],{cwd:repo,encoding:'utf8'}).trim();
check(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)TEST-uk-aq\/uk-aq-ops(?:\.git)?\/?$/i.test(origin),'Run from TEST Ops, with the TEST GitHub origin.');
const work=await fs.realpath(path.join(repo,'logs','TEST-v2-retirement-20261213-220801'));
const supplemental=path.join(work,'evidence','reviewed-admission-supplementary.json');
const supplementalBytes=await fs.readFile(supplemental);
check(sha(supplementalBytes)===supplementarySha,'Supplementary admission SHA-256 differs from the reviewed file.');
const evidence=JSON.parse(supplementalBytes);
const candidates=[path.join(os.homedir(),'Desktop','TEST-v2-retirement-20261213-220801','runs',originalRun),path.join(work,'runs',originalRun)];
let run;
for(const candidate of candidates){if(await exists(path.join(candidate,'plan.json'))&&await exists(path.join(candidate,'r2-schedule.jsonl'))&&await exists(path.join(candidate,'dropbox-schedule.jsonl'))){run=await fs.realpath(candidate);break;}}
check(run,'Cannot locate all three original PLAN files together on Desktop or under logs.');
const plan=await json(path.join(run,'plan.json'));
check(plan.approval?.blocked===true&&plan.approval.generation==='v3'&&plan.approval.target?.r2?.bucket==='uk-aq-history-cic-test'&&plan.approval.target?.dropbox?.root==='uk_aq_dropbox:TEST/R2_history_backup','Original PLAN is not the blocked TEST history PLAN.');
check(plan.approval.selection?.backup_state===true&&plan.approval.selection?.binding_packs===true,'Original PLAN scope differs.');
check(plan.approved_sha256===originalDigest&&digest(plan.approval)===originalDigest,'Original PLAN approval digest differs.');
const {loadEvidence,classify,selectedScopes}=await import(pathToFileURL(path.join(repo,'scripts/operations/lib/uk_aq_inactive_history_scope.mjs')).href);
const old=await loadEvidence(supplemental,plan.approval.selection);
await old.verify();
const scopes=new Map(selectedScopes(plan.approval.selection).map(x=>[x.name,x]));
const aqikey=/^history\/_index_v2\/aqilevels_hourly_data_timeseries\/day_utc=\d{4}-\d{2}-\d{2}\/connector_id=\d+\/pollutant_code=(?:no2|pm10|pm25)\/manifest\.json$/;
const latest='history/_index_v2/aqilevels_hourly_data_timeseries_latest.json';
const blocked=[];const allRows=[];const scheduleFiles={};
for(const store of ['r2','dropbox']){
 const file=path.join(run,store+'-schedule.jsonl');const raw=await fs.readFile(file);const expected=plan.approval.schedules[store];
 check(sha(raw)===expected.sha256,store+' schedule SHA mismatch.');
 if(store==='r2')check(expected.sha256===originalR2Sha,'R2 schedule differs from the reviewed SHA.');
 check(raw.at(-1)===10,store+' schedule is incomplete.');
 const lines=raw.toString('utf8').trimEnd().split('\n');let bytes=0;const seen=new Set();
 for(const line of lines){const row=JSON.parse(line);const scope=scopes.get(row.namespace);check(row.store===store&&scope&&row.identity?.key===row.key&&Number.isSafeInteger(row.identity.size)&&row.identity.size>=0&&!seen.has(row.key),'Invalid or duplicate row: '+row.key);seen.add(row.key);bytes+=row.identity.size;check(classify(scope,row.key,store)===row.kind,'Classification drift: '+row.key);const rule=old.ruleFor(store,row.namespace,row.kind,row.key);
  if(!rule){check(store==='r2'&&row.kind==='unknown'&&row.namespace==='index'&&row.rule===null&&(aqikey.test(row.key)||row.key===latest),'Unexpected blocker: '+row.key);blocked.push(row);}
  else if(row.rule===null){check(rule.key===row.key&&rule.identity_sha256===digest(row.identity),'Supplementary exact identity mismatch: '+row.key);} else check(rule.id===row.rule,'Existing rule differs from original reviewed schedule: '+row.key);
  allRows.push(row);
 }
 check(lines.length===expected.objects&&bytes===expected.bytes,store+' schedule totals mismatch.');scheduleFiles[store]={file,sha256:expected.sha256,objects:lines.length,bytes};
}
check(scheduleFiles.r2.objects===23319&&scheduleFiles.dropbox.objects===10561,'Unexpected original inventory counts.');
check(blocked.length===2492&&blocked.filter(x=>x.key===latest).length===1&&blocked.reduce((n,x)=>n+x.identity.size,0)===10874108,'AQI blocker counts or sizes differ.');
const addedEarlier=allRows.filter(x=>x.rule===null&&old.ruleFor(x.store,x.namespace,x.kind,x.key));
check(addedEarlier.length===94,'Expected 94 already-reviewed supplementary rules.');
const approvals=[...new Set(addedEarlier.map(row=>old.ruleFor(row.store,row.namespace,row.kind,row.key).disposal_approval).filter(Boolean))];
check(approvals.length===1,'Cannot establish a single existing disposal approval reference; review manually.');
const approval=approvals[0];
console.log('Authenticated original PLAN and both schedules. Supplementary artifacts verified.');
console.log('Existing exact rules: 94; remaining AQI objects: 2,492; bytes: 10,874,108.');
console.log('Existing disposal approval reference: '+approval);
console.log('\nReviewed facts: TEST legacy AQI production and preview ingress disabled; no custom domains; deployment workflow disabled_manually; R2 binding removed; unbound deployment version a27a91ca-ce7b-41e1-981e-b474cb011da8 confirmed at 100%. Metrics v1/v2 probes returned 410; local utilities rejected legacy access; relocated WHO reader verified.');
console.log('\nConfirm only if: the existing disposal approval covers these exact AQI objects; stale configuration cannot reactivate legacy access; protected stage3/stage4 pins are verified v3-safe or disabled in the deployed proxy; no other v2 routes or unsettled requests remain; existing admission findings still hold. Fresh WHO publication and exhaustive browser regression checks are not claimed as passed.');
const rl=createInterface({input:process.stdin,output:process.stdout});const reply=await rl.question('Type CONFIRMED to record these operational findings (not a new disposal approval): ');rl.close();check(reply.trim()==='CONFIRMED','Stopped without writing evidence.');
const dir=path.join(work,'evidence','final-'+new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z'));
await fs.mkdir(dir,{mode:0o700});const findingsFile=path.join(dir,'aqi-ownership-and-operational-closure.json');
const findings={version:1,operator:evidence.operator,recorded_at:new Date().toISOString(),original_plan_sha256:originalDigest,supplementary_admission_sha256:supplementarySha,schedules:scheduleFiles,scope:'TEST only; legacy v2 calculated AQI indexes',disposal_approval:approval,reviewed_facts:['AQI retirement contract permanently excludes persisted calculated AQI from canonical history.','The exact 2492 keys and 10874108 bytes match the November 1 TEST inventory assessment.','Cloudflare TEST legacy AQI worker production and preview disabled, no custom domains, R2 binding absent, version a27a91ca-ce7b-41e1-981e-b474cb011da8 active at 100%; GitHub workflow disabled_manually.','Operator confirmed remaining route exclusion, pin closure, request settlement and continuing admission findings.'],references:['https://github.com/TEST-uk-aq/uk-aq-system-docs/blob/main/system_docs/r2_history/aqi_r2_retirement_contract.md','https://github.com/TEST-uk-aq/uk-aq-ops/blob/main/docs/investigations/who-2021-r2-relocation-and-legacy-aqi-retirement-assessment-2026-11-01.md','https://github.com/TEST-uk-aq/uk-aq-ops/commit/342bfd411a8124988e1b73b7f18360ac724de58c'],limitations:['No claim of exhaustive browser acceptance or fresh WHO publication.','Exact identities come from the authenticated original blocked PLAN; compare the fresh PLAN against these identities before approving APPLY.'],objects:blocked.map(row=>({key:row.key,identity:row.identity,identity_sha256:digest(row.identity)}))};
const content=JSON.stringify(findings,null,2)+'\n';await fs.writeFile(findingsFile,content,{flag:'wx',mode:0o600});
const artifactId='final-aqi-operational-closure';check(!evidence.artifacts.some(a=>a.id===artifactId),'Duplicate artifact ID');evidence.artifacts.push({id:artifactId,file:findingsFile,sha256:sha(content),reference:'Authenticated blocked TEST PLAN, exact AQI ownership inventory and reviewed post-deployment operational exclusion.'});
for(const name of ['v3_runtime_and_v2_routes_excluded','in_flight_v2_settled_or_isolated']){const f=evidence.admission[name];check(f&&Array.isArray(f.artifacts),'Missing admission finding '+name);f.artifacts=[...new Set([...f.artifacts,artifactId])];f.reference='Original reviewed admission, updated by operator-confirmed post-deployment TEST legacy AQI route exclusion and request settlement. See final closure artifact.';}
for(const [i,row] of blocked.entries()){evidence.rules.push({id:'final-aqi-'+String(i+1).padStart(4,'0'),namespace:'index',class:'unknown',store:'r2',key:row.key,disposition:'disposal_authorised',disposal_approval:approval,ownership_reference:'Exact legacy v2 calculated AQI object in authenticated original TEST PLAN; no retained consumer after reviewed operational exclusion.',identity_sha256:digest(row.identity),reference:'Reviewed exact legacy calculated AQI index ownership and existing disposal approval.',artifacts:[artifactId]});}
check(evidence.rules.length<=5000,'Rule count exceeds tool limit.');
const output=path.join(dir,'reviewed-admission-final.json');await fs.writeFile(output,JSON.stringify(evidence,null,2)+'\n',{flag:'wx',mode:0o600});const validated=await loadEvidence(output,plan.approval.selection);await validated.verify();
for(const row of allRows){const rule=validated.ruleFor(row.store,row.namespace,row.kind,row.key);check(rule,'No matching rule: '+row.key);if(row.rule===null)check(rule.key===row.key&&rule.identity_sha256===digest(row.identity),'Exact identity not bound: '+row.key);}
console.log('\nFinal evidence: '+output);console.log('SHA-256: '+sha(await fs.readFile(output)));console.log('All original schedule rows now have matching rules. Original files unchanged.');
console.log('Run PLAN separately; do not APPLY.');
console.log('WORK='+JSON.stringify(work));console.log('EVIDENCE='+JSON.stringify(output));
console.log('node --env-file=.env scripts/operations/uk_aq_retire_inactive_history_generation.mjs plan --work-dir "$WORK" --evidence "$EVIDENCE" --reason "Retire the complete inactive v2 TEST generation" --backup-state --legacy-binding-packs');

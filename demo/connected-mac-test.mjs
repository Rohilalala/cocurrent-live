// Local integration TEST. Approval is a synthetic fixture reference, not a lead decision.
// Real PostgreSQL, HTTP, file watchers, snapshot bytes, Git assembly and Docker execution.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {createPool} from '../apps/server/dist/pool.js';
import {migrate} from '../apps/server/dist/migrate.js';
import {createDemoRuntime} from '../apps/server/dist/demo-runtime.js';
import {buildDemoServer,issueDemoToken} from '../apps/server/dist/demo-server.js';
import {resolveDemoContext} from '../packages/context/dist/index.js';
import {graphContentHash} from '../packages/contracts/dist/index.js';
import {projectDemoStatus,renderDemoStatus} from '../packages/analysis/dist/index.js';
import {createDemoClient} from '../packages/adapters/dist/index.js';
import {startDemoCapture} from '../apps/companion/demo/index.mjs';
import {runDemoCandidate} from '../apps/runner/src/demo-runner.ts';
const root=resolve(process.argv[2]);
const databaseFile=resolve(process.argv[3]);
const config=JSON.parse(await readFile(join(root,'config.json'),'utf8'));
const graph=JSON.parse(await readFile(config.graphFile,'utf8'));
const profile=JSON.parse(await readFile(config.profileFile,'utf8'));
const inventory=JSON.parse(await readFile(join(root,'trusted-inventory.json'),'utf8'));
const projectId=`proj.test.${randomUUID()}`;
graph.projectId=projectId;
const approvedRef={projectId,specRevision:1,graphHash:graphContentHash(graph)};
const bindings=config.bindings.map(b=>({...b,projectId}));
const scopes=bindings.map(b=>({sessionId:b.sessionId,taskIds:[b.taskId],requirementIds:['req.email'],contractIds:['ctr.email'],plannedPaths:graph.nodes.find(n=>n.id===b.taskId).paths,expectedSpecRevision:1,expectedIntentRevision:1}));
const pool=createPool((await readFile(databaseFile,'utf8')).trim());
const abort=new AbortController();
const watchers=new Map(), errors=[], results=[];
let runtime,app,pump=null,requested=false,admissions=Promise.resolve();
function schedule(){
 requested=true;if(pump)return;
 pump=(async()=>{while(requested&&!abort.signal.aborted){requested=false;const p=await runtime.prepareCurrent();if(!p.ok)continue;const r=await runtime.runCurrent();if(!r.ok)errors.push(r.problems);}})().catch(e=>errors.push({message:e.message})).finally(()=>{pump=null;if(requested&&!abort.signal.aborted)schedule();});
}
async function activate({sessionId,taskId}){
 const binding=bindings.find(b=>b.sessionId===sessionId&&b.taskId===taskId);assert(binding);
 if(!watchers.has(sessionId))watchers.set(sessionId,startDemoCapture({binding,stateDir:join(root,'capture',sessionId),nextSequence:()=>runtime.nextSequence(sessionId),
  onSnapshot:input=>{const p=admissions.then(async()=>{const r=await runtime.ingestSnapshot(input);if(!r.ok)throw Error(JSON.stringify(r.problems));schedule();});admissions=p.catch(()=>{});return p;},
  onError:error=>errors.push({capture:error.reason,message:error.error?.message}),}));
 await watchers.get(sessionId);
}
const digest=b=>createHash('sha256').update(b).digest('hex');
async function preserved(){const out={};for(const b of bindings){const git=a=>execFileSync('git',['-C',b.worktree,...a],{encoding:'utf8'}).trim();const index=git(['rev-parse','--path-format=absolute','--git-path','index']);out[b.sessionId]={head:git(['rev-parse','HEAD']),refs:git(['show-ref']),index:digest(await readFile(index))};}return out;}
async function waitStatus(client,predicate){const until=Date.now()+25000;let last;while(Date.now()<until){const r=await client.status();if(r.kind!=='status')throw Error(JSON.stringify(r));last=r.status;if(predicate(last))return last;if(errors.length)throw Error(JSON.stringify(errors));await new Promise(settle=>setTimeout(settle,80));}throw Error('Status deadline: '+JSON.stringify({state:last?.state,checks:last?.checks,result:last?.result,projection:last?.projection?.nonCurrentReasons}));}
try{
 await migrate(pool);
 // The project NAME must be as unique as the id. `projects` has a unique index on lower(name),
// so a fixed name made this test single-shot per database: a second run failed with 23505
// duplicate key projects_name_key. Deriving the name from the already-random projectId keeps the
// unique index intact and preserves earlier runs' evidence, rather than truncating or resetting.
 await pool.query('INSERT INTO projects(id,name,lead_member_id,active_spec_revision,epoch_id) VALUES ($1,$2,$3,1,$4)',[projectId,`Synthetic connected integration test ${projectId}`,'SYNTHETIC-TEST-NOT-HUMAN-APPROVAL',config.epochId]);
 runtime=createDemoRuntime({pool,projectId,epochId:config.epochId,baseCommit:config.baseCommit,specRevision:1,intentRevision:1,bindings,scopes,
  approved:{graph,approvedRef,profile,checkProfileDigest:config.checkProfileDigest,runnerImageDigest:profile.runnerImageDigest,imageIdentityKind:'registry-manifest',policyVersion:'0.2.0'},
  resolveDemoContext,getContextEligibility:()=>({expectedSpecRevision:1,expectedIntentRevision:1,currentIntentRevision:1,satisfiedPrerequisiteTaskIds:[],ambiguousTaskIds:[],scopeEligibility:'granted',scopeConflicts:[],verificationSetupComplete:true}),onContextReady:activate,
  runDemoCandidate:input=>runDemoCandidate({...input,baselineRepository:config.baselineRepository,privateRoot:join(config.privateRoot,input.attemptId),trustedRoot:config.trustedRoot,trustedInventory:inventory.files,profile,imageRef:config.imageRef,signal:abort.signal}),
  projectDemoStatus:input=>projectDemoStatus({...input,approvedGraph:{projectId,specRevision:1,nodes:graph.nodes,edges:graph.edges},profile,scopes,snapshots:input.snapshots.map(s=>s.manifest),result:{...input.result,logs:`runner://${input.result.candidateDigest}/${input.attemptId}`}}),
 });
 app=buildDemoServer({runtime,tokenFile:config.tokenFile,token:issueDemoToken(config.tokenFile)});
 const baseUrl=await app.listen({host:'127.0.0.1',port:0});
 const clients=bindings.map(binding=>createDemoClient({baseUrl,tokenFile:config.tokenFile,binding,timeoutMs:3000}));
 const before=await preserved();
 for(const client of clients){const r=await client.context();assert.equal(r.kind,'context_ready',JSON.stringify(r));assert(r.mandatoryIds.includes('ctr.email'));}
 const initial=await waitStatus(clients[0],s=>s.projection?.state==='current_passed');
 results.push({stage:'initial',candidate:initial.candidate,attempt:initial.attempt,sourcePosition:initial.sourcePosition,state:initial.projection.state});
 const producer=join(bindings[0].worktree,'src/producer.ts');
 assert.equal(bindings[0].taskId,'task.api');
 const original=await readFile(producer,'utf8');
 const broken=original.replace(", email: request.email",'');assert.notEqual(broken,original);
 await writeFile(producer,broken);
 const failed=await waitStatus(clients[0],s=>s.projection?.state==='current_failed'&&s.sourcePosition.sequences['session.api']>initial.sourcePosition.sequences['session.api']);
 assert(failed.projection.findings.some(f=>f.affectedIds.includes('ctr.email')&&f.affectedIds.includes('req.email')));
 results.push({stage:'saved-incompatible',candidate:failed.candidate,attempt:failed.attempt,sourcePosition:failed.sourcePosition,state:failed.projection.state,checks:failed.checks});
 console.log(renderDemoStatus(failed.projection));
 await writeFile(producer,original);
 const passed=await waitStatus(clients[0],s=>s.projection?.state==='current_passed'&&s.sourcePosition.sequences['session.api']>failed.sourcePosition.sequences['session.api']);
 assert.deepEqual(passed.projection.coveredAcceptanceIds,['ac.email']);assert(passed.projection.unverifiedAcceptanceIds.includes('ac.manual'));
 assert(passed.historical.some(h=>h.attemptId===failed.attempt.attemptId&&h.status==='failed'));
 assert.deepEqual(await preserved(),before);
 assert.equal(await readFile(producer,'utf8'),original);
 results.push({stage:'saved-restored',candidate:passed.candidate,attempt:passed.attempt,sourcePosition:passed.sourcePosition,state:passed.projection.state,checks:passed.checks,historical:passed.historical});
 console.log(renderDemoStatus(passed.projection));
 assert.equal(new Set(results.map(r=>r.candidate.candidateDigest)).size,3);
 const evidence={scope:'Synthetic approved test fixture; real saved-file capture, PostgreSQL, HTTP/client, private Git assembly and constrained Docker. No native Claude invocation or human project approval claimed.',projectId,results,participantHeadsRefsIndexesPreserved:true,errors,allPassed:true};
 await writeFile(join(root,'connected-evidence.json'),JSON.stringify(evidence,null,2)+'\n');
 console.log(JSON.stringify({allPassed:true,evidence:join(root,'connected-evidence.json')}));
}finally{
 abort.abort();
 await Promise.allSettled([...watchers.values()].map(async p=>(await p).stop()));
 await admissions;await pump;
 if(app){app.server.closeAllConnections();await app.close();}
 await pool.end();
}

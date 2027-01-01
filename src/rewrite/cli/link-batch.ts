import { readFile,writeFile,appendFile,mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCloudRegistryFetch } from '../cloud-registry-fetch.js';
import { createRegistryGuard,readWorld,safeImportError,type World } from '../sources/metadata-registry.js';
import { buildLinkBatch,validateLinkBatch,workerScanMs,type LinkBatchPlan } from '../link-batch.js';
import { liveLinkDependencies,parseOptions,runLinkDiscovery,type LinkRunDependencies,type LinkRunOptions } from './discover-links.js';
import { applyForwardLinkPlans,type ForwardLinkDependencies } from '../relationship-writer.js';

export async function planBatchCli(args:string[]){
    const [selection,sizeText,output,fixture]=args;
    if(!['all','random'].includes(selection)||(selection==='random'&&!/^\d+$/.test(sizeText??''))||!output||args.length>4)throw Error('Invalid batch planner options');
    let world:World[],started:number;
    if(fixture){
        const data=JSON.parse(await readFile(fixture,'utf-8')) as {world:World[];started:number};
        ({world,started}=data);
    }else{
        const get=createCloudRegistryFetch({origin:'https://wikibase.world',fetch:(url,init)=>fetch(url,{...init,redirect:'error',cache:'no-store'})})('initial');
        const guard=createRegistryGuard(get);
        await guard.begin();
        started=guard.snapshotStarted();
        world=await readWorld(get,{includeRecordedLinks:true});
    }
    const plan=buildLinkBatch(world,started,selection as 'all'|'random',selection==='all'?1:Number(sizeText));
    await writeFile(output,JSON.stringify(plan),{flag:'wx'});
    const matrix={include:plan.shards.map(({shard})=>({shard}))};
    // GITHUB_OUTPUT contains no untrusted content. Do not emit registry claims.
    if(process.env.GITHUB_OUTPUT)await appendFile(process.env.GITHUB_OUTPUT,
        'matrix='+JSON.stringify(matrix)+'\ncount='+plan.selected.length+'\n');
    console.log(JSON.stringify({eligible:plan.eligible,selected:plan.selected.length,shards:plan.shards.length,held:plan.held}));
    if(process.env.GITHUB_STEP_SUMMARY)await appendFile(process.env.GITHUB_STEP_SUMMARY,
        'Selection mode: '+plan.selection+'\n\nSelected '+plan.selected.length+' of '+plan.eligible+' eligible wikis across '+plan.shards.length+' shards. '+plan.held.length+' ambiguous registry entries held; '+(world.length-plan.eligible-plan.held.length)+' other/ineligible items.\n\nSelected IDs: '+(plan.selected.join(', ')||'none')+'\n');
    return plan;
}

export async function processShard(items:string[],options:LinkRunOptions,deps:LinkRunDependencies,
    writer:ForwardLinkDependencies|undefined,deadline:number,record:(report:Awaited<ReturnType<typeof runLinkDiscovery>>,writes?:Awaited<ReturnType<typeof applyForwardLinkPlans>>)=>Promise<void>){
    const revisit:string[]=[],completed:string[]=[],attempted:string[]=[];
    let written=0,proposed=0,review=0,failed=false;
    if(options.write!==!!writer)throw Error('Shard write credential mismatch');
    for(const id of items){
        if(failed||Date.now()>=deadline){revisit.push(id);continue;}
        attempted.push(id);
        try{
            const report=await runLinkDiscovery({...options,items:[id]},deps);
            // Commit per completed source; no cross-worker proposal merge.
            proposed+=report.eligibleAllowlistKeys.length;
            review+=report.summary.review;
            const writes=writer?await applyForwardLinkPlans(report,[],writer):undefined;
            await record(report,writes);
            if(report.completed.includes(id)&&!report.planningLimitations?.length&&(!writes||(!writes.failed&&!writes.stopped&&!writes.held)))completed.push(id);
            else revisit.push(id);
            if(writes){
                written+=writes.written;
                if(writes.failed||writes.stopped)failed=true;
            }
        }catch{
            // Unknown write outcome: never retry within this shard.
            revisit.push(id);
            if(writer)failed=true;
        }
    }
    return {selected:items,attempted,completed,revisit,written,proposed,review,failed:failed||!completed.length};
}

export async function runShardCli(args:string[]){
    const [path,indexText,dir,writeText,...flags]=args;
    if(!path||!/^\d+$/.test(indexText??'')||!dir||!['true','false'].includes(writeText))throw Error('Invalid shard arguments');
    const plan=validateLinkBatch(JSON.parse(await readFile(path,'utf8')) as LinkBatchPlan);
    const shard=plan.shards[Number(indexText)];
    if(!shard)throw Error('Missing shard');
    // Narrow accepted arguments; workflow cannot inadvertently choose a
    // different source, legacy sampling, or a hidden write mode.
    if(flags.some(f=>!/^--(?:data-links|community-links)=(?:true|false)$/.test(f)))throw Error('Invalid shard flags');
    const options=parseOptions(['--limit=1',...(writeText==='true'?['--write']:[]),...flags]);
    const deadline=Date.now()+workerScanMs;
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'summary.json'),JSON.stringify({selected:shard.items,attempted:[],completed:[],revisit:shard.items,written:0,proposed:0,review:0,failed:true}));
    const {dependencies,writeDependencies}=await liveLinkDependencies(options,{started:plan.started,world:plan.world},deadline);
    const progress={selected:shard.items,attempted:[] as string[],completed:[] as string[],revisit:[...shard.items],written:0,proposed:0,review:0,failed:true};
    const result=await processShard(shard.items,options,dependencies,writeDependencies,deadline,async(report,writes)=>{

        const id=report.selected[0];
        await writeFile(join(dir,id+'.json'),JSON.stringify({...report,...(writes&&{writes})}));
        progress.attempted.push(id);
        if(report.completed.includes(id)&&!report.planningLimitations?.length&&(!writes||(!writes.failed&&!writes.stopped&&!writes.held))){
            progress.completed.push(id);
            progress.revisit=progress.revisit.filter(x=>x!==id);
        }
        progress.written+=writes?.written??0;
        progress.proposed+=report.eligibleAllowlistKeys.length;
        progress.review+=report.summary.review;
        await writeFile(join(dir,'summary.json'),JSON.stringify(progress));
        console.log(JSON.stringify({id,completed:report.completed.includes(id),writes:writes?.written??0,revisit:report.revisit,failed:writes?.failed??0}));
    });
    await writeFile(join(dir,'summary.json'),JSON.stringify(result));
    if(process.env.GITHUB_STEP_SUMMARY)await appendFile(process.env.GITHUB_STEP_SUMMARY,
        'Completed '+result.completed.length+'/'+result.selected.length+'; proposed: '+result.proposed+'; review pairs: '+result.review+'; statements written: '+result.written+'; revisit: '+(result.revisit.join(', ')||'none')+'\n');
    if(result.failed)process.exitCode=1;
    return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
    const [mode,...args]=process.argv.slice(2);
    Promise.resolve().then(async()=>{
        if(mode==='plan')await planBatchCli(args);
        else if(mode==='worker')await runShardCli(args);
        else throw Error('Invalid batch mode');
    }).catch(error=>{console.error(safeImportError(error));process.exitCode=1;});
}

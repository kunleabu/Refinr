import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import handler from '../api/searchbyidea.js';
const originalFetch=globalThis.fetch;
const oa={id:'https://openalex.org/W1',doi:'https://doi.org/10.1234/test',title:'Learning in schools',publication_year:2020,authorships:[{author:{display_name:'Jane Smith'}}]};
const cr={DOI:'10.1234/test',title:['Learning in schools'],issued:{'date-parts':[[2020]]},author:[{given:'Jane',family:'Smith'}],publisher:'Press'};
async function request(body,method='POST',query={}) {
    const res={statusCode:200,status(code){this.statusCode=code;return this;},json(data){this.data=data;return this;}};
    await handler({method,body,query},res);return res;
}
test('GET diagnostics identify Supabase project mismatches without exposing secrets',async()=>{
    const keys=['SUPABASE_URL','SUPABASE_PROJECT_ID','SUPABASE_ANON_KEY','SUPABASE_SERVICE_KEY','REFINR_SERVER_CHARGED_SEARCH','SEARCH_BY_IDEA_SESSIONS_ENABLED','VERCEL_ENV','VERCEL_URL','VERCEL_GIT_COMMIT_REF','VERCEL_GIT_COMMIT_SHA'];
    const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
    try {
        Object.assign(process.env,{
            SUPABASE_URL:'https://rqwtphusjztwtlbmkmgf.supabase.co',
            SUPABASE_PROJECT_ID:'fyvjsdpknqkgnkuvxzfn',
            SUPABASE_ANON_KEY:'diagnostic-anon-secret',
            SUPABASE_SERVICE_KEY:'diagnostic-service-secret',
            REFINR_SERVER_CHARGED_SEARCH:'false',
            SEARCH_BY_IDEA_SESSIONS_ENABLED:'true',
            VERCEL_ENV:'production',
            VERCEL_URL:'refinr-murex.vercel.app',
            VERCEL_GIT_COMMIT_REF:'main',
            VERCEL_GIT_COMMIT_SHA:'abcdef1234567890'
        });
        const r=await request(null,'GET',{diagnostics:'1'});
        assert.equal(r.statusCode,200);
        assert.equal(r.data.ok,false);
        assert.deepEqual(r.data.issues,['SUPABASE_PROJECT_ID_MISMATCH']);
        assert.equal(r.data.supabase.urlProjectRef,'rqwtphusjztwtlbmkmgf');
        assert.equal(r.data.supabase.configuredProjectId,'fyvjsdpknqkgnkuvxzfn');
        assert.equal(r.data.supabase.projectIdMatchesUrl,false);
        assert.equal(r.data.supabase.anonKeyPresent,true);
        assert.equal(r.data.supabase.serviceKeyPresent,true);
        assert.equal(r.data.deployment.environment,'production');
        const serialized=JSON.stringify(r.data);
        assert.ok(!serialized.includes('diagnostic-anon-secret'));
        assert.ok(!serialized.includes('diagnostic-service-secret'));
    } finally {
        for(const k of keys) {
            if(saved[k]===undefined) delete process.env[k];
            else process.env[k]=saved[k];
        }
    }
});

test('API preserves response contract, stable IDs, style selection and real citeproc formatting',async()=>{
    const urls=[];
    globalThis.fetch=async value=>{
        const url=new URL(value);urls.push(url);
        if(url.hostname==='api.openalex.org') return {ok:true,json:async()=>({results:[oa],meta:{count:100,next_cursor:'next'}})};
        if(url.hostname==='api.crossref.org') return {ok:true,json:async()=>({message:{items:[cr],'total-results':100}})};
        return {ok:false,status:503};
    };
    try {
        const r=await request({idea:'learning',format:'APA'});
        assert.equal(r.statusCode,200);assert.equal(r.data.papers.length,1);
        const p=r.data.papers[0];assert.equal(p.id,'doi:10.1234/test');
        assert.ok(p.formatted.includes('Learning in schools'));assert.ok(p.formatted.includes('Smith'));
        assert.equal(p.formatted,r.data.formatted);assert.deepEqual(p.authors,['Smith, Jane']);
        assert.equal(p.sourceRecords.length,2);assert.equal(p.formattingError,null);
        assert.equal(r.data.preview,false);assert.equal(r.data.previewLimit,null);assert.equal(r.data.acquiredCount,1);
        assert.equal(r.data.incomplete,false);assert.deepEqual(r.data.failedSources,[]);
        assert.ok(urls.some(u=>u.pathname.endsWith('/apa.csl')));
        assert.ok(urls.every(u=>['api.openalex.org','api.crossref.org','raw.githubusercontent.com'].includes(u.hostname)));
    } finally {globalThis.fetch=originalFetch;}
});
test('anonymous preview returns only five real ranked papers while reporting acquired corpus size and source status',async()=>{
    const works=Array.from({length:8},(_,i)=>({id:`https://openalex.org/W${i+10}`,doi:`https://doi.org/10.5555/${i}`,title:`Learning evidence ${i}`,publication_year:2020,authorships:[{author:{display_name:'Jane Smith'}}]}));
    try {
        globalThis.fetch=async value=>{
            const url=new URL(value);
            if(url.hostname==='api.openalex.org')return {ok:true,json:async()=>({results:works,meta:{count:8}})};
            if(url.hostname==='api.crossref.org')return {ok:true,json:async()=>({message:{items:[],'total-results':0}})};
            return {ok:false,status:503};
        };
        const r=await request({idea:'learning',preview:true});
        assert.equal(r.statusCode,200);assert.equal(r.data.preview,true);assert.equal(r.data.previewLimit,5);
        assert.equal(r.data.papers.length,5);assert.equal(r.data.acquiredCount,8);
        assert.equal(r.data.sourceStatus.openalex.status,'ok');assert.equal(r.data.sourceStatus.crossref.status,'ok');
        assert.equal(r.data.incomplete,false);assert.deepEqual(r.data.failedSources,[]);
        assert.equal(r.data.continuation.query,'learning');
    } finally {globalThis.fetch=originalFetch;}
});
test('API handles partial failure and both-source failure explicitly',async()=>{
    try {
        globalThis.fetch=async value=>new URL(value).hostname==='api.openalex.org'?{ok:true,json:async()=>({results:[oa],meta:{count:1}})}:{ok:false,status:503};
        const partial=await request({idea:'learning'});assert.equal(partial.statusCode,200);assert.equal(partial.data.sourceStatus.crossref.status,'error');assert.equal(partial.data.papers.length,1);
        assert.equal(partial.data.incomplete,true);assert.deepEqual(partial.data.failedSources,['crossref']);
        globalThis.fetch=async()=>({ok:false,status:503});
        const failed=await request({idea:'learning'});assert.equal(failed.statusCode,502);assert.equal(failed.data.sourceStatus.openalex.status,'error');
        assert.equal(failed.data.incomplete,true);assert.deepEqual(failed.data.failedSources.sort(),['crossref','openalex']);
    } finally {globalThis.fetch=originalFetch;}
});
test('API rejects malformed requests, invalid preview flags and mismatched continuation',async()=>{
    assert.equal((await request({},'GET')).statusCode,405);
    for(const body of [{},{idea:42},{idea:'x',preview:'yes'},{idea:'x',yearFrom:2022,yearTo:2020},{idea:'x',continuation:{version:1,query:'different'}}]) assert.equal((await request(body)).statusCode,400);
});
test('frontend loads selected references by stable ID, independent of array position and citation newlines',async()=>{
    const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
    const start=html.indexOf('function loadIdeaReferences(){');
    const end=html.indexOf('\n}',start)+2;
    const input={value:'Existing reference',scrollIntoView(){}};
    let closed=false;
    const context={ideaPapers:[{id:'second',formatted:'Second reference\nwith continuation'},{id:'first',formatted:'First reference'}],document:{querySelectorAll:()=>[{dataset:{paperId:'first'}}],getElementById:id=>id==='referencesInput'?input:{classList:{add(){}},textContent:''}},showOutput(){},closeModal:()=>{closed=true;}};
    vm.createContext(context);vm.runInContext(html.slice(start,end),context);
    context.loadIdeaReferences();assert.equal(input.value,'Existing reference\nFirst reference');assert.equal(closed,true);
});

test('API serializes only safe source errors for partial and total failure',async()=>{
    const sensitive='Bearer fake-review-secret https://user:password@private.invalid/internal\n at internalFunction (/srv/private.js:42)';
    try {
        for(const partial of [true,false]) {
            globalThis.fetch=async value=>{
                if(partial && new URL(value).hostname==='api.openalex.org') return {ok:true,json:async()=>({results:[oa],meta:{count:1}})};
                if(new URL(value).hostname==='raw.githubusercontent.com') return {ok:false,status:503};
                throw Error(sensitive);
            };
            const r=await request({idea:'learning'});
            assert.equal(r.statusCode,partial?200:502);
            assert.deepEqual(r.data.sourceStatus.crossref,{status:'error',error:'Source temporarily unavailable'});
            assert.ok(!JSON.stringify(r.data).includes('private.invalid'));assert.ok(!JSON.stringify(r.data).includes('fake-review-secret'));assert.ok(!JSON.stringify(r.data).includes('internalFunction'));
        }
    } finally {globalThis.fetch=originalFetch;}
});

test('explicit actions use the session dispatcher; disabled/unknown actions never call scholarly sources',async()=>{
    const prior=process.env.SEARCH_BY_IDEA_SESSIONS_ENABLED;
    let calls=0;
    try {
        delete process.env.SEARCH_BY_IDEA_SESSIONS_ENABLED;
        globalThis.fetch=async()=>{calls++;throw Error('Must not fetch');};
        assert.equal((await request({action:'session.get',sessionId:'11111111-1111-4111-8111-111111111111'})).statusCode,503);
        assert.equal((await request({action:'unknown',idea:'learning'})).statusCode,400);
        assert.equal((await request({action:null,idea:'learning'})).statusCode,400);
        assert.equal(calls,0);
    } finally {
        globalThis.fetch=originalFetch;
        if(prior===undefined)delete process.env.SEARCH_BY_IDEA_SESSIONS_ENABLED;else process.env.SEARCH_BY_IDEA_SESSIONS_ENABLED=prior;
    }
});

test('GET diagnostics accept a valid matching production Supabase URL',async()=>{
    const keys=['SUPABASE_URL','SUPABASE_PROJECT_ID','SUPABASE_ANON_KEY','SUPABASE_SERVICE_KEY','REFINR_SERVER_CHARGED_SEARCH','VERCEL_ENV'];
    const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
    try {
        Object.assign(process.env,{
            SUPABASE_URL:'https://fyvjsdpknqkgnkuvxzfn.supabase.co',
            SUPABASE_PROJECT_ID:'fyvjsdpknqkgnkuvxzfn',
            SUPABASE_ANON_KEY:'diagnostic-anon-secret',
            SUPABASE_SERVICE_KEY:'diagnostic-service-secret',
            REFINR_SERVER_CHARGED_SEARCH:'false',
            VERCEL_ENV:'production'
        });
        const r=await request(null,'GET',{diagnostics:'1'});
        assert.equal(r.data.ok,true);
        assert.deepEqual(r.data.issues,[]);
        assert.equal(r.data.supabase.urlProjectRef,'fyvjsdpknqkgnkuvxzfn');
        assert.equal(r.data.supabase.projectIdMatchesUrl,true);
    } finally {
        for(const k of keys) {
            if(saved[k]===undefined) delete process.env[k];
            else process.env[k]=saved[k];
        }
    }
});

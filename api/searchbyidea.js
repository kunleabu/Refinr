// Search by Idea: deterministic multi-source retrieval, existing CSL formatting.
import { formatSingle } from '../lib/formatter.js';
import { searchPapers, validateSearch } from '../lib/retrieval/search.js';
import { toCSL } from '../lib/retrieval/papers.js';
import { createResearchHandler } from '../lib/research/orchestration.js';
import { verifyActor, supabaseConfig, ResearchError } from '../lib/research/auth.js';

const researchHandler = createResearchHandler();
// Temporary research-access bypass: anonymous preview returns the full retrieved batch.
// Remove this bypass after the user's research period ends and restore the normal preview cap.

function runtimeDiagnostics(env = process.env) {
    const issues = [];
    let url = null;
    try { url = new URL(env.SUPABASE_URL); } catch {}
    const validUrl = Boolean(url && url.protocol === 'https:' && !url.username && !url.password
        && !url.search && !url.hash && /^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname));
    const urlProjectRef = validUrl ? url.hostname.slice(0, -'.supabase.co'.length) : null;
    const configuredProjectId = typeof env.SUPABASE_PROJECT_ID === 'string' ? env.SUPABASE_PROJECT_ID.trim() : '';
    const projectIdMatchesUrl = configuredProjectId && urlProjectRef
        ? configuredProjectId === urlProjectRef : null;
    const chargedSearch = env.REFINR_SERVER_CHARGED_SEARCH === 'true';

    if (!validUrl) issues.push('SUPABASE_URL_MISSING_OR_INVALID');
    else if (configuredProjectId && !projectIdMatchesUrl) issues.push('SUPABASE_PROJECT_ID_MISMATCH');
    if (!env.SUPABASE_ANON_KEY) issues.push('SUPABASE_ANON_KEY_MISSING');
    if (chargedSearch && !env.SUPABASE_SERVICE_KEY) issues.push('SUPABASE_SERVICE_KEY_MISSING');

    return {
        diagnosticsVersion: 1,
        ok: issues.length === 0,
        issues,
        deployment: {
            environment: env.VERCEL_ENV || 'unknown',
            url: env.VERCEL_URL || null,
            branch: env.VERCEL_GIT_COMMIT_REF || null,
            commit: env.VERCEL_GIT_COMMIT_SHA || null
        },
        supabase: {
            urlProjectRef,
            projectIdConfigured: Boolean(configuredProjectId),
            configuredProjectId: /^[a-z0-9]{20}$/.test(configuredProjectId) ? configuredProjectId : null,
            configuredProjectIdFormatValid: !configuredProjectId || /^[a-z0-9]{20}$/.test(configuredProjectId),
            projectIdMatchesUrl,
            anonKeyPresent: Boolean(env.SUPABASE_ANON_KEY),
            serviceKeyPresent: Boolean(env.SUPABASE_SERVICE_KEY)
        },
        features: {
            serverChargedSearch: chargedSearch,
            researchSessionsEnabled: env.SEARCH_BY_IDEA_SESSIONS_ENABLED === 'true'
                && env.VERCEL_ENV !== 'production'
                && !(env.NODE_ENV === 'production' && !env.VERCEL_ENV)
        }
    };
}

export default async function handler(req, res) {
    if (req.method === 'GET') {
        if (req.query?.diagnostics === '1') return res.status(200).json(runtimeDiagnostics());
        return res.status(200).json({serverChargedSearch:process.env.REFINR_SERVER_CHARGED_SEARCH === 'true'});
    }
    if (req.method !== 'POST') return res.status(405).json({error:'Method not allowed'});
    if (Object.hasOwn(req.body || {}, 'action')) return researchHandler(req, res);
    const { idea, format='Harvard', yearFrom, yearTo, continuation, preview=false } = req.body || {};
    if (preview !== false && preview !== true) return res.status(400).json({error:'Invalid preview option'});
    // Full legacy retrieval requires a verified user; anonymous callers always get the preview.
    // Credit authorization still needs to be consolidated into a server-side transaction.
    let actorId = null;
    if (!preview) {
        try { actorId = await verifyActor(req, { config: supabaseConfig(process.env, { requireServiceKey: process.env.REFINR_SERVER_CHARGED_SEARCH === 'true' }) }); }
        catch (err) {
            if (err instanceof ResearchError) return res.status(err.status).json({error:err.code,...(err.extra?.reason?{reason:err.extra.reason}:{})});
            return res.status(503).json({error:'AUTH_UNAVAILABLE'});
        }
    }
    const options = {query:idea,yearFrom,yearTo,continuation};
    try { validateSearch(options); }
    catch(err) { return res.status(400).json({error:err.message}); }
    try {
        const result = await searchPapers(options);
        const failedSources=Object.entries(result.sourceStatus).filter(([,status])=>status.status==='error').map(([name])=>name);
        const incomplete=failedSources.length>0;
        if(result.allSourcesFailed) return res.status(502).json({error:'All scholarly sources are unavailable',sourceStatus:result.sourceStatus,failedSources,incomplete:true,continuation:result.continuation});
        const acquiredCount=result.papers.length;
        const selected=result.papers;
        // Sequential formatting reuses the existing style cache instead of fetching the same CSL file in parallel.
        const papers = [];
        for (const paper of selected) {
            let formatted='',formattingError=null;
            try { formatted=await formatSingle(toCSL(paper),format); }
            catch { formattingError='Citation formatting unavailable'; }
            papers.push({...paper, authors:paper.authors.map(a=>[a.family,a.given].filter(Boolean).join(', ')),
                doiUrl:paper.doi?`https://doi.org/${paper.doi}`:null,formatted,formattingError});
        }
        if (!preview && process.env.REFINR_SERVER_CHARGED_SEARCH === 'true' && papers.length) {
            const requestId = req.body?.requestId;
            if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
                return res.status(400).json({error:'REQUEST_ID_REQUIRED'});
            }
            const config = supabaseConfig();
            const debit = await fetch(`${config.url}/rest/v1/rpc/refinr_debit_credits`, {
                method:'POST',
                headers:{Authorization:`Bearer ${config.serviceKey}`,apikey:config.serviceKey,'Content-Type':'application/json'},
                body:JSON.stringify({p_user_id:actorId,p_amount:2,p_description:'Search by idea',p_request_id:requestId})
            });
            if (!debit.ok) {
                const detail=await debit.json().catch(()=>({}));
                if(detail.message==='INSUFFICIENT_CREDITS') return res.status(402).json({error:'INSUFFICIENT_CREDITS'});
                if(detail.message==='REQUEST_ID_CONFLICT') return res.status(409).json({error:'REQUEST_ID_CONFLICT'});
                return res.status(503).json({error:'CREDIT_CHARGE_UNAVAILABLE'});
            }
        }
        return res.status(200).json({papers,formatted:papers.map(p=>p.formatted).filter(Boolean).join('\n'),
            total:result.total,totalIsExact:result.totalIsExact,sourceStatus:result.sourceStatus,failedSources,incomplete,continuation:result.continuation,
            preview,previewLimit:null,acquiredCount,
            ...(!papers.length?{message:'No papers found for this topic. Try different keywords.'}:{})});
    } catch(err) {
        console.error('Search by idea error:',err.message);
        return res.status(500).json({error:'Search failed. Please try again.'});
    }
}

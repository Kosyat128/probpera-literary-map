import {DAILY_NEWS_AI_CAPACITY_CODE,DAILY_NEWS_DRAFT_FORMATS,dailyNewsDraftFormat,dailyNewsModelRequest,normalizeDailyNewsAiProviderCode,
  parseDailyNewsJsonObjectDraftResult,parseDailyNewsModelResult} from './literary-news-daily-automation.mjs';
import {observeDailyNewsAiUsage} from './literary-news-utc-inference-budget.mjs';
import {DailyNewsAiResponseFormatError,NEWS_AI_PROVIDER_HTTP_STATUS,sanitizeProviderDiagnosticCode,sanitizeProviderErrorClass}
  from './literary-news-ai-provider-diagnostics.mjs';

const fail=code=>{throw Error(code);};
const safeError=error=>/^(?:daily_|ai_|provider_)[a-z0-9_]+$/.test(error?.message||'')?error.message:'daily_preparation_unavailable';
const checkedHttpStatus=value=>{
  const status=Number(value);
  return Number.isInteger(status)&&status>=100&&status<=599?status:null;
};
// Workerd's AI binding may omit structured fields and format message as
// `${internalCode}: ${description}`. Only that leading token is a code;
// arbitrary digits in provider descriptions or request IDs are not evidence.
const messageProviderCode=message=>{
  const code=typeof message==='string'
    ?normalizeDailyNewsAiProviderCode(/^(\d{4}):(?:[ \t]|$)/.exec(message)?.[1]):null;
  return[3036,4006,3040].includes(code)||sanitizeProviderDiagnosticCode(code)!==null?code:null;
};

// Shared production adapter; keep native cancellation and both model protocols intact.
export function createPreparationBindingAi(binding,{deadline=Infinity,now=()=>Date.now(),timeoutMs=45000,draftFormat}={}){
  if(typeof binding?.run!=='function')fail('daily_ai_binding_missing');let stopped=null;
  const format=dailyNewsDraftFormat(draftFormat);
  return{async request(args){
    if(stopped)throw stopped;
    if(deadline-now()<timeoutMs+15000)fail('ai_execution_deadline');
    const{model,input}=dailyNewsModelRequest({...args,draftFormat:format}),signal=AbortSignal.timeout(timeoutMs);let result,timer;
    try{result=await Promise.race([binding.run(model,input,{signal}),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('ai_request_timeout')),timeoutMs);})]);
      observeDailyNewsAiUsage(result,args.observeUsage);
      const codes=[...(Array.isArray(result?.errors)?result.errors:[]),result?.error]
        .map(error=>normalizeDailyNewsAiProviderCode(error?.code));
      const status=checkedHttpStatus(result?.status);
      const quotaCode=codes.find(code=>[4006,3036,402].includes(code));
      if(status===402||quotaCode!==undefined)
        throw Object.assign(Error('ai_quota_exceeded'),{code:quotaCode??402,httpStatus:status});
      if(codes.includes(DAILY_NEWS_AI_CAPACITY_CODE)&&(status===429||status===null))
        throw Object.assign(Error('ai_http_429'),{code:DAILY_NEWS_AI_CAPACITY_CODE,httpStatus:429});
      if(codes.includes(429)||status===429)throw Object.assign(Error('ai_http_429'),{httpStatus:429});
      const diagnosticCode=codes.find(code=>sanitizeProviderDiagnosticCode(code)!==null);
      const rejectedEnvelope=result!=null&&(result.success===false||result.error!=null
        ||result.errors!=null&&(!Array.isArray(result.errors)||result.errors.length>0));
      if(result==null||status>=400||diagnosticCode!==undefined||rejectedEnvelope)
        throw Object.assign(Error('daily_preparation_unavailable'),{httpStatus:status,
          ...(diagnosticCode===undefined?{}:{code:diagnosticCode})});
    }catch(error){
      const code=normalizeDailyNewsAiProviderCode(error?.code)??normalizeDailyNewsAiProviderCode(error?.cause?.code)
        ??messageProviderCode(error?.message);
      const observedHttp=checkedHttpStatus(error?.status||error?.statusCode||error?.httpStatus);
      const diagnosticCode=sanitizeProviderDiagnosticCode(code);
      const http=observedHttp??(diagnosticCode===null?null:NEWS_AI_PROVIDER_HTTP_STATUS[diagnosticCode]);
      const quotaCode=[4006,3036,402].includes(code)?code:http===402?402:null;
      const quota=quotaCode!==null;
      const temporaryCapacity=!quota&&code===DAILY_NEWS_AI_CAPACITY_CODE&&(http===429||http===null);
      const errorClass=sanitizeProviderErrorClass(error?.name);
      // Do not read binding.lastRequest*: Workerd leaves these mutable fields
      // behind on transport errors and some subsequent responses. A numeric
      // code on this error (or its strict prefix) belongs to this invocation.
      const reason=quota?'ai_quota_exceeded':http===429||temporaryCapacity?'ai_http_429'
        :http>=400?`ai_http_${http}`
        :errorClass==='TimeoutError'||signal.aborted&&signal.reason?.name==='TimeoutError'?'ai_request_timeout'
        :errorClass==='AbortError'?'ai_request_aborted':safeError(error);
      stopped=Object.assign(Error(reason),
        {httpStatus:temporaryCapacity?429:http,...(quota?{providerCode:quotaCode}:
          temporaryCapacity?{providerCode:DAILY_NEWS_AI_CAPACITY_CODE}:{}),
          ...(diagnosticCode===null?{}:{providerDiagnosticCode:diagnosticCode}),providerErrorClass:errorClass});
      throw stopped;
    }finally{clearTimeout(timer);}
    try{
      return args.phase==='draft'&&format===DAILY_NEWS_DRAFT_FORMATS.jsonObject
        ?parseDailyNewsJsonObjectDraftResult(result):parseDailyNewsModelResult(result);
    }catch(error){
      if(['ai_response_incomplete','ai_response_json_invalid'].includes(error?.message))
        throw new DailyNewsAiResponseFormatError(error.message);
      stopped=Object.assign(Error(safeError(error)),{httpStatus:null,providerErrorClass:sanitizeProviderErrorClass(error?.name)});
      throw stopped;
    }
  }};
}

import {describe,it,expect,vi} from 'vitest';
import {createPreparationBindingAi} from './literary-news-preparation-binding-ai.mjs';
import {dailyNewsModelRequest} from './literary-news-daily-automation.mjs';

const request={phase:'draft',messages:[]};
describe('JSON object transport rejects non-final chat content', () => {
  const draftRequest = { phase: 'draft', messages: [{ role: 'system', content: 'Return JSON.' }] };
  it.each([
    { choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{"fixture":true}' } }] },
    { choices: [{ finish_reason: 'stop', message: { role: 'assistant', reasoning_content: '{"fixture":true}' } }] },
    { response: '{"fixture":true}', tool_calls: [{}] },
    { output_text: '{"fixture":true}' },
  ])('does not accept an unrelated completion wrapper %#', async response => {
    const binding = { run: vi.fn().mockResolvedValue(response) };
    await expect(createPreparationBindingAi(binding, { draftFormat: 'json-object' }).request(draftRequest))
      .rejects.toThrow('ai_response_incomplete');
  });
});
describe('Optional provider usage observation without changing model results',()=>{
  it.each([
    ['draft',{status:'completed',output_text:'{"fixture":true}',usage:{input_tokens:100,output_tokens:20,total_tokens:120}}],
    ['review',{response:'{"fixture":true}',usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}],
  ])('projects only numeric usage for the existing%s protocol',async(phase,result)=>{
    const observeUsage=vi.fn(),binding={run:vi.fn(async()=>({...result,private:'secret'}))};
    const value=await createPreparationBindingAi(binding).request({...request,phase,observeUsage});
    expect(value).toEqual({fixture:true});expect(observeUsage).toHaveBeenCalledExactlyOnceWith({inputTokens:100,outputTokens:20});
  });
  it('observes valid usage even when response JSON is rejected without retaining its contents',async()=>{
    const observeUsage=vi.fn(),binding={run:vi.fn(async()=>({response:'private invalid JSON',
      usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}))};
    await expect(createPreparationBindingAi(binding).request({...request,phase:'review',observeUsage}))
      .rejects.toThrow('ai_response_json_invalid');
    expect(observeUsage).toHaveBeenCalledExactlyOnceWith({inputTokens:100,outputTokens:20});
  });
  it('keeps a valid model response when optional usage is malformed or observation fails',async()=>{
    const binding={run:vi.fn(async()=>({response:{fixture:true},usage:{input_tokens:'100',output_tokens:20}}))};
    const observer=vi.fn();expect(await createPreparationBindingAi(binding).request({...request,observeUsage:observer})).toEqual({fixture:true});
    expect(observer).not.toHaveBeenCalled();
    binding.run.mockResolvedValue({response:{fixture:true},usage:{input_tokens:100,output_tokens:20}});
    expect(await createPreparationBindingAi(binding).request({...request,observeUsage:()=>{throw Error('observer');}})).toEqual({fixture:true});
  });
});
async function failed(error){
  const binding={run:vi.fn(async()=>{throw error;})},ai=createPreparationBindingAi(binding);
  const first=await ai.request(request).catch(value=>value);
  const second=await ai.request({...request,phase:'review'}).catch(value=>value);
  expect(second).toBe(first);expect(binding.run).toHaveBeenCalledOnce();
  expect(JSON.stringify(first)).not.toMatch(/private|secret|deadbeef|https:/);
  return first;
}

describe('Native preparation provider error classification',()=>{
  it('keeps explicit temporary capacity despite quota-like digits in a request ID',async()=>{
    const error=await failed(Object.assign(Error('Capacity temporarily exceeded (deadbeef-4006-4abc-acde-123456789abc)'),
      {code:3040,status:429}));
    expect(error).toMatchObject({message:'ai_http_429',httpStatus:429,providerCode:3040});
  });
  it.each([3036,4006,402])('retains a true structured quota code%s without retaining provider text',async code=>{
    const error=await failed(Object.assign(Error('3040: private provider details'),{code,status:429}));
    expect(error).toMatchObject({message:'ai_quota_exceeded',httpStatus:429,providerCode:code});
  });
  it('keeps HTTP402 authoritative even when another structured code is supplied',async()=>{
    const error=await failed(Object.assign(Error('private provider details'),{code:3040,status:402}));
    expect(error).toMatchObject({message:'ai_quota_exceeded',httpStatus:402,providerCode:402});
  });
  it.each([3036,4006,3040])('recognizes only the documented leading message code%s when structured code is absent',async code=>{
    const error=await failed(Error(`${code}: private provider description with request secret-4006`));
    expect(error).toMatchObject({message:code===3040?'ai_http_429':'ai_quota_exceeded',
      httpStatus:code===3040?429:null,providerCode:code});
  });
  it.each([
    'request private-3036 failed','private provider (4006)', '3036-private-request',
    '4006 request failed','x3036: private provider details','3040:private details',
    'private provider\n3036: private details',
  ])('does not infer a provider code from arbitrary text%s',async message=>{
    const error=await failed(Error(message));
    expect(error.message).toBe('daily_preparation_unavailable');expect(error).not.toHaveProperty('providerCode');
  });
  it('lets an unknown structured code override a quota-like message prefix',async()=>{
    const error=await failed(Object.assign(Error('3036: private provider details'),{code:9999,status:400}));
    expect(error).toMatchObject({message:'ai_http_400',httpStatus:400});
    expect(error).not.toHaveProperty('providerCode');
    expect(error).not.toHaveProperty('providerDiagnosticCode');
  });
  it('accepts structured cause codes but never copies the cause or its message',async()=>{
    const error=await failed(Object.assign(Error('private outer error with request 3036'),
      {cause:{code:'3040',message:'private inner error'},statusCode:429}));
    expect(error).toMatchObject({message:'ai_http_429',httpStatus:429,providerCode:3040});
    expect(error).not.toHaveProperty('cause');
  });
  it('keeps an unclassified429 stopped without manufacturing capacity evidence',async()=>{
    const error=await failed(Object.assign(Error('request secret-3036 unavailable'),{status:429}));
    expect(error).toMatchObject({message:'ai_http_429',httpStatus:429});expect(error).not.toHaveProperty('providerCode');
  });
  it('retains the quota code from the result envelope when capacity and quota are both present',async()=>{
    const binding={run:vi.fn(async()=>({status:429,errors:[{code:3040},{code:3036,message:'private provider text'}]}))};
    const error=await createPreparationBindingAi(binding).request(request).catch(value=>value);
    expect(error).toMatchObject({message:'ai_quota_exceeded',httpStatus:429,providerCode:3036});
    expect(JSON.stringify(error)).not.toContain('private');
  });
});

describe('Bounded provider rejection diagnostics',()=>{
  it.each(['prefix','code','cause'])('classifies verified runtime8005 through%s without quota or source text',async location=>{
    const source=location==='prefix'?Error('8005: private upstream details'):
      Object.assign(Error('private upstream details'),location==='code'?{code:8005}:{cause:{code:'8005'}});
    const error=await failed(source);
    expect(error).toMatchObject({message:'ai_http_500',httpStatus:500,providerDiagnosticCode:8005});
    expect(error).not.toHaveProperty('providerCode');
  });
  const official=[
    [5007,400],[5004,400],[3039,400],[3003,400],
    [5018,403],[5016,403],[3023,403],[3041,403],[5035,403],
    [5019,405],[5005,405],[3042,404],[5028,410],[3006,413],[3007,408],[3008,408],
  ];
  it.each(official)('recognizes documented leading code%s without retaining provider text',async(code,httpStatus)=>{
    const error=await failed(Object.assign(Error(`${code}: private source URL https://secret.example/`),{name:'InferenceUpstreamError'}));
    expect(error).toMatchObject({message:`ai_http_${httpStatus}`,httpStatus,
      providerDiagnosticCode:code,providerErrorClass:'InferenceUpstreamError'});
    expect(error).not.toHaveProperty('providerCode');
  });
  it.each(['code','cause'])('accepts a known structured numeric%s and ignores misleading message digits',async location=>{
    const fields=location==='code'?{code:'3042'}:{cause:{code:'3042',message:'private'}};
    const error=await failed(Object.assign(Error('3036: private'),fields));
    expect(error).toMatchObject({message:'ai_http_404',httpStatus:404,providerDiagnosticCode:3042});
    expect(error).not.toHaveProperty('providerCode');
  });
  it.each(['request-3042-failed','private 3042: details','3042-private','3042:private','\n3042: private','9999: private'])
    ('does not infer a code from untrusted digits%s',async message=>{
      const error=await failed(Error(message));
      expect(error.message).toBe('daily_preparation_unavailable');expect(error).not.toHaveProperty('providerDiagnosticCode');
    });
  it.each([401,404,422,500,502,503,504,522])('retains actual HTTP%s without inventing a numeric provider code',async status=>{
    const error=await failed(Object.assign(Error('private'),{status}));
    expect(error).toMatchObject({message:`ai_http_${status}`,httpStatus:status});
    expect(error).not.toHaveProperty('providerCode');expect(error).not.toHaveProperty('providerDiagnosticCode');
  });
  it('lets observed429 override a mapped400 without labeling it capacity',async()=>{
    const error=await failed(Object.assign(Error('private'),{code:5007,status:429}));
    expect(error).toMatchObject({message:'ai_http_429',httpStatus:429,providerDiagnosticCode:5007});
    expect(error).not.toHaveProperty('providerCode');
  });
  it.each([[{code:3036},'ai_quota_exceeded',3036],[{code:3040,status:429},'ai_http_429',3040],
    [{code:5007,status:402},'ai_quota_exceeded',402]])('does not replace authoritative provider rejection with an abort name',async(fields,reason,code)=>{
    const error=await failed(Object.assign(Error('private'),{name:'TimeoutError',...fields}));
    expect(error).toMatchObject({message:reason,providerCode:code});
  });
  it.each([['TimeoutError','ai_request_timeout'],['AbortError','ai_request_aborted']])
    ('classifies%s without a raw exception message',async(name,reason)=>{
      const error=await failed(new DOMException('private upstream details',name));
      expect(error).toMatchObject({message:reason,httpStatus:null,providerErrorClass:name});
    });
  it('classifies the real own-signal timeout even when it wins the timer race',async()=>{
    const binding={run:vi.fn((model,input,{signal})=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    }))};
    const ai=createPreparationBindingAi(binding,{timeoutMs:5});
    await expect(ai.request(request)).rejects.toThrow('ai_request_timeout');
    await expect(ai.request(request)).rejects.toThrow('ai_request_timeout');
    expect(binding.run).toHaveBeenCalledOnce();
  });
  it('keeps the existing timeout when the binding ignores cancellation',async()=>{
    const binding={run:vi.fn(()=>new Promise(()=>{}))};
    await expect(createPreparationBindingAi(binding,{timeoutMs:5}).request(request)).rejects.toThrow('ai_request_timeout');
    expect(binding.run).toHaveBeenCalledOnce();
  });
  it('ignores stale shared binding metadata and never copies a private error name',async()=>{
    const binding={lastRequestHttpStatusCode:402,lastRequestInternalStatusCode:3036,lastRequestId:'private',
      run:vi.fn(async()=>{throw Object.assign(Error('private'),{name:'secret source name'});})};
    const error=await createPreparationBindingAi(binding).request(request).catch(value=>value);
    expect(error).toMatchObject({message:'daily_preparation_unavailable',httpStatus:null,providerErrorClass:'unknown'});
    expect(error).not.toHaveProperty('providerCode');expect(error).not.toHaveProperty('providerDiagnosticCode');
    expect(JSON.stringify(error)).not.toMatch(/private|secret|source/);
  });
  it.each([
    [{status:404,errors:[{code:3042,message:'private'}]},'ai_http_404',3042],
    [{error:{code:3007,message:'private'}},'ai_http_408',3007],
    [{status:500,errors:[{code:8005,message:'private'}]},'ai_http_500',8005],
    [{status:503,errors:[{code:9999,message:'private'}]},'ai_http_503',undefined],
  ])('classifies explicit nonquota error envelopes before model parsing',async(result,reason,code)=>{
    const error=await createPreparationBindingAi({run:async()=>result}).request(request).catch(value=>value);
    expect(error.message).toBe(reason);expect(error.providerDiagnosticCode).toBe(code);
    expect(error).not.toHaveProperty('providerCode');expect(JSON.stringify(error)).not.toContain('private');
  });
  it.each(['draft','review'])('preserves%s input, cancellation and result parsing without enabling raw or rejectIfBusy modes',async phase=>{
    const args={phase,messages:[{role:'user',content:'Offline fixture'}]},expected=dailyNewsModelRequest(args);
    const binding={run:vi.fn(async()=>phase==='draft'?{status:'completed',output_text:'{"fixture":true}'}:{response:{fixture:true}})};
    expect(await createPreparationBindingAi(binding).request(args)).toEqual({fixture:true});
    expect(binding.run).toHaveBeenCalledWith(expected.model,expected.input,{signal:expect.any(AbortSignal)});
    expect(Object.keys(binding.run.mock.calls[0][2])).toEqual(['signal']);
  });
});

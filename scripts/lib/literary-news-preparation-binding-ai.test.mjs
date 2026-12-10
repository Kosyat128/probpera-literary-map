import {describe,it,expect,vi} from 'vitest';
import {createPreparationBindingAi} from './literary-news-preparation-binding-ai.mjs';

const request={phase:'draft',messages:[]};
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
    const error=await failed(Object.assign(Error('3036: private provider details'),{code:5007,status:400}));
    expect(error).toMatchObject({message:'daily_preparation_unavailable',httpStatus:400});
    expect(error).not.toHaveProperty('providerCode');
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

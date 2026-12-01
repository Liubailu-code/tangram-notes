import { existsSync, readFileSync } from 'node:fs';

export const defaultProcessing={enabled:false,dailyRequests:50,maxInputChars:200000,maxVideoSeconds:1800,chunkChars:7000,maxChapters:32,maxRetryAttempts:3,lockTimeoutMs:5000,visionProfileId:null,textProfileId:null,asrProfileId:null,asrBaseUrl:'https://dashscope.aliyuncs.com/api/v1',asrModel:'paraformer-v2'};
export function loadProcessingConfig(path) {
  if(!existsSync(path))return {...defaultProcessing};
  let value;try{value=JSON.parse(readFileSync(path,'utf8'));}catch{throw new Error('processing.json 无法读取，原配置已保留');}
  const c={...defaultProcessing,...value};
  for(const [key,min,max] of [['dailyRequests',1,1000],['maxInputChars',1000,1000000],['maxVideoSeconds',60,14400],['chunkChars',1000,12000],['maxChapters',1,100],['maxRetryAttempts',1,10],['lockTimeoutMs',1000,60000]]) {
    if(!Number.isInteger(c[key]) || c[key]<min || c[key]>max)throw new Error('处理限额配置无效：'+key);
  }
  return c;
}

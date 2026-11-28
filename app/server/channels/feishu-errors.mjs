const MAX_ERROR_BYTES=16384;

export class FeishuOperationError extends Error {
  constructor(info) {super(info.userMessage);this.name='FeishuOperationError';this.info=info;}
}

export function describeFeishuFailure(error) {
  if(error instanceof FeishuOperationError)return error.info;
  if(error?.message==='image_limit')return {kind:'image_limit',retryable:false,userMessage:'图片超过 10MB，尚未保存。请压缩图片后重新发送。'};
  if(error?.code==='invalid_image')return {kind:'invalid_image',retryable:false,userMessage:'图片格式无法识别，尚未保存。请发送 PNG、JPEG、GIF、WebP 或 BMP 图片。'};
  return {kind:'capture_failed',retryable:true,userMessage:'这条内容暂未完成收录，原图可能尚未保存。请稍后重试；服务端已保留收集请求。'};
}

// SDK binary endpoints return JSON error bodies as streams. Read only a bounded error
// response; never persist raw messages, request headers, tokens or the Axios object.
export async function normalizeFeishuResourceError(error) {
  if(error instanceof FeishuOperationError)return error;
  let data=error?.response?.data;
  if(data && typeof data[Symbol.asyncIterator]==='function') {
    const chunks=[];let length=0;
    const timer=setTimeout(()=>data.destroy?.(),2000);
    try {
      for await(const chunk of data){length+=chunk.length;if(length>MAX_ERROR_BYTES){data.destroy?.();break;}chunks.push(Buffer.from(chunk));}
      data=Buffer.concat(chunks).toString('utf8');
    } catch {data=null;} finally {clearTimeout(timer);}
  }
  if(Buffer.isBuffer(data))data=data.toString('utf8');
  if(typeof data==='string'){try {data=JSON.parse(data);} catch {data=null;}}
  const apiCode=Number(data?.code)||null, httpStatus=Number(error?.response?.status)||null;
  if(apiCode===99991672) return new FeishuOperationError({
    kind:'missing_message_read_permission',apiCode,httpStatus,retryable:false,
    userMessage:'图片尚未下载到服务器：飞书应用缺少消息读取权限（99991672）。请在应用身份权限中添加 im:message:readonly，并发布新版本；之后可重试原来的图片。已开通接口支持的其他消息读取权限时也可使用。'
  });
  return new FeishuOperationError({...describeFeishuFailure(error),apiCode,httpStatus});
}

// Small deterministic navigation vocabulary. Unmatched text remains source material.
const NUMBERS={一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};
export function navigationText(input) {
  const text=input.trim().replace(/[。！!？?]+$/,'');
  if(/^(菜单|首页|开始|你好|帮助|help)$/i.test(text))return '帮助';
  if(/^(怎么用|使用说明)$/.test(text))return '使用说明';
  if(/^(浏览笔记|更多功能|搜索笔记|搜索结果 [a-f0-9]{64} \d+)$/.test(text))return text;
  if(/^(?:请)?(?:给我)?(?:看看?|查看|显示|打开)?(?:我的)?(?:最近|最新)(?:的)?(?:笔记|内容|收藏)?$/.test(text))return '最近';
  if(/^(?:请)?(?:看看?|查看|显示|打开)?(?:我的)?(?:知识树|知识结构|知识目录|分类|全部分类)$/.test(text))return '知识树';
  if(/^(?:看看?|查看|显示|打开)?(?:我的)?(?:未归类|收件箱)(?:的)?(?:笔记|内容)?$/.test(text))return '未归类';
  if(/^(返回|返回上一级|上一级)$/.test(text))return '上一级';
  if(/^(?:看看?|查看|显示)?(?:这条笔记的|这张图的)?(?:图片|原图|截图)$/.test(text))return '图片';
  if(/^(?:看看?|查看|显示)?(?:这条笔记的|这张图的)?(?:配文|附带文字|附文|原文)$/.test(text))return '配文';
  if(/^(?:重新|帮我)?整理(?:一下|这条笔记)?$/.test(text))return '整理';
  if(/^(?:新建|新增|添加|写)(?:一条|一篇|个)?笔记$/.test(text))return '新增笔记';
  if(/^(?:编辑|修改)(?:这条|当前)?笔记$/.test(text))return '编辑';
  if(/^(?:修改标题|改标题|重命名)$/.test(text))return '改标题';
  if(/^(?:修改正文|编辑正文|替换正文)$/.test(text))return '改正文';
  if(/^(?:删除)(?:这条|当前)?(?:笔记)?$/.test(text))return '删除';
  if(/^(?:给)?(?:这条|当前)?(?:笔记)?(?:归类|分类)$/.test(text)&&text!=='分类')return '归类';
  if(/^(?:回收站|已删除的笔记|删除的笔记)$/.test(text))return '回收站';
  const open=/^(?:打开|查看|读|看看?)\s*(?:第)?([一二两三四五六七八九十]|\d{1,2})(?:条|篇|个)?$/.exec(text);
  if(open)return '打开：'+(NUMBERS[open[1]]||Number(open[1]));
  const search=/^(?:查找|搜索|搜一下|找一下|搜|找)[：:\s]*(.+)$/.exec(text);
  if(search)return '查找：'+search[1].trim();
  return input.trim();
}

export const homeButtons=[['浏览笔记','浏览笔记'],['新增笔记','新增笔记'],['更多功能','更多功能']];
export const homeLink=['回到首页','帮助'];
export const buttonGroup=(title,buttons,columns=2)=>({title,buttons,columns});
export function noteButtons(id) {
  return [['编辑笔记','编辑 '+id],['查看资料','资料 '+id],['更多操作','笔记更多 '+id]];
}
export function navigationCard(title,text,buttons=homeButtons) {
  const elements=[{tag:'div',text:{tag:'plain_text',content:text}}];
  const groups=buttons.some(v=>!Array.isArray(v))?buttons:[buttonGroup('',buttons)],seen=new Set();
  // Group actions by task. Explicit IDs keep old cards independent of the latest list.
  for(const group of groups){
    const items=group.buttons.filter(([,command])=>{if(seen.has(command))return false;seen.add(command);return true;});
    if(!items.length)continue;
    elements.push({tag:'hr'});
    if(group.title)elements.push({tag:'div',text:{tag:'plain_text',content:group.title}});
    const columns=Math.max(1,Math.min(3,group.columns||2));
    for(let i=0;i<items.length;i+=columns)elements.push({tag:'action',actions:items.slice(i,i+columns).map(([label,command,type='default'])=>({tag:'button',text:{tag:'plain_text',content:Array.from(label).slice(0,45).join('')},type,value:{command}}))});
  }
  return {config:{wide_screen_mode:true},header:{title:{tag:'plain_text',content:title.slice(0,80)},template:'blue'},elements};
}

export function allowedCardCommand(text) {
  return typeof text==='string'&&text.length<=240&&(/^(?:帮助|浏览笔记|更多功能|使用说明|搜索笔记|搜索结果 [a-f0-9]{64} \d+|章节目录 [A-Za-z0-9_:-]+ \d+|最近(?: \d+)?|未归类(?: \d+)?|知识树(?: \d+)?|浏览[：: ]+[A-Za-z0-9_:-]+(?: \d+)?|阅读 [A-Za-z0-9_:-]+ (?:body|caption|images|materials|draft|chapter) \d+ \d+|(?:打开|目录|资料|笔记更多|新增菜单|配文|图片|原始材料|整理|状态|草稿|采纳草稿)[：: ]+[A-Za-z0-9_:-]+|下一页|上一页|上一级)$/.test(text)||/^(?:(?:编辑|改标题|改正文|追加正文|归类|删除) [A-Za-z0-9_:-]+|新增笔记(?: [A-Za-z0-9_:-]+)?|新建分类(?: [A-Za-z0-9_:-]+)?(?: [a-f0-9]{64})?|(?:保存操作|重填操作|取消操作|恢复操作) [a-f0-9]{64}|分类浏览 [a-f0-9]{64} [A-Za-z0-9_:-]+ \d+|分类提交 [a-f0-9]{64} [A-Za-z0-9_:-]+|回收站(?: \d+)?)$/.test(text));
}


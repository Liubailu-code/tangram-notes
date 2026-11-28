export const formatTime=seconds=>{const n=Math.max(0,Math.floor(seconds));return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(v=>String(v).padStart(2,'0')).join(':');};

export function buildSections(cues,chapters=[],{chunkChars=7000,maxChapters=32,duration=0}={}) {
  const all=cues.filter(c=>typeof c.text==='string'&&c.text.trim()).map((c,i)=>({...c,index:i}));
  if(!all.length)throw new Error('没有可供整理的正文或转写材料');
  const valid=chapters.filter(c=>c.title&&Number.isFinite(c.start)&&Number.isFinite(c.end)&&c.start>=0&&c.end>c.start&&(!duration||c.end<=duration+2)).sort((a,b)=>a.start-b.start);
  const groups=[];let current=null;
  for(const cue of all) {
    const chapter=valid.find(c=>cue.start>=c.start&&cue.start<c.end);
    const key=chapter?valid.indexOf(chapter):-1;
    if(!current||current.key!==key||current.text.length+cue.text.length>chunkChars) {
      current={key,title:chapter?.title||'自动划分章节',origin:chapter?'original':'automatic',start:cue.start,end:cue.end,text:'',indices:[]};groups.push(current);
    }
    current.text+=(current.text?'\n':'')+cue.text;current.end=cue.end;current.indices.push(cue.index);
  }
  if(groups.length>maxChapters)throw new Error('材料超出单次章节配额，原始材料已保留，请提高配额或分段处理');
  const coverage=groups.flatMap(g=>g.indices);if(coverage.length!==all.length||new Set(coverage).size!==all.length)throw new Error('章节材料覆盖检查失败');
  return groups.map((g,i)=>({...g,title:g.origin==='automatic'?`第 ${i+1} 章（自动划分）`:g.title}));
}

export function splitPlainText(text,chunkChars=7000) {
  const chunks=[];let current='';
  for(const paragraph of String(text).split(/\n\n+/)) {
    const chars=Array.from(paragraph);
    for(let i=0;i<chars.length;i+=chunkChars){const part=chars.slice(i,i+chunkChars).join('');if(current.length+part.length>chunkChars){chunks.push(current);current='';}current+=(current?'\n\n':'')+part;}
  }
  if(current.trim())chunks.push(current);return chunks;
}

export function composeDetailedNote({title,url,basis,sections,drafts,overview=''}) {
  const timed=!!url;
  return `${url?`原视频：${url}\n\n`:''}材料范围：${basis}。${timed?'本次未分析视频画面。':''}\n\n`+
    (overview?`## 概览\n${overview}\n\n`:'')+`## 目录\n${sections.map((s,i)=>`${i+1}. ${s.title}${timed?`（${formatTime(s.start)}–${formatTime(s.end)}）`:''}`).join('\n')}\n\n`+
    sections.map((s,i)=>`## ${i+1}. ${s.title}\n${timed?`\n时间：${formatTime(s.start)}–${formatTime(s.end)}\n`:''}\n${drafts[i]}`).join('\n\n');
}

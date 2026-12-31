'use strict';
// The real picture-page Like markup and Share button renderer, styled by the pinned
// Shared CSS and the real Pics CSS. Pure presentation; no live picture, account,
// sharing, likes, agent action or other app logic is loaded.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const h=require('openvibe-shared/browser-harness');
const {BUILTIN_THEMES,deriveTokens}=require('openvibe-shared/builtin-themes');
const {shareButton,askAgent,render}=require('../server/render/html');
const glyphs=require('openvibe-shared/glyphs');
const root=path.join(__dirname,'..'),shared=path.dirname(require.resolve('openvibe-shared/serve'));
const read=p=>fs.readFileSync(p,'utf8');
const source=read(path.join(root,'server/pics/pages.js'));
const like=/<div class="ovp-pic-acts">\$\{pub \? html\x60([^\x60]+)\x60 : ''\}\$\{share\}/.exec(source)?.[1];
assert.ok(like,'the actual picture-page Like and Share row template');
const likeHtml=like.replace('${row.slug}','fixture').replace("${glyph('heart', 18)}",'<span class="ovp-glyph" aria-hidden="true">'+glyphs.svg('heart',{size:18})+'</span>').replace('${n.likes}','123');
assert.ok(!likeHtml.includes('${'),'the real Like template was filled only with dummy presentation values');
const share=render(shareButton({url:'https://fixture.invalid/picture',title:'Fixture',kind:'picture',id:'fixture'}));
const ask=render(askAgent({text:'Fixture',small:false}));
const css=['kit.css','kit-data.css','kit-layout.css','ov-small-actions.css','ov-glyphs.css'].map(n=>read(path.join(shared,n))).concat(['app.css','pics.css'].map(n=>read(path.join(root,'public/css',n)))).join('\n').replace(/@import[^;]+;/g,'');
const pageHtml=mode=>{
    const theme=BUILTIN_THEMES.find(t=>t.id===(mode==='light'?'paper':'vibe'));
    const tokens=Object.entries(deriveTokens(theme.variables,theme.mode)).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-theme-mode="${mode}" data-ov-motion="off"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>${css}\n:root{${tokens};color-scheme:${mode}}</style></head><body><main class="page ovp-page"><article class="ovp-picture"><div class="ovp-pic-bar"><div class="ovp-pic-who"><span class="ovp-pic-av">F</span><span class="ovp-pic-who-txt"><b>Fixture</b><small>3 views</small></span></div><div class="ovp-pic-acts">${likeHtml}${share}${ask}</div></div></article><div id="outside">${share}</div></main></body></html>`;
};
const measure=`(() => {
 const row=document.querySelector('.ovp-pic-acts'),r=row.getBoundingClientRect();
 const like=row.querySelector('.ovp-like'),share=row.querySelector('[data-ov-share-sheet]');
 const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');
 const rgba=s=>{ctx.clearRect(0,0,1,1);ctx.fillStyle='#123456';ctx.fillStyle=s;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];};
 const lum=a=>a.slice(0,3).map(x=>{x/=255;return x<=.04045?x/12.92:Math.pow((x+.055)/1.055,2.4);}).reduce((n,x,i)=>n+x*[.2126,.7152,.0722][i],0);
 const style=n=>{const c=getComputedStyle(n),b=n.getBoundingClientRect(),paper=rgba(c.backgroundColor),ink=rgba(c.color),line=rgba(c.borderTopColor),a=lum(paper),d=lum(ink);return {paper,ink,line,outline:c.outlineStyle,outlineWidth:parseFloat(c.outlineWidth),cursor:c.cursor,opacity:c.opacity,w:b.width,h:b.height,left:b.left,right:b.right,ratio:(Math.max(a,d)+.05)/(Math.min(a,d)+.05)}};
 const c=getComputedStyle(row),out=getComputedStyle(document.querySelector('#outside [data-ov-share-sheet]'));
 return {like:style(like),share:style(share),row:[r.left,r.right],viewport:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,
    tokens:['--ov-row-paper','--ov-row-ink','--ov-row-line'].map(k=>c.getPropertyValue(k).trim()),
    outside:['--ov-row-paper','--ov-row-ink','--ov-row-line'].map(k=>out.getPropertyValue(k).trim())};
})()`;
const equalPalette=(a,b,label)=>assert.deepEqual([a.paper,a.ink,a.line],[b.paper,b.ink,b.line],label);
(async()=>{
 if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){
    if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('pics-action-row-colours: Chrome required');
    console.log('pics-action-row-colours: skipped (no Chrome)');return;
 }
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'pics-action-row-colours-'));
 const browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try{
  for(const width of [390,1280])for(const mode of ['dark','light']){
   const context=await browser.newContext(),p=await h.openPage(browser,context,{width,height:800});
   try{
    await p.goto('data:text/html;base64,'+Buffer.from(pageHtml(mode)).toString('base64'));
    const initial=await p.evaluate(measure);
    equalPalette(initial.like,initial.share,`${width}/${mode} quiet Like and Share match`);
    assert.ok(initial.tokens.every(Boolean)); assert.deepEqual(initial.outside,['','',''],'unrelated Share keeps its own palette');
    assert.equal(initial.scroll,initial.viewport,'no overflow');
    for(const c of [initial.like,initial.share]){assert.ok(c.w>=44&&c.h>=44&&c.left>=initial.row[0]-.5&&c.right<=initial.row[1]+.5);assert.ok(c.ratio>=4.5);}
    await p.send('DOM.enable');await p.send('CSS.enable');
    const {root:docRoot}=await p.send('DOM.getDocument');
    const {nodeIds}=await p.send('DOM.querySelectorAll',{nodeId:docRoot.nodeId,selector:'.ovp-pic-acts > .ovp-like, .ovp-pic-acts > [data-ov-share-sheet]'});
    assert.equal(nodeIds.length,2);
    for(const pseudo of [['hover'],['hover','active'],['focus-visible']]){
     for(const nodeId of nodeIds) await p.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:pseudo});
     const st=await p.evaluate(measure);
     equalPalette(st.like,st.share,pseudo.join('+'));
     for(const c of [st.like,st.share]){assert.ok(c.ratio>=4.5);if(pseudo[0]==='focus-visible')assert.ok(c.outline!=='none'&&c.outlineWidth>=2);}
     for(const nodeId of nodeIds)await p.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[]});
    }
    for(const [attr,value,cursor] of [['aria-disabled','true','default'],['aria-busy','true','progress']]){
     await p.evaluate(`document.querySelectorAll('.ovp-pic-acts > .ovp-like,.ovp-pic-acts > [data-ov-share-sheet]').forEach(b=>b.setAttribute('${attr}','${value}'));true`);
     const st=await p.evaluate(measure);equalPalette(st.like,st.share,attr);
     for(const c of [st.like,st.share]){assert.equal(c.cursor,cursor);assert.ok(c.ratio>=4.5);assert.equal(c.opacity,'1');}
     await p.evaluate(`document.querySelectorAll('.ovp-pic-acts > .ovp-like,.ovp-pic-acts > [data-ov-share-sheet]').forEach(b=>b.removeAttribute('${attr}'));true`);
    }
    await p.evaluate("document.querySelector('.ovp-like').setAttribute('aria-pressed','true');true");
    const liked=await p.evaluate(measure);assert.notDeepEqual(liked.like.paper,initial.like.paper,'liked still pink');equalPalette(liked.share,initial.share,'Like state leaves Share quiet');
    await p.evaluate("document.querySelector('.ovp-like').setAttribute('aria-pressed','false');true");
    // Native keyboard activation and mobile touch are on an inert button only.
    await p.evaluate("window.pressed=0;document.querySelector('.ovp-pic-acts [data-ov-share-sheet]').addEventListener('click',()=>window.pressed++);true");
    for(let i=0;i<2;i++)for(const type of ['keyDown','keyUp'])await p.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
    assert.equal(await p.evaluate("document.activeElement.matches('.ovp-pic-acts [data-ov-share-sheet]')"),true);
    for(const type of ['keyDown','keyUp'])await p.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
    await h.eventually(async()=>assert.equal(await p.evaluate('window.pressed'),1));
    if(width===390){
      await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
      const point=await p.evaluate("(() => {const r=document.querySelector('.ovp-pic-acts [data-ov-share-sheet]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
      await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await h.eventually(async()=>assert.equal(await p.evaluate('window.pressed'),2));
    }
    await p.send('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'}]});
    const forced=await p.evaluate(measure);equalPalette(forced.like,forced.share,'forced colours');
    for(const c of [forced.like,forced.share])assert.ok(c.ratio>=4.5);
    console.log(width,mode,JSON.stringify({like:initial.like,share:initial.share,forced:[forced.like.ratio,forced.share.ratio],overflow:initial.scroll-initial.viewport}));
   }finally{await p.close();await context.dispose();}
  }
 }finally{await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
 console.log('pics-action-row-colours: four cells and all state controls passed');
})().catch(error=>{console.error(error);process.exitCode=1});

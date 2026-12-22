window.__ModuleLoader__.load({
  id: 'dsh-project-plugins',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'project-plugins'
    const messages = {
      en: {
        title:'Trust project plugins?',
        warning:'Code from .dsh/cordis.patch.yml can run with DSH privileges, including after future project changes.',
        note:'Both decisions are saved to this profile. If you decline, the session starts without project plugins.',
        deny:'Do not trust', allow:'Trust and start', skip:'Skip once', error:'Could not save your decision. Retry or skip this time.'
      }
    }
    async function send(choice,id,signal) {
      return fetch('/api/project-plugins/trust',{method:'POST',credentials:'same-origin',signal,
        headers:{'content-type':'application/json','x-project-plugins-ui':'1'},body:JSON.stringify({choice,id})})
    }
    return {
      inject:['slots','locale'],
      apply(ctx) {
        ctx.effect(()=>ctx.locale.register(ns,messages))
        function Trust() {
          const [item,setItem]=React.useState(null)
          const [busy,setBusy]=React.useState(false)
          const [error,setError]=React.useState(false)
          const ref=React.useRef(null)
          React.useEffect(()=>{
            if(busy)return
            const controller=new AbortController()
            let timer
            async function poll(){
              try {
                if(document.visibilityState==='visible'){
                  const response=await send('poll',undefined,controller.signal)
                  if(response.ok){
                    const next=await response.json()
                    if(!controller.signal.aborted && next.id!==item?.id){
                      setError(false); setItem(next.id?next:null)
                    }
                  }
                }
              }catch{}finally{if(!controller.signal.aborted)timer=setTimeout(poll,1500)}
            }
            poll()
            return ()=>{controller.abort();clearTimeout(timer)}
          },[busy,item?.id])
          React.useEffect(()=>{
            const el=ref.current
            if(!el)return
            if(!el.open)el.showModal()
            return ()=>{if(el.open)el.close()}
          },[item?.id])
          if(!item)return null
          const t=ctx.locale.bind(ns)
          async function choose(choice){
            if(busy)return
            setBusy(true)
            try {
              const response=await send(choice,item.id,AbortSignal.timeout(12000))
              if(response.ok || response.status===409)setItem(null)
              else setError(true)
            }catch{setError(true)}finally{setBusy(false)}
          }
          const button=choice=>h('button',{type:'button',disabled:busy,onClick:()=>choose(choice),style:{
            padding:'9px 13px',border:'1px solid #8886',borderRadius:8,font:'inherit',cursor:'pointer',
            background:choice==='allow'?'#176354':'transparent',color:choice==='allow'?'white':'inherit'
          }},t(choice))
          return h('dialog',{ref,'aria-label':t('title'),onCancel:e=>{e.preventDefault();choose('skip')},
            style:{margin:'auto',padding:24,width:'min(490px,92vw)',border:'1px solid #8886',borderRadius:16,
              background:'Canvas',color:'CanvasText',boxShadow:'0 12px 64px #0004',lineHeight:1.5,pointerEvents:'auto'}},
            h('h2',{style:{fontSize:19,fontWeight:650,marginBottom:12}},t('title')),
            h('code',{dir:'ltr',style:{display:'block',overflowWrap:'anywhere',padding:12,borderRadius:8,background:'#8882'}},item.root.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))),
            h('p',{style:{margin:'14px 0'}},t('warning')),h('p',null,t('note')),
            error&&h('p',{role:'alert'},t('error')),
            h('div',{style:{display:'flex',gap:8,flexWrap:'wrap',justifyContent:'flex-end',marginTop:20}},button('skip'),button('deny'),button('allow')))
        }
        ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'project-plugins.trust'},Trust))
      }
    }
  }
})

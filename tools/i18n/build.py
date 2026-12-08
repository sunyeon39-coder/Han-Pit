import json,sys,re,importlib.util,os
D=os.path.dirname(__file__)
keys=sorted(json.load(open(os.path.join(D,'pieces.json'))))
T={}
for n in ('t1','t2','t3'):
    spec=importlib.util.spec_from_file_location(n,os.path.join(D,n+'.py')); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    T.update(m.T)
    if n=='t3': SKIP=m.SKIP; EXTRA=m.EXTRA
out={}
missing=[]
for i,k in enumerate(keys):
    if i in SKIP: continue
    if i not in T: missing.append(i); continue
    en,ja=T[i]
    # placeholder sanity
    ph=set(re.findall(r'\{\d+\}',k))
    for t in (en,ja):
        if set(re.findall(r'\{\d+\}',t))!=ph and k not in ('{0}년','{0}월'):
            print('PH MISMATCH',i,repr(k),repr(t))
    out[k]=[en,ja]
for k,v in EXTRA.items(): out.setdefault(k,list(v))
print('missing',missing,'entries',len(out))
js='window.HANPIT_I18N_DICT='+json.dumps(out,ensure_ascii=False,separators=(',',':'))+';\n'
open(sys.argv[1],'w').write('/* 자동 생성 — 한국어 문구 → [English, 日本語]. scratchpad i18n/build.py */\n'+js)

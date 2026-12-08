import os,re,json,sys
ROOT=os.path.expanduser('~/Downloads/public')
HANG=re.compile(r'[가-힣]')

def scan_js(src):
    """yield (kind, text) for string literals; templates have ${} replaced by \x00 markers."""
    i=0;n=len(src);out=[]
    def read_template(i):
        # src[i]=='`'
        i+=1;buf=[];
        while i<n:
            c=src[i]
            if c=='\\': buf.append(src[i:i+2]);i+=2;continue
            if c=='`': return i+1,''.join(buf)
            if c=='$' and i+1<n and src[i+1]=='{':
                # skip balanced expr, but collect nested templates
                depth=1;i+=2
                while i<n and depth:
                    c2=src[i]
                    if c2=='`':
                        i,inner=read_template(i); out.append(inner); continue
                    if c2 in '"\'':
                        q=c2;j=i+1
                        while j<n and src[j]!=q:
                            if src[j]=='\\': j+=1
                            j+=1
                        out.append(src[i+1:j]); i=j+1; continue
                    if c2=='{': depth+=1
                    elif c2=='}': depth-=1
                    i+=1
                buf.append('\x00');continue
            buf.append(c);i+=1
        return i,''.join(buf)
    while i<n:
        c=src[i]
        if src.startswith('//',i):
            j=src.find('\n',i); i=n if j<0 else j; continue
        if src.startswith('/*',i):
            j=src.find('*/',i+2); i=n if j<0 else j+2; continue
        if c=='`':
            i,t=read_template(i); out.append(t); continue
        if c in '"\'':
            q=c;j=i+1
            while j<n and src[j]!=q and src[j]!='\n':
                if src[j]=='\\': j+=1
                j+=1
            out.append(src[i+1:j]); i=j+1; continue
        i+=1
    return out

ATTR=re.compile(r'\b(?:title|placeholder|aria-label|alt|data-tip|label)\s*=\s*"([^"]*)"')
def pieces_from_markup(t):
    res=[]
    for m in ATTR.finditer(t): res.append(m.group(1))
    # remove tags
    body=re.sub(r'<[^>]*>','\x01',t)
    for p in body.split('\x01'): res.append(p)
    return res

def norm(p):
    p=p.replace('\\n','\n')
    # split on newlines too (alert messages keep \n — keep as whole but also lines)
    p=p.strip()
    return p

allp={}
def add(p,src):
    p=norm(p)
    if not HANG.search(p): return
    # placeholders
    k=0
    def rep(m):
        nonlocal k
        s='{%d}'%k;k+=1;return s
    p2=re.sub('\x00',rep,p)
    p2=re.sub(r'\s+\n','\n',p2)
    if len(p2)>400: return
    allp.setdefault(p2,set()).add(src)

for root,_,fs in os.walk(os.path.join(ROOT,'js')):
    for f in fs:
        if not f.endswith('.js'): continue
        path=os.path.join(root,f); rel=os.path.relpath(path,ROOT)
        src=open(path).read()
        # drop console.* / throw new Error lines
        src=re.sub(r'console\.(log|warn|error|info|debug)\([^;]*\);','',src)
        for lit in scan_js(src):
            if not HANG.search(lit): continue
            for p in pieces_from_markup(lit):
                for line in p.split('\n') if '\x00' not in p and '<' not in p else [p]:
                    add(line,rel)
            # whole alert message also
            if '\\n' in lit and '<' not in lit:
                add(lit,rel)
for f in os.listdir(ROOT):
    if f.endswith('.html'):
        s=open(os.path.join(ROOT,f)).read()
        s=re.sub(r'<script[\s\S]*?</script>','',s); s=re.sub(r'<style[\s\S]*?</style>','',s); s=re.sub(r'<!--[\s\S]*?-->','',s)
        for p in pieces_from_markup(s): add(p,f)
keys=sorted(allp)
json.dump({k:sorted(v) for k,v in allp.items()},open(sys.argv[1],'w'),ensure_ascii=False,indent=0)
print(len(keys))

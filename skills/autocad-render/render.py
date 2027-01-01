import hashlib, math, re, subprocess, sys
from pathlib import Path
from PIL import Image, ImageChops

mode, stem = sys.argv[1:3]
assert re.fullmatch('cad_[a-f0-9]{16}',stem)
def digest(data): return hashlib.sha256(data).hexdigest()
def write(ext,data):
    with open(stem+ext,'xb') as f: f.write(data)

if mode=='pdf':
    import fitz
    from io import BytesIO
    src=Path(sys.argv[3])
    assert re.fullmatch(r'[a-zA-Z0-9_-]+\.png',str(src)) and not src.is_symlink() and src.stat().st_nlink==1
    data=src.read_bytes()
    assert digest(data)==sys.argv[4]
    with Image.open(BytesIO(data)) as original:
        w,h=original.size
        assert original.format=='PNG' and w*h<=16000000 and original.n_frames==1
        rgba=original.convert('RGBA')
        rgb=Image.new('RGB',(w,h),'white')
        rgb.paste(rgba,mask=rgba.getchannel('A'))
        stream=BytesIO();rgb.save(stream,format='PNG')
    W,H=(842,595) if w>=h else (595,842)
    doc=fitz.open(); page=doc.new_page(width=W,height=H)
    page.insert_image(fitz.Rect(22,22,W-22,H-22),stream=stream.getvalue(),keep_proportion=True)
    pdf=doc.tobytes(deflate=True)
    with fitz.open(stream=pdf,filetype='pdf') as check:
        assert len(check)==1 and len(check[0].get_images())==1
        image=fitz.Pixmap(check,check[0].get_images()[0][0])
        assert (image.width,image.height,image.samples)==(w,h,rgb.tobytes())
        box=check[0].get_image_rects(check[0].get_images()[0][0])[0]
        assert check[0].rect.contains(box) and abs(box.width/box.height/(w/h)-1)<.001
    write('.pdf',pdf);print('PDF_PIXELS_OK',digest(data));sys.exit()

assert mode in ('pline','frustum','contours') or re.fullmatch(r'polygons([1-9]|1[0-2])',mode)
pts=[(0,0),(50,0),(50,30),(100,30),(100,80),(30,80),(30,50),(0,50)]
if mode.startswith('polygons') or mode=='contours':
    count=7 if mode=='contours' else int(mode[8:]);cols=math.ceil(math.sqrt(count*1.6)) if count>1 else 1
    body='';edges=[];rings=[]
    for i in range(count):
        if mode=='contours':
            ring=[]
            for j in range(96):
                angle=math.pi*j/48
                radius=math.sqrt(8-i-1)*(1+.09*math.sin(3*angle)+.055*math.cos(5*angle))
                ring.append((63*radius*math.cos(angle),39*radius*math.sin(angle)))
            rings.append(ring)
            continue
        k=3+i;cx,cy=130*(i%cols),-130*(i//cols)
        ring=[(cx+50*math.sin(2*math.pi*j/k),cy+50*math.cos(2*math.pi*j/k)) for j in range(k)]
        rings.append(ring)
    xs,ys=zip(*(p for ring in rings for p in ring));width=max(xs)-min(xs);height=max(ys)-min(ys)
    for level,ring in enumerate(rings,1):
        ring=[(x-min(xs),y-min(ys)) for x,y in ring]
        if mode=='contours':body+=f'CECOLOR\n{[4,151,3,92,2,30,1][level-1]}\nELEVATION\n{level*10}\n'
        body+='PLINE\n'+''.join(f'{x:.5f},{y:.5f}\n' for x,y in ring+ring[:1])+'\n'
        edges.extend(zip(ring,ring[1:]+ring[:1]))
elif mode=='pline':
    body='PLINE\n'+''.join(f'{x},{y}\n' for x,y in pts)
    edges=list(zip(pts,pts[1:]));width,height=100,80
else:
    # Orthographic projection with sin(elevation)=0.3. Join ellipses at common tangents.
    y=40*math.sqrt(1-.3**2)
    s=9/y;c=math.sqrt(1-s*s)
    body=f'ELLIPSE\n-60,0\n60,0\n18\nELLIPSE\n-30,{y}\n30,{y}\n9\n'
    edges=[];width,height=120,y+27
    for sign in (-1,1):
        a,b=(sign*60*c,18*s),(sign*30*c,y+9*s)
        body+=f'LINE\n{a[0]},{a[1]}\n{b[0]},{b[1]}\n\n'
        edges.append((a,b))
    for radius,cy in [(60,0),(30,y)]:
        ring=[(radius*math.cos(i*math.pi/32),cy+.3*radius*math.sin(i*math.pi/32)) for i in range(65)]
        edges.extend(zip(ring,ring[1:]))
write('.scr',('OSMODE\n0\nCECOLOR\n4\n'+body).encode('ascii'))
driver=Path(__file__).resolve().parents[2]/'data/li-drivers/cad_job.py'
subprocess.run([sys.executable,'-I',str(driver),stem+'.scr'],check=True,timeout=49)
assert Path(stem+'.dwg').read_bytes()[:6]==b'AC1032'
raw=Path(stem+'.png').read_bytes()
im=Image.open(stem+'.png').convert('RGB');diff=ImageChops.difference(im,Image.new('RGB',im.size,im.getpixel((0,0))))
l,t,r,b=diff.getbbox();sx=(r-l-1)/width;sy=(b-t-1)/height
assert min(sx,sy)>1 and abs(sx/sy-1)<.025
for a,z in edges:
    for i in range(21):
        x,y0=[v+(w-v)*i/20 for v,w in zip(a,z)]
        u=round(l+sx*(x+(60 if mode=='frustum' else 0)));v=round(b-1-sy*(y0+(18 if mode=='frustum' else 0)))
        assert diff.crop((u-3,v-3,u+4,v+4)).getbbox(),(u,v)
print('CAD_SHAPE_OK',mode,digest(raw))

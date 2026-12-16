from PIL import Image, ImageDraw
import os
os.makedirs('icons', exist_ok=True)
def make(size, path, maskable=False):
    img = Image.new('RGB', (size, size), (11, 42, 74))
    d = ImageDraw.Draw(img)
    s = size/512
    # lighthouse
    d.polygon([(226*s,430*s),(286*s,430*s),(272*s,210*s),(240*s,210*s)], fill=(240,240,235))
    d.rectangle([232*s,300*s,280*s,340*s], fill=(200,40,40))
    d.rectangle([228*s,180*s,284*s,212*s], fill=(30,30,30))
    d.ellipse([242*s,140*s,270*s,175*s], fill=(255,210,60))
    d.polygon([(256*s,157*s),(430*s,90*s),(430*s,225*s)], fill=(255,225,120))
    d.polygon([(256*s,157*s),(82*s,90*s),(82*s,225*s)], fill=(255,225,120))
    # rising line
    pts=[(70*s,440*s),(170*s,390*s),(250*s,410*s),(350*s,320*s),(445*s,270*s)]
    d.line(pts, fill=(255,70,70), width=max(4,int(14*s)))
    img.save(path)
make(192,'icons/icon-192.png'); make(512,'icons/icon-512.png'); make(512,'icons/icon-maskable-512.png',True)
print('icons generated')

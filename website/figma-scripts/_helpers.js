// Shared helpers — inlined at the top of every numbered script so each runs standalone
// (Figma Scripter plugin or Claude via Figma MCP). Standard Plugin API only.
const O = {r:1,g:0.388,b:0.247}, C = {r:0.949,g:0.937,b:0.910}, K = {r:0.043,g:0.051,b:0.047}, S = {r:0.078,g:0.090,b:0.086}, E = {r:0.110,g:0.122,b:0.114};
const sol = (color, opacity=1) => ({ type:"SOLID", color, opacity });
const page = figma.currentPage;
const section = name => page.children.find(n => n.type==="SECTION" && n.name===name);
const comp = name => page.findOne(n => (n.type==="COMPONENT_SET" || n.type==="COMPONENT") && n.name===name);
const variant = (setName, variantName) => { const s = comp(setName); if (!s) throw new Error("Missing component: "+setName); if (s.type==="COMPONENT") return s; return s.children.find(c => c.name===variantName) || s.defaultVariant; };
const loadFonts = async () => { for (const st of ["Bold","Semi Bold","Medium","Regular"]) await figma.loadFontAsync({family:"Inter", style:st}); };
const txt = (chars, style, size, color, op=1, ls=0, lh) => { const t=figma.createText(); t.characters=chars; t.fontName={family:"Inter",style}; t.fontSize=size; t.letterSpacing={unit:"PERCENT",value:ls}; if(lh) t.lineHeight={unit:"PERCENT",value:lh}; t.fills=[sol(color,op)]; return t; };
const AL = (dir, p={}) => { const f=figma.createFrame(); f.layoutMode=dir; f.primaryAxisSizingMode="AUTO"; f.counterAxisSizingMode="AUTO"; f.fills=[]; for (const k in p) f[k]=p[k]; return f; };
const fixW = (f, w) => { f.counterAxisSizingMode = f.layoutMode==="VERTICAL" ? "FIXED" : "AUTO"; f.resize(w, f.height); f.primaryAxisSizingMode="AUTO"; if (f.layoutMode==="HORIZONTAL") { f.primaryAxisSizingMode="FIXED"; f.counterAxisSizingMode="AUTO"; f.resize(w, f.height); } return f; };
const glass = (f, radius=20, op=0.55, border=0.14) => { f.cornerRadius=radius; f.fills=[sol(S,op)]; f.strokes=[sol(C,border)]; f.strokeWeight=1; f.strokeAlign="INSIDE"; const e = figma.getLocalEffectStyles().find(s=>s.name==="Glass/Blur + Shadow"); if (e) f.effectStyleId=e.id; return f; };
const tint = (inst,color)=>inst.findAll(n=>n.type!=="INSTANCE").forEach(n=>{ if(n.strokes&&n.strokes.length) n.strokes=[sol(color)]; if(n.fills&&n.fills.length) n.fills=[sol(color)]; });
const setProp = (inst, prefix, value) => { const k = Object.keys(inst.componentProperties).find(k=>k.startsWith(prefix)); if (k) inst.setProperties({[k]: value}); };
const icon = (name, size=16, color=C) => { const i = comp("Icon/"+name).createInstance(); i.resize(size,size); tint(i, color); return i; };
const effect = name => figma.getLocalEffectStyles().find(s=>s.name===name);
const dashed = (d, color, op, dash=[6,8], w=1.25) => { const v = figma.createVector(); v.vectorPaths=[{windingRule:"NONE", data:d}]; v.strokes=[sol(color,op)]; v.strokeWeight=w; v.dashPattern=dash; v.strokeCap="ROUND"; v.fills=[]; return v; };
const layoutSet = (set, cols=4, gapX=24, gapY=24) => { let x=0,y=0,rowH=0,i=0; for (const ch of set.children) { if (i && i%cols===0) { x=0; y+=rowH+gapY; rowH=0; } ch.x=x; ch.y=y; x+=ch.width+gapX; rowH=Math.max(rowH,ch.height); i++; } let mx=0,my=0; for (const ch of set.children){ mx=Math.max(mx,ch.x+ch.width); my=Math.max(my,ch.y+ch.height);} set.resizeWithoutConstraints(mx+16,my+16); return set; };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
const group = (name, parent) => { const g = figma.createFrame(); g.name=name; g.resize(1440,1024); g.fills=[]; g.clipsContent=false; parent.appendChild(g); g.x=0; g.y=0; g.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; return g; };

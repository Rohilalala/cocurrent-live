// 06 — CONNECTION page (dark). Background: C:\Users\Moon\Downloads\2nd page.jpg (drop onto "Nature Image").
// Groups: Background · Overlay · Navigation · Hero · Content (anchor, nodes, paths, pills, readout) · Decorative
// ---- helpers (inlined from _helpers.js) ----
const O = {r:1,g:0.388,b:0.247}, C = {r:0.949,g:0.937,b:0.910}, K = {r:0.043,g:0.051,b:0.047}, S = {r:0.078,g:0.090,b:0.086}, E = {r:0.110,g:0.122,b:0.114};
const sol = (color, opacity=1) => ({ type:"SOLID", color, opacity });
const page = figma.currentPage;
const section = name => page.children.find(n => n.type==="SECTION" && n.name===name);
const comp = name => page.findOne(n => (n.type==="COMPONENT_SET" || n.type==="COMPONENT") && n.name===name);
const variant = (setName, variantName) => { const s = comp(setName); if (!s) throw new Error("Missing component: "+setName); if (s.type==="COMPONENT") return s; return s.children.find(c => c.name===variantName) || s.defaultVariant; };
const loadFonts = async () => { for (const st of ["Bold","Semi Bold","Medium","Regular"]) await figma.loadFontAsync({family:"Inter", style:st}); };
const txt = (chars, style, size, color, op=1, ls=0, lh) => { const t=figma.createText(); t.characters=chars; t.fontName={family:"Inter",style}; t.fontSize=size; t.letterSpacing={unit:"PERCENT",value:ls}; if(lh) t.lineHeight={unit:"PERCENT",value:lh}; t.fills=[sol(color,op)]; return t; };
const AL = (dir, p={}) => { const f=figma.createFrame(); f.layoutMode=dir; f.primaryAxisSizingMode="AUTO"; f.counterAxisSizingMode="AUTO"; f.fills=[]; for (const k in p) f[k]=p[k]; return f; };
const glass = (f, radius=20, op=0.55, border=0.14) => { f.cornerRadius=radius; f.fills=[sol(S,op)]; f.strokes=[sol(C,border)]; f.strokeWeight=1; f.strokeAlign="INSIDE"; const e = figma.getLocalEffectStyles().find(s=>s.name==="Glass/Blur + Shadow"); if (e) f.effectStyleId=e.id; return f; };
const tint = (inst,color)=>inst.findAll(n=>n.type!=="INSTANCE").forEach(n=>{ if(n.strokes&&n.strokes.length) n.strokes=[sol(color)]; if(n.fills&&n.fills.length) n.fills=[sol(color)]; });
const setProp = (inst, prefix, value) => { const k = Object.keys(inst.componentProperties).find(k=>k.startsWith(prefix)); if (k) inst.setProperties({[k]: value}); };
const icon = (name, size=16, color=C) => { const i = comp("Icon/"+name).createInstance(); i.resize(size,size); tint(i, color); return i; };
const effect = name => figma.getLocalEffectStyles().find(s=>s.name===name);
const dashed = (d, color, op, dash=[6,8], w=1.25) => { const v = figma.createVector(); v.vectorPaths=[{windingRule:"NONE", data:d}]; v.strokes=[sol(color,op)]; v.strokeWeight=w; v.dashPattern=dash; v.strokeCap="ROUND"; v.fills=[]; return v; };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
const group = (name, parent) => { const g = figma.createFrame(); g.name=name; g.resize(1440,1024); g.fills=[]; g.clipsContent=false; parent.appendChild(g); g.x=0; g.y=0; g.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; return g; };
// ---- script ----
await loadFonts();
const sec = section("CONNECTION");
if (sec.findOne(n=>n.name==="CONNECTION · Dark")) return "exists";
const f = figma.createFrame(); f.name="CONNECTION · Dark"; f.resize(1440,1024); f.clipsContent=true; f.fills=[sol(K)]; place(f, sec, 80, 100);
const gBg = group("Background", f), gOv = group("Overlay", f), gNav = group("Navigation", f), gHero = group("Hero", f), gContent = group("Content", f), gDeco = group("Decorative", f);
const img = figma.createRectangle(); img.name="Nature Image"; img.resize(1440,1024); img.fills=[sol(S)]; place(img, gBg, 0, 0); img.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; img.opacity=0.9;
const ov = figma.createRectangle(); ov.name="Dark Gradient Overlay"; ov.resize(1440,1024); ov.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; ov.fills=[{type:"GRADIENT_LINEAR", gradientTransform:[[0,1,0],[-1,0,1]], gradientStops:[{position:0,color:{...K,a:0.55}},{position:0.45,color:{...K,a:0.2}},{position:1,color:{...K,a:0.78}}]}]; place(ov, gOv, 0, 0);
const nav = variant("Global Navigation","State=Default").createInstance(); nav.name="Global Navigation"; place(nav, gNav, 80, 24); nav.constraints={horizontal:"STRETCH",vertical:"MIN"};
// Hero glass card — heading is rendered in code with React Bits DecryptedText (animateOn="view", revealDirection="center")
const card = AL("VERTICAL",{name:"Hero Glass Card", itemSpacing:18, paddingLeft:36, paddingRight:36, paddingTop:34, paddingBottom:36}); glass(card, 28, 0.42); place(card, gHero, 80, 128); card.counterAxisSizingMode="FIXED"; card.resize(640,10); card.primaryAxisSizingMode="AUTO";
const h = txt("Multiple agents.\nOne shared context.","Semi Bold",56,C,1,-2.5,104); h.name="Headline (DecryptedText · reveal driven by page scroll progress · revealDirection=center)"; card.appendChild(h); h.textAutoResize="HEIGHT"; h.layoutSizingHorizontal="FILL"; const i = h.characters.indexOf("shared context."); h.setRangeFills(i, i+15, [sol(O)]);
const sub = txt("Maya's agent pulls the launch context, hands Codex the release checklist, and briefs Sarah's Claude — each with a scoped slice of what its human can do. Nobody re-explained anything.","Regular",17,C,0.72,-0.3,155); card.appendChild(sub); sub.textAutoResize="HEIGHT"; sub.layoutSizingHorizontal="FILL";
// Content — stage on a 1440×620 grid offset by 400px
const SY = 404; const CX = 720, CY = SY + 330;
// paths (cream, dashed) — Claude's is the active (orange) flow
const paths = [["Path / Context → Codex", `M ${CX+60} ${CY-95} C ${CX+120} ${CY-240}, ${CX+200} ${CY-260}, 1060 ${SY+60}`, C, 0.35],["Path / Context → Claude (active)", `M ${CX+108} ${CY} C ${CX+200} ${CY-30}, ${CX+260} ${CY-10}, 1120 ${SY+330}`, O, 0.9],["Path / Context → OpenCode", `M ${CX+70} ${CY+90} C ${CX+120} ${CY+200}, ${CX+200} ${CY+220}, 1040 ${SY+560}`, C, 0.35],["Path / Sarah → Context", `M 470 ${SY+300} C 540 ${SY+290}, 580 ${SY+300}, ${CX-108} ${CY-10}`, C, 0.35],["Path / Maya → Context", `M 400 ${SY+540} C 520 ${SY+520}, 600 ${SY+480}, ${CX-70} ${CY+90}`, C, 0.35]];
const gPaths = AL("VERTICAL",{name:"Connection Paths"}); gPaths.layoutMode="NONE"; gPaths.resize(1440,1024); gPaths.fills=[]; gPaths.clipsContent=false; place(gPaths, gContent, 0, 0);
for (const [name, d, col, op] of paths) { const v = dashed(d, col, op, col===O?[2,6]:[6,8]); v.name=name; gPaths.appendChild(v); }
const sig = figma.createEllipse(); sig.name="Active signal"; sig.resize(8,8); sig.fills=[sol(O)]; sig.effectStyleId=effect("Accent/Signal Glow").id; place(sig, gPaths, CX+186, CY-22);
// anchor
const anchor = figma.createFrame(); anchor.name="Shared Context Anchor"; anchor.resize(220,220); anchor.fills=[]; place(anchor, gContent, CX-110, CY-110);
const ring2 = figma.createEllipse(); ring2.name="Outer ring"; ring2.resize(220,220); ring2.fills=[]; ring2.strokes=[sol(C,0.18)]; ring2.strokeWeight=1; ring2.dashPattern=[4,6]; anchor.appendChild(ring2);
const ring1 = figma.createEllipse(); ring1.name="Accent ring"; ring1.resize(168,168); ring1.fills=[]; ring1.strokes=[sol(O,0.7)]; ring1.strokeWeight=1.5; anchor.appendChild(ring1); ring1.x=26; ring1.y=26;
const core = AL("VERTICAL",{name:"Core", itemSpacing:4, primaryAxisAlignItems:"CENTER", counterAxisAlignItems:"CENTER"}); core.primaryAxisSizingMode="FIXED"; core.counterAxisSizingMode="FIXED"; core.resize(140,140); glass(core, 999, 0.7, 0.2); anchor.appendChild(core); core.x=40; core.y=40;
core.appendChild(icon("Layers",22,O)); const ct = txt("SHARED\nCONTEXT","Semi Bold",12,C,1,10,130); ct.textAlignHorizontal="CENTER"; core.appendChild(ct);
const meta = txt("Launch brief · 8 threads · synced","Regular",12,C,0.6); meta.name="Anchor meta"; place(meta, gContent, CX-meta.width/2, CY+120);
// nodes (agents + humans) — centred on stage coordinates
const nodeAt = (inst, x, y) => { gContent.appendChild(inst); inst.x = x - inst.width/2; inst.y = y - inst.height/2; return inst; };
const agent = (state, name, role, x, y, sel=false) => { const i = variant("AI Agent Card",`State=${state}, Selected=${sel?"True":"False"}`).createInstance(); setProp(i,"Name",name); setProp(i,"Role",role); i.name="AI Node / "+name; return nodeAt(i, x, y); };
const human = (state, ini, name, role, x, y) => { const i = variant("Human Card",`State=${state}, Selected=False`).createInstance(); setProp(i,"Initial",ini); setProp(i,"Name",name); setProp(i,"Role",role); i.name="Human Node / "+name; return nodeAt(i, x, y); };
agent("Waiting","Codex / ChatGPT","given the release checklist",1160,SY+60); agent("Active","Sarah's Claude","briefed, not asked",1220,SY+330,true); agent("Idle","OpenCode","implementation notes queued",1140,SY+560);
human("Active","S","Sarah","reviewing #launch",330,SY+300); human("Offline","M","Maya's agent","speaks for Maya · offline",260,SY+540);
// context pills
const pill = (label, x, y, active=false, ic) => { const i = variant("Context Pill", active?"State=Active":"State=Default").createInstance(); setProp(i,"Label",label); if (ic) { const sw = i.findOne(n=>n.type==="INSTANCE" && n.name==="Icon"); if (sw) sw.swapComponent(comp("Icon/"+ic)); } i.name="Context Pill / "+label; return nodeAt(i, x, y); };
pill("Shared launch brief", CX, CY-170, true); pill("Release checklist", 930, SY+130, false, "Lock"); pill("Implementation notes", 980, SY+450); pill("Design context synced", 1250, SY+470); pill("Research handed off", 330, SY+420); pill("Everyone caught up", 520, SY+540, true);
// readout for the selected node (Sarah's Claude)
const ro = AL("HORIZONTAL",{name:"Readout / Sarah's Claude", itemSpacing:12, paddingLeft:18, paddingRight:18, paddingTop:16, paddingBottom:16}); glass(ro, 20); place(ro, gContent, 80, SY+70); ro.counterAxisSizingMode="AUTO"; ro.primaryAxisSizingMode="FIXED"; ro.resize(380, 10);
const roIc = figma.createFrame(); roIc.resize(32,32); roIc.cornerRadius=999; roIc.fills=[sol(C,0.08)]; const spark = icon("Sparkle",16,O); roIc.appendChild(spark); spark.x=8; spark.y=8; ro.appendChild(roIc);
const roBody = AL("VERTICAL",{itemSpacing:4}); ro.appendChild(roBody); roBody.layoutSizingHorizontal="FILL"; roBody.appendChild(txt("Sarah's Claude · current context","Semi Bold",14,C));
const lines = txt("• Briefed from shared context — nobody re-explained\n• Scope: what Sarah can do, nothing more\n• Now: answering #launch on Sarah's behalf","Regular",13,C,0.75,0,150); roBody.appendChild(lines); lines.textAutoResize="HEIGHT"; lines.layoutSizingHorizontal="FILL";
const cl = variant("Close Button","State=Default").createInstance(); cl.resize(28,28); ro.appendChild(cl);
// decorative hint
return { frame: f.id };

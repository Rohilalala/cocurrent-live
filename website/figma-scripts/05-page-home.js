// 05 — HOME page (dark). Groups: Background · Grid Distortion (edge) · Navigation · Hero · Content · Decorative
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
const setProp = (inst, prefix, value) => { const k = Object.keys(inst.componentProperties).find(k=>k.startsWith(prefix)); if (k) inst.setProperties({[k]: value}); };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
const group = (name, parent) => { const g = figma.createFrame(); g.name=name; g.resize(1440,1024); g.fills=[]; g.clipsContent=false; parent.appendChild(g); g.x=0; g.y=0; g.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; return g; };
// ---- script ----
await loadFonts();
const sec = section("HOME");
if (sec.findOne(n=>n.name==="HOME · Dark")) return "HOME · Dark already exists";
const f = figma.createFrame(); f.name="HOME · Dark"; f.resize(1440,1024); f.clipsContent=true; f.fills=[sol(K)]; place(f, sec, 80, 100);
const gBg = group("Background", f), gGrid = group("Grid Distortion (edge)", f), gNav = group("Navigation", f), gHero = group("Hero", f), gContent = group("Content", f), gDeco = group("Decorative", f);
// Background: the supplied black-and-white hallway (public/img/hallway.jpg) — also the GridDistortion imageSrc; the effect covers the ENTIRE image
const base = figma.createRectangle(); base.name="Nature Image (hallway)"; base.resize(1440,1024); base.fills=[sol(K)]; place(base, gBg, 0, 0); base.constraints={horizontal:"STRETCH",vertical:"STRETCH"};
// Grid Distortion — edge/border treatment only: image rectangle (grayscale picsum placeholder) + centre-clear radial mask
const gd = figma.createRectangle(); gd.name="GridDistortion canvas (React Bits) · imageSrc /img/hallway.jpg · grid 10 · mouse 0.1 · strength 0.15 · relaxation 0.9 · covers the whole page"; gd.resize(1440,1024); gd.fills=[sol(S)]; gd.opacity=0.55; place(gd, gGrid, 0, 0); gd.constraints={horizontal:"STRETCH",vertical:"STRETCH"};
const note = txt("Grid Distortion is implemented in code with React Bits <GridDistortion imageSrc=\"/img/hallway.jpg\" grid={10} mouse={0.1} strength={0.15} relaxation={0.9} /> across the entire hallway image. No drawn grid, no orange grid.","Regular",11,C,0.5); note.name="Implementation note"; place(note, gGrid, 24, 996); note.visible=false;
// Navigation
const nav = variant("Global Navigation","State=Active").createInstance(); nav.name="Global Navigation"; place(nav, gNav, 80, 24); nav.constraints={horizontal:"STRETCH",vertical:"MIN"};
// Hero
const hero = AL("VERTICAL",{name:"Hero Copy", itemSpacing:24}); place(hero, gHero, 80, 170); hero.counterAxisSizingMode="FIXED"; hero.resize(760,10); hero.primaryAxisSizingMode="AUTO";
const eyebrow = AL("HORIZONTAL",{name:"Eyebrow", itemSpacing:8, counterAxisAlignItems:"CENTER", paddingLeft:12, paddingRight:14, paddingTop:7, paddingBottom:7}); glass(eyebrow, 999, 0.6); eyebrow.appendChild(variant("Status Indicator","State=Active").createInstance()); eyebrow.appendChild(txt("MULTIPLAYER AI WORKSPACE","Medium",11,C,0.85,12)); hero.appendChild(eyebrow);
const h1 = txt("Independent\nwork.\nOne shared\ndirection.","Semi Bold",88,C,1,-3,96); h1.name="Headline"; hero.appendChild(h1); h1.textAutoResize="HEIGHT"; h1.layoutSizingHorizontal="FILL"; const i = h1.characters.indexOf("direction."); h1.setRangeFills(i, i+10, [sol(O)]);
const sub = txt("People and AI agents work in parallel. A shared context keeps everyone — human or agent — aligned on where the work is going.","Regular",19,C,0.72,-0.5,150); sub.name="Supporting text"; hero.appendChild(sub); sub.textAutoResize="HEIGHT"; sub.resize(500,10); sub.layoutSizingHorizontal="FIXED";
const cta = AL("HORIZONTAL",{name:"CTA Row", itemSpacing:12, counterAxisAlignItems:"CENTER"}); hero.appendChild(cta);
const p = variant("Button","Type=Primary, State=Default").createInstance(); p.name="Get started"; cta.appendChild(p); const s = variant("Button","Type=Secondary, State=Default").createInstance(); s.name="See how it works"; cta.appendChild(s);
const noteCta = txt("Free for teams up to 5 · No credit card","Regular",13,C,0.45); noteCta.name="CTA note"; hero.appendChild(noteCta);
// Content — HOME introduces the concept; the workspace lives on the WORKSPACE page
// Decorative — soft orange signal glow + hairline + hint
const hair = figma.createRectangle(); hair.name="Hairline"; hair.resize(1280,1); hair.fills=[sol(C,0.1)]; place(hair, gDeco, 80, 960);
return { frame: f.id };

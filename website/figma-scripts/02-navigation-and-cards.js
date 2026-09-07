// 02 — Global Navigation, Context Pill, Glass Card, Human Card, AI Agent Card, Advantage Card.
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
const layoutSet = (set, cols=4, gapX=24, gapY=24) => { let x=0,y=0,rowH=0,i=0; for (const ch of set.children) { if (i && i%cols===0) { x=0; y+=rowH+gapY; rowH=0; } ch.x=x; ch.y=y; x+=ch.width+gapX; rowH=Math.max(rowH,ch.height); i++; } let mx=0,my=0; for (const ch of set.children){ mx=Math.max(mx,ch.x+ch.width); my=Math.max(my,ch.y+ch.height);} set.resizeWithoutConstraints(mx+16,my+16); return set; };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
// ---- script ----
await loadFonts();
const ds = section("DESIGN SYSTEM");
const label = (t, x, y) => place(txt(t, "Semi Bold", 12, C, 0.5, 10), ds, x, y);

// Global Navigation — Default / Hover / Active (1280×64, radius 24 → reads as a floating pill)
label("GLOBAL NAVIGATION", 80, 680);
if (!comp("Global Navigation")) {
  const mk = (state) => {
    const c = figma.createComponent(); c.name="State="+state; c.layoutMode="HORIZONTAL"; c.primaryAxisAlignItems="SPACE_BETWEEN"; c.counterAxisAlignItems="CENTER"; c.paddingLeft=24; c.paddingRight=12; c.paddingTop=10; c.paddingBottom=10;
    c.counterAxisSizingMode="AUTO"; c.primaryAxisSizingMode="FIXED"; c.resize(1280, 64); glass(c, 24, 0.55, 0.12);
    c.appendChild(comp("Logo/Concurrent").createInstance());
    const right = AL("HORIZONTAL",{name:"Right", itemSpacing:6, counterAxisAlignItems:"CENTER"}); c.appendChild(right);
    const items = [["Home", state==="Active"?"State=Active":"State=Default"], ["Login / Sign Up", state==="Hover"?"State=Hover":"State=Default"], ["Contact Us","State=Default"]];
    for (const [t, v] of items) { const i = variant("Navigation Item", v).createInstance(); right.appendChild(i); setProp(i,"Label",t); i.name="Nav Item / "+t; }
    const sep = figma.createFrame(); sep.name="Divider"; sep.resize(1,20); sep.fills=[sol(C,0.16)]; right.appendChild(sep);
    const sw = variant("Mode Switch","Mode=Dark").createInstance(); sw.name="Mode Switch"; right.appendChild(sw);
    return c; };
  const set = figma.combineAsVariants(["Default","Hover","Active"].map(mk), ds); set.name="Global Navigation"; layoutSet(set, 1, 0, 20); set.x=80; set.y=710;
  set.description="Floating glass navigation used on all five pages. Logo left; Home / Login · Sign Up / Contact Us + Mode Switch right (top-right).";
}

// Context Pill — Default / Active
label("CONTEXT PILL", 80, 1000);
if (!comp("Context Pill")) {
  const mk = (state) => { const c = figma.createComponent(); c.name="State="+state; c.layoutMode="HORIZONTAL"; c.itemSpacing=8; c.counterAxisAlignItems="CENTER"; c.paddingLeft=12; c.paddingRight=16; c.paddingTop=9; c.paddingBottom=9; c.primaryAxisSizingMode="AUTO"; c.counterAxisSizingMode="AUTO";
    glass(c, 999, 0.6, state==="Active"?0.0:0.14); if (state==="Active") c.strokes=[sol(O,0.6)];
    const ik = c.addComponentProperty("Show Icon","BOOLEAN",true); const ic = icon("Check Circle",14, state==="Active"?O:C); ic.name="Icon"; c.appendChild(ic); ic.componentPropertyReferences={visible:ik};
    const lk = c.addComponentProperty("Label","TEXT","Design context synced"); const t = txt("Design context synced","Medium",13,C,0.9,-0.5); c.appendChild(t); t.componentPropertyReferences={characters:lk};
    return c; };
  const set = figma.combineAsVariants([mk("Default"), mk("Active")], ds); set.name="Context Pill"; layoutSet(set, 2, 24); set.x=80; set.y=1030;
}

// Glass Card (generic container with a Content slot)
label("GLASS CARD", 700, 1000);
if (!comp("Glass Card")) {
  const gc = figma.createComponent(); gc.name="Glass Card"; gc.layoutMode="VERTICAL"; gc.counterAxisSizingMode="FIXED"; gc.resize(320,10); gc.primaryAxisSizingMode="AUTO"; gc.paddingLeft=20; gc.paddingRight=20; gc.paddingTop=20; gc.paddingBottom=20; gc.itemSpacing=12; glass(gc, 20);
  const slot = gc.createSlot ? gc.createSlot() : figma.createFrame(); if (!gc.createSlot) gc.appendChild(slot); slot.name="Content"; slot.layoutMode="VERTICAL"; slot.fills=[]; slot.resize(280,80); slot.layoutSizingHorizontal="FILL";
  slot.appendChild(txt("Card content","Regular",14,C,0.5)); place(gc, ds, 700, 1030);
}

// Human Card — Active / Offline (+ Selected)
label("HUMAN CARD", 1100, 1000);
const personBase = (c, selected) => { c.layoutMode="HORIZONTAL"; c.itemSpacing=12; c.counterAxisAlignItems="CENTER"; c.paddingLeft=12; c.paddingRight=16; c.paddingTop=10; c.paddingBottom=10; c.primaryAxisSizingMode="AUTO"; c.counterAxisSizingMode="AUTO"; glass(c, 16, 0.7, 0.14); if (selected) { c.fills=[sol(O,0.14)]; c.strokes=[sol(O)]; } };
if (!comp("Human Card")) {
  const mk = (state, selected) => { const c = figma.createComponent(); c.name=`State=${state}, Selected=${selected?"True":"False"}`; personBase(c, selected);
    const av = figma.createFrame(); av.name="Avatar"; av.resize(36,36); av.cornerRadius=999; av.fills=[sol(C, state==="Offline"?0.5:1)]; av.layoutMode="HORIZONTAL"; av.primaryAxisAlignItems="CENTER"; av.counterAxisAlignItems="CENTER"; av.primaryAxisSizingMode="FIXED"; av.counterAxisSizingMode="FIXED";
    const ik = c.addComponentProperty("Initial","TEXT","M"); const ini = txt("M","Semi Bold",14,K); av.appendChild(ini); ini.componentPropertyReferences={characters:ik}; c.appendChild(av);
    const col = AL("VERTICAL",{name:"Text", itemSpacing:2}); c.appendChild(col);
    const nk = c.addComponentProperty("Name","TEXT","Maya"); const n = txt("Maya","Semi Bold",14,C,1,-0.5); col.appendChild(n); n.componentPropertyReferences={characters:nk};
    const rk = c.addComponentProperty("Role","TEXT", state==="Active"?"editing the launch brief":"offline · agent speaking for Sarah"); const r = txt(state==="Active"?"editing the launch brief":"offline · agent speaking for Sarah","Regular",12,C,0.6); col.appendChild(r); r.componentPropertyReferences={characters:rk};
    const d = variant("Status Indicator", state==="Active"?"State=Active":"State=Asleep").createInstance(); d.name="Status Indicator"; c.appendChild(d);
    return c; };
  const set = figma.combineAsVariants([mk("Active",false), mk("Active",true), mk("Offline",false), mk("Offline",true)], ds); set.name="Human Card"; layoutSet(set, 2, 24, 16); set.x=1100; set.y=1030;
}

// AI Agent Card — Active / Idle / Waiting / Offline (+ Selected)
label("AI AGENT CARD", 1100, 1200);
if (!comp("AI Agent Card")) {
  const roles = {Active:"drafting release notes", Waiting:"waiting on a decision", Idle:"idle", Offline:"offline"};
  const mk = (state, selected) => { const c = figma.createComponent(); c.name=`State=${state}, Selected=${selected?"True":"False"}`; personBase(c, selected); if (state==="Active" && !selected) c.strokes=[sol(O,0.5)];
    const av = figma.createFrame(); av.name="Avatar"; av.resize(36,36); av.cornerRadius=999; av.fills=[sol(E)]; av.strokes=[sol(C,0.1)]; av.strokeWeight=1;
    const ic = icon("Sparkle",18, state==="Active"?O:C); ic.name="Agent Icon"; av.appendChild(ic); ic.x=9; ic.y=9; c.appendChild(av);
    const col = AL("VERTICAL",{name:"Text", itemSpacing:2}); c.appendChild(col); if (state==="Idle"||state==="Offline") col.opacity=0.7;
    const nk = c.addComponentProperty("Name","TEXT","Claude"); const n = txt("Claude","Semi Bold",14,C,1,-0.5); col.appendChild(n); n.componentPropertyReferences={characters:nk};
    const rk = c.addComponentProperty("Role","TEXT", roles[state]); const r = txt(roles[state],"Regular",12,C,0.6); col.appendChild(r); r.componentPropertyReferences={characters:rk};
    const d = variant("Status Indicator", state==="Active"?"State=Active":state==="Waiting"?"State=Idle":"State=Asleep").createInstance(); d.name="Status Indicator"; c.appendChild(d);
    return c; };
  const list = []; for (const st of ["Active","Waiting","Idle","Offline"]) for (const sel of [false,true]) list.push(mk(st, sel));
  const set = figma.combineAsVariants(list, ds); set.name="AI Agent Card"; layoutSet(set, 2, 24, 16); set.x=1100; set.y=1230;
  set.description="AI agent (Claude, Codex / ChatGPT, OpenCode). Active = orange icon + active dot; Waiting = idle dot; Idle/Offline = muted. Selected = orange tint.";
}

// Advantage Card
label("ADVANTAGE CARD", 80, 1180);
if (!comp("Advantage Card")) {
  const ac = figma.createComponent(); ac.name="Advantage Card"; ac.layoutMode="VERTICAL"; ac.counterAxisSizingMode="FIXED"; ac.resize(400,10); ac.primaryAxisSizingMode="AUTO"; ac.itemSpacing=18; ac.paddingLeft=28; ac.paddingRight=28; ac.paddingTop=26; ac.paddingBottom=28; glass(ac, 24, 0.5, 0.16);
  const hdr = AL("HORIZONTAL",{name:"Header", itemSpacing:12, counterAxisAlignItems:"CENTER"}); ac.appendChild(hdr);
  const ik = ac.addComponentProperty("Icon","INSTANCE_SWAP", comp("Icon/Log Out").id); const ic = icon("Log Out",18,O); ic.name="Icon"; hdr.appendChild(ic); ic.componentPropertyReferences={mainComponent:ik};
  const ek = ac.addComponentProperty("Eyebrow","TEXT","YOU LOG OFF"); const eb = txt("YOU LOG OFF","Medium",12,C,0.7,12); hdr.appendChild(eb); eb.componentPropertyReferences={characters:ek};
  const bk = ac.addComponentProperty("Body","TEXT","You leave a sentence behind. Your agent already knows the project, your calls, and how you'd decide it.");
  const body = txt("You leave a sentence behind. Your agent already knows the project, your calls, and how you'd decide it.","Regular",17,C,0.92,-0.5,150); ac.appendChild(body); body.textAutoResize="HEIGHT"; body.layoutSizingHorizontal="FILL"; body.componentPropertyReferences={characters:bk};
  place(ac, ds, 80, 1210);
}
return { built: ["Global Navigation","Context Pill","Glass Card","Human Card","AI Agent Card","Advantage Card"].map(n=>[n, !!comp(n)]) };

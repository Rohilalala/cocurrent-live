// 01 — ATOMS: icons, Logo, Mode Switch, Status Indicator, Close Button, Button, Navigation Item, Input.
// ---- helpers (inlined from _helpers.js) ----
const O = {r:1,g:0.388,b:0.247}, C = {r:0.949,g:0.937,b:0.910}, K = {r:0.043,g:0.051,b:0.047}, S = {r:0.078,g:0.090,b:0.086}, E = {r:0.110,g:0.122,b:0.114};
const sol = (color, opacity=1) => ({ type:"SOLID", color, opacity });
const page = figma.currentPage;
const section = name => page.children.find(n => n.type==="SECTION" && n.name===name);
const comp = name => page.findOne(n => (n.type==="COMPONENT_SET" || n.type==="COMPONENT") && n.name===name);
const loadFonts = async () => { for (const st of ["Bold","Semi Bold","Medium","Regular"]) await figma.loadFontAsync({family:"Inter", style:st}); };
const txt = (chars, style, size, color, op=1, ls=0, lh) => { const t=figma.createText(); t.characters=chars; t.fontName={family:"Inter",style}; t.fontSize=size; t.letterSpacing={unit:"PERCENT",value:ls}; if(lh) t.lineHeight={unit:"PERCENT",value:lh}; t.fills=[sol(color,op)]; return t; };
const AL = (dir, p={}) => { const f=figma.createFrame(); f.layoutMode=dir; f.primaryAxisSizingMode="AUTO"; f.counterAxisSizingMode="AUTO"; f.fills=[]; for (const k in p) f[k]=p[k]; return f; };
const tint = (inst,color)=>inst.findAll(n=>n.type!=="INSTANCE").forEach(n=>{ if(n.strokes&&n.strokes.length) n.strokes=[sol(color)]; if(n.fills&&n.fills.length) n.fills=[sol(color)]; });
const icon = (name, size=16, color=C) => { const i = comp("Icon/"+name).createInstance(); i.resize(size,size); tint(i, color); return i; };
const layoutSet = (set, cols=4, gapX=24, gapY=24) => { let x=0,y=0,rowH=0,i=0; for (const ch of set.children) { if (i && i%cols===0) { x=0; y+=rowH+gapY; rowH=0; } ch.x=x; ch.y=y; x+=ch.width+gapX; rowH=Math.max(rowH,ch.height); i++; } let mx=0,my=0; for (const ch of set.children){ mx=Math.max(mx,ch.x+ch.width); my=Math.max(my,ch.y+ch.height);} set.resizeWithoutConstraints(mx+16,my+16); return set; };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
// ---- script ----
await loadFonts();
const ds = section("DESIGN SYSTEM");
const label = (t, x, y) => place(txt(t, "Semi Bold", 12, C, 0.5, 10), ds, x, y);
place(txt("CONCURRENT · DESIGN SYSTEM", "Semi Bold", 24, C, 1, 6), ds, 80, 40);

// Icons — 20×20 stroked, currentColor → Cream; wrapper frame transparent and scalable
label("ICONS", 80, 120);
const svgs = {
  "Sun": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
  "Moon": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
  "Close": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  "Arrow Right": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  "Check": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  "Check Circle": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.5 2.5 4.5-5"/></svg>',
  "Lock": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  "Log Out": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 4H5v16h5M14 8l4 4-4 4M8 12h10"/></svg>',
  "Clock": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  "Sunrise": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18h18M5 14a7 7 0 0 1 14 0M12 3v3M4.2 8.2l2 2M19.8 8.2l-2 2"/></svg>',
  "Sparkle": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M6.3 17.7l2.8-2.8M14.9 9.1l2.8-2.8"/></svg>',
  "Users": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-4.5-6.2"/></svg>',
  "Layers": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 5-9 5-9-5 9-5zM3 13l9 5 9-5M3 17l9 5 9-5"/></svg>',
  "Mail": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>',
  "LinkedIn": '<svg width="20" height="20" viewBox="0 0 24 24" fill="#F2EFE8"><path d="M6.5 8.5h-3V20h3V8.5zM5 4a1.8 1.8 0 1 1 0 3.6A1.8 1.8 0 0 1 5 4zm4.5 4.5h2.9v1.6c.4-.8 1.5-1.9 3.4-1.9 3.6 0 4.2 2.3 4.2 5.4V20h-3v-5.6c0-1.4 0-3.1-1.9-3.1s-2.2 1.5-2.2 3V20h-3V8.5z"/></svg>',
  "Menu": '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#F2EFE8" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
};
let ix = 80;
for (const [name, svg] of Object.entries(svgs)) {
  if (comp("Icon/"+name)) { ix += 44; continue; }
  const c = figma.createComponent(); c.name = "Icon/"+name; c.resize(20,20); c.fills=[];
  const v = figma.createNodeFromSvg(svg); c.appendChild(v); v.x=0; v.y=0; v.name="vector"; v.fills=[];
  v.constraints={horizontal:"SCALE",vertical:"SCALE"}; v.findAll(n=>true).forEach(n=>{ try { n.constraints={horizontal:"SCALE",vertical:"SCALE"}; } catch(e){} });
  place(c, ds, ix, 150); ix += 44;
}

// Logo — the supplied Concurrent lockup: outer cream C + inner orange C + centre dot, bold sentence-case wordmark
label("LOGO", 80, 220);
if (!comp("Logo/Concurrent")) {
  const logo = figma.createComponent(); logo.name="Logo/Concurrent"; logo.layoutMode="HORIZONTAL"; logo.itemSpacing=10; logo.counterAxisAlignItems="CENTER"; logo.fills=[]; logo.primaryAxisSizingMode="AUTO"; logo.counterAxisSizingMode="AUTO";
  const mark = figma.createNodeFromSvg('<svg width="30" height="30" viewBox="0 0 64 64"><path d="M47.43 13.61 A24 24 0 1 0 47.43 50.39" fill="none" stroke="#F2EFE8" stroke-width="4.5" stroke-linecap="round"/><path d="M40.6 19.71 A15 15 0 1 0 40.6 44.29" fill="none" stroke="#FF633F" stroke-width="5" stroke-linecap="round"/><circle cx="32" cy="32" r="3" fill="#F2EFE8"/></svg>');
  mark.name="Mark"; mark.fills=[]; mark.findAll(n=>true).forEach(n=>{ try { n.constraints={horizontal:"SCALE",vertical:"SCALE"}; } catch(e){} }); logo.appendChild(mark);
  const word = txt("Concurrent","Bold",19,C,1,-2); word.name="Wordmark"; logo.appendChild(word);
  place(logo, ds, 80, 250); logo.description="Concurrent logo (vector redraw of the supplied lockup): outer Cream C, inner Orange C, Cream centre dot; wordmark Inter Bold, sentence case.";
}

// Mode Switch — horizontal sliding pill, 78×38
label("MODE SWITCH", 500, 220);
if (!comp("Mode Switch")) {
  const mkSwitch = (mode) => {
    const c = figma.createComponent(); c.name="Mode="+mode; c.resize(78,38); c.cornerRadius=999;
    c.fills=[sol(mode==="Dark"?E:S)]; c.strokes=[sol(C,0.18)]; c.strokeWeight=1; c.strokeAlign="INSIDE";
    c.effects=[{type:"INNER_SHADOW",color:{r:0,g:0,b:0,a:0.35},offset:{x:0,y:2},radius:4,spread:0,visible:true,blendMode:"NORMAL"}];
    const inactive = icon(mode==="Dark"?"Sun":"Moon",16,C); inactive.name="Icon/Inactive"; inactive.opacity=0.35; c.appendChild(inactive); inactive.x = mode==="Dark"?11:51; inactive.y=11;
    const thumb = figma.createFrame(); thumb.name="Thumb"; thumb.resize(30,30); thumb.cornerRadius=999; thumb.fills=[sol(C)]; thumb.effects=[{type:"DROP_SHADOW",color:{r:0,g:0,b:0,a:0.3},offset:{x:0,y:2},radius:6,spread:0,visible:true,blendMode:"NORMAL"}];
    c.appendChild(thumb); thumb.x = mode==="Dark"?44:4; thumb.y=4;
    const active = icon(mode==="Dark"?"Moon":"Sun",16,O); active.name="Icon/Active"; thumb.appendChild(active); active.x=7; active.y=7;
    return c;
  };
  const set = figma.combineAsVariants([mkSwitch("Light"), mkSwitch("Dark")], ds); set.name="Mode Switch"; layoutSet(set, 2, 32); set.x=500; set.y=250;
  set.description="Global light/dark switch. Thumb (Cream) slides left↔right; icons Orange; track Surface/Elevated Black.";
}

// Status Indicator
label("STATUS INDICATOR", 760, 220);
if (!comp("Status Indicator")) {
  const mkDot = (state) => { const c = figma.createComponent(); c.name="State="+state; c.resize(10,10); c.fills=[]; const d = figma.createEllipse(); d.name="Dot"; d.resize(8,8); d.x=1; d.y=1;
    if (state==="Active") { d.fills=[sol(O)]; d.effects=[{type:"DROP_SHADOW",color:{r:1,g:0.388,b:0.247,a:0.55},offset:{x:0,y:0},radius:6,spread:0,visible:true,blendMode:"NORMAL"}]; }
    else if (state==="Idle") { d.fills=[sol(C,0.7)]; } else { d.fills=[]; d.strokes=[sol(C,0.6)]; d.strokeWeight=1.5; }
    c.appendChild(d); return c; };
  const set = figma.combineAsVariants(["Active","Idle","Asleep"].map(mkDot), ds); set.name="Status Indicator"; layoutSet(set, 3, 16); set.x=760; set.y=250;
}

// Close Button
label("CLOSE BUTTON", 960, 220);
if (!comp("Close Button")) {
  const mk = (state) => { const c = figma.createComponent(); c.name="State="+state; c.resize(36,36); c.cornerRadius=999; c.fills=[sol(C, state==="Hover"?0.14:0.06)]; c.strokes=[sol(C,0.12)]; c.strokeWeight=1; c.strokeAlign="INSIDE"; const i = icon("Close",16,C); c.appendChild(i); i.x=10; i.y=10; return c; };
  const set = figma.combineAsVariants([mk("Default"), mk("Hover")], ds); set.name="Close Button"; layoutSet(set, 2, 16); set.x=960; set.y=250;
}

// Button — Primary / Secondary × Default / Hover / Pressed / Disabled (radius 14 per shape language, pill-ish)
label("BUTTON", 80, 340);
if (!comp("Button")) {
  const states=["Default","Hover","Pressed","Disabled"]; const btns=[];
  for (const kind of ["Primary","Secondary"]) for (const state of states) {
    const c = figma.createComponent(); c.name=`Type=${kind}, State=${state}`; c.layoutMode="HORIZONTAL"; c.primaryAxisSizingMode="AUTO"; c.counterAxisSizingMode="AUTO"; c.itemSpacing=10; c.counterAxisAlignItems="CENTER"; c.paddingLeft=22; c.paddingRight=18; c.paddingTop=14; c.paddingBottom=14; c.cornerRadius=16;
    if (kind==="Primary") { c.fills=[sol(state==="Hover"?{r:1,g:0.45,b:0.32}:state==="Pressed"?{r:0.92,g:0.35,b:0.21}:O, state==="Disabled"?0.4:1)]; if (state==="Hover") c.effects=[{type:"DROP_SHADOW",color:{r:1,g:0.388,b:0.247,a:0.35},offset:{x:0,y:8},radius:24,spread:0,visible:true,blendMode:"NORMAL"}]; }
    else { c.fills=[sol(C, state==="Hover"?0.14:state==="Pressed"?0.2:0.06)]; c.strokes=[sol(C, state==="Disabled"?0.1:0.22)]; c.strokeWeight=1; c.strokeAlign="INSIDE"; if (state==="Disabled") c.opacity=0.5; }
    const lk = c.addComponentProperty("Label","TEXT", kind==="Primary"?"Get started":"See how it works");
    const t = txt(kind==="Primary"?"Get started":"See how it works","Semi Bold",15, kind==="Primary"?K:C,1,-1); c.appendChild(t); t.componentPropertyReferences={characters:lk};
    const ik = c.addComponentProperty("Show Icon","BOOLEAN",true); const ic = icon("Arrow Right",16, kind==="Primary"?K:C); c.appendChild(ic); ic.componentPropertyReferences={visible:ik};
    btns.push(c);
  }
  const set = figma.combineAsVariants(btns, ds); set.name="Button"; layoutSet(set, 4, 24, 20); set.x=80; set.y=370;
  set.description="Primary = Orange fill / Deep Black text. Secondary = Cream 6% glass + 22% border. Label is a text property; trailing arrow toggles with Show Icon.";
}

// Navigation Item
label("NAVIGATION ITEM", 1100, 340);
if (!comp("Navigation Item")) {
  const mk = (state) => { const c = figma.createComponent(); c.name="State="+state; c.layoutMode="HORIZONTAL"; c.primaryAxisSizingMode="AUTO"; c.counterAxisSizingMode="AUTO"; c.paddingLeft=14; c.paddingRight=14; c.paddingTop=9; c.paddingBottom=9; c.cornerRadius=999; c.itemSpacing=6; c.counterAxisAlignItems="CENTER";
    c.fills = state==="Hover" ? [sol(C,0.08)] : [];
    const k = c.addComponentProperty("Label","TEXT","Home"); const t = txt("Home","Medium",14,C, state==="Default"?0.78:1, -0.5); c.appendChild(t); t.componentPropertyReferences={characters:k};
    if (state==="Active") { const d = figma.createEllipse(); d.name="Active Dot"; d.resize(5,5); d.fills=[sol(O)]; c.appendChild(d); }
    return c; };
  const set = figma.combineAsVariants(["Default","Hover","Active"].map(mk), ds); set.name="Navigation Item"; layoutSet(set, 3, 16); set.x=1100; set.y=370;
}

// Input — Default / Focused / Filled
label("INPUT", 80, 520);
if (!comp("Input")) {
  const mk = (state) => { const c = figma.createComponent(); c.name="State="+state; c.layoutMode="VERTICAL"; c.itemSpacing=8; c.counterAxisSizingMode="FIXED"; c.resize(360,10); c.primaryAxisSizingMode="AUTO"; c.fills=[];
    const lk = c.addComponentProperty("Label","TEXT","Email"); const l = txt("Email","Medium",13,C,0.7); c.appendChild(l); l.componentPropertyReferences={characters:lk}; l.layoutSizingHorizontal="FILL";
    const field = AL("HORIZONTAL",{name:"Field", paddingLeft:16, paddingRight:16, paddingTop:14, paddingBottom:14, counterAxisAlignItems:"CENTER"}); field.fills=[sol(E)]; field.cornerRadius=14; field.strokes=[sol(state==="Focused"?O:C, state==="Focused"?1:0.12)]; field.strokeWeight=1; field.strokeAlign="INSIDE"; c.appendChild(field); field.layoutSizingHorizontal="FILL";
    const vk = c.addComponentProperty("Value","TEXT", state==="Filled"?"maya@studio.co":"you@company.com"); const v = txt(state==="Filled"?"maya@studio.co":"you@company.com","Regular",15,C, state==="Filled"?1:0.4); field.appendChild(v); v.componentPropertyReferences={characters:vk}; v.layoutSizingHorizontal="FILL";
    if (state==="Focused") { const caret = figma.createRectangle(); caret.name="Caret"; caret.resize(1.5,18); caret.fills=[sol(O)]; field.appendChild(caret); }
    return c; };
  const set = figma.combineAsVariants(["Default","Focused","Filled"].map(mk), ds); set.name="Input"; layoutSet(set, 3, 30); set.x=80; set.y=550;
}
return { atoms: ["Icons","Logo/Concurrent","Mode Switch","Status Indicator","Close Button","Button","Navigation Item","Input"].map(n=>[n, !!comp(n) || n==="Icons"]) };

// 03 — Workspace parts: Task Checkbox, Task Item, Progress Bar, Shared Context Item, Activity Notification,
//      Workspace Participant, and the assembled Workspace Panel component.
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
const layoutSet = (set, cols=4, gapX=24, gapY=24) => { let x=0,y=0,rowH=0,i=0; for (const ch of set.children) { if (i && i%cols===0) { x=0; y+=rowH+gapY; rowH=0; } ch.x=x; ch.y=y; x+=ch.width+gapX; rowH=Math.max(rowH,ch.height); i++; } let mx=0,my=0; for (const ch of set.children){ mx=Math.max(mx,ch.x+ch.width); my=Math.max(my,ch.y+ch.height);} set.resizeWithoutConstraints(mx+16,my+16); return set; };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
// ---- script ----
await loadFonts();
const ds = section("DESIGN SYSTEM");
const label = (t, x, y) => place(txt(t, "Semi Bold", 12, C, 0.5, 10), ds, x, y);
const X0 = 1900; // right-hand column of the design system section

// Task Checkbox — Incomplete / Complete / Needs Human
label("TASK CHECKBOX", X0, 120);
if (!comp("Task Checkbox")) {
  const mk = (state) => { const c = figma.createComponent(); c.name="State="+state; c.resize(16,16); c.cornerRadius=5;
    if (state==="Complete") { c.fills=[sol(O)]; const ic = icon("Check",10,K); c.appendChild(ic); ic.x=3; ic.y=3; }
    else { c.fills=[sol(C,0.04)]; c.strokes=[sol(state==="Needs Human"?O:C, state==="Needs Human"?0.7:0.3)]; c.strokeWeight=1; c.strokeAlign="INSIDE"; }
    return c; };
  const set = figma.combineAsVariants(["Incomplete","Complete","Needs Human"].map(mk), ds); set.name="Task Checkbox"; layoutSet(set, 3, 16); set.x=X0; set.y=150;
}

// Task Item — Incomplete / Complete / Needs Human (+ Selected)
label("TASK ITEM", X0, 220);
if (!comp("Task Item")) {
  const mk = (state, selected) => { const c = figma.createComponent(); c.name=`State=${state}, Selected=${selected?"True":"False"}`; c.layoutMode="HORIZONTAL"; c.itemSpacing=10; c.counterAxisAlignItems="CENTER"; c.paddingLeft=6; c.paddingRight=6; c.paddingTop=4; c.paddingBottom=4; c.cornerRadius=10; c.counterAxisSizingMode="AUTO"; c.primaryAxisSizingMode="FIXED"; c.resize(280, 24);
    c.fills = selected ? [sol(O,0.12)] : [];
    const box = variant("Task Checkbox","State="+state).createInstance(); box.name="Task Checkbox"; c.appendChild(box);
    const lk = c.addComponentProperty("Label","TEXT", state==="Needs Human"?"Decision: pricing page copy":"Release checklist"); const l = txt(state==="Needs Human"?"Decision: pricing page copy":"Release checklist","Regular",13,C, state==="Complete"?0.55:0.95); c.appendChild(l); l.layoutSizingHorizontal="FILL"; l.componentPropertyReferences={characters:lk};
    const wk = c.addComponentProperty("Owner","TEXT", state==="Needs Human"?"needs a human":"Codex"); const w = txt(state==="Needs Human"?"needs a human":"Codex","Regular",11, state==="Needs Human"?O:C, state==="Needs Human"?1:0.45); c.appendChild(w); w.componentPropertyReferences={characters:wk};
    return c; };
  const list=[]; for (const st of ["Incomplete","Complete","Needs Human"]) for (const sel of [false,true]) list.push(mk(st,sel));
  const set = figma.combineAsVariants(list, ds); set.name="Task Item"; layoutSet(set, 2, 24, 12); set.x=X0; set.y=250;
}

// Progress Bar
label("PROGRESS BAR", X0, 400);
if (!comp("Progress Bar")) {
  const pb = figma.createComponent(); pb.name="Progress Bar"; pb.layoutMode="VERTICAL"; pb.itemSpacing=6; pb.counterAxisSizingMode="FIXED"; pb.resize(280,10); pb.primaryAxisSizingMode="AUTO"; pb.fills=[];
  const track = figma.createFrame(); track.name="Track"; track.resize(280,4); track.cornerRadius=2; track.fills=[sol(E)]; pb.appendChild(track); track.layoutSizingHorizontal="FILL";
  const fill = figma.createRectangle(); fill.name="Fill (62%)"; fill.resize(174,4); fill.cornerRadius=2; fill.fills=[sol(O)]; track.appendChild(fill); fill.x=0; fill.y=0; fill.constraints={horizontal:"SCALE",vertical:"MIN"};
  const ck = pb.addComponentProperty("Caption","TEXT","62% · on track for Thursday"); const cap = txt("62% · on track for Thursday","Regular",11,C,0.5); pb.appendChild(cap); cap.componentPropertyReferences={characters:ck};
  place(pb, ds, X0, 430);
}

// Shared Context Item — Default / Selected
label("SHARED CONTEXT ITEM", X0, 500);
if (!comp("Shared Context Item")) {
  const mk = (selected) => { const c = figma.createComponent(); c.name="Selected="+(selected?"True":"False"); c.layoutMode="HORIZONTAL"; c.itemSpacing=8; c.counterAxisAlignItems="CENTER"; c.paddingLeft=6; c.paddingRight=6; c.paddingTop=4; c.paddingBottom=4; c.cornerRadius=8; c.counterAxisSizingMode="AUTO"; c.primaryAxisSizingMode="FIXED"; c.resize(280,22); c.fills = selected?[sol(O,0.12)]:[];
    const d = figma.createEllipse(); d.name="Bullet"; d.resize(4,4); d.fills=[sol(C,0.5)]; c.appendChild(d);
    const lk = c.addComponentProperty("Label","TEXT","Launch brief · v4"); const l = txt("Launch brief · v4","Regular",13,C,0.85); c.appendChild(l); l.layoutSizingHorizontal="FILL"; l.componentPropertyReferences={characters:lk};
    return c; };
  const set = figma.combineAsVariants([mk(false), mk(true)], ds); set.name="Shared Context Item"; layoutSet(set, 2, 24); set.x=X0; set.y=530;
}

// Activity Notification — Default / Active / Rich (two-line)
label("ACTIVITY NOTIFICATION", X0, 600);
if (!comp("Activity Notification")) {
  const mk = (kind) => { const c = figma.createComponent(); c.name="Type="+kind; c.layoutMode="HORIZONTAL"; c.itemSpacing=10; c.counterAxisAlignItems="CENTER"; c.primaryAxisSizingMode="AUTO"; c.counterAxisSizingMode="AUTO";
    if (kind==="Rich") { c.paddingLeft=14; c.paddingRight=16; c.paddingTop=12; c.paddingBottom=12; c.cornerRadius=16; c.fills=[sol(E,0.92)]; c.strokes=[sol(O,0.6)]; c.strokeWeight=1; c.strokeAlign="INSIDE"; c.effectStyleId=effect("Elevation/Floating").id; }
    else { c.paddingLeft=12; c.paddingRight=14; c.paddingTop=9; c.paddingBottom=9; glass(c, 999, 0.6, kind==="Active"?0:0.14); if (kind==="Active") c.strokes=[sol(O,0.6)]; }
    const ik = c.addComponentProperty("Icon","INSTANCE_SWAP", comp(kind==="Rich"?"Icon/Users":"Icon/Check Circle").id); const ic = icon(kind==="Rich"?"Users":"Check Circle", kind==="Rich"?18:14, kind==="Default"?C:O); ic.name="Icon"; c.appendChild(ic); ic.componentPropertyReferences={mainComponent:ik};
    const col = AL("VERTICAL",{name:"Text", itemSpacing:2}); c.appendChild(col);
    const tk = c.addComponentProperty("Title","TEXT", kind==="Rich"?"Sarah's agent needs a call":"Codex finished the release checklist · 2m"); const t = txt(kind==="Rich"?"Sarah's agent needs a call":"Codex finished the release checklist · 2m", kind==="Rich"?"Semi Bold":"Medium",13,C,0.92); col.appendChild(t); t.componentPropertyReferences={characters:tk};
    if (kind==="Rich") { const sk = c.addComponentProperty("Subtitle","TEXT","Pricing page copy — approve or edit"); const s = txt("Pricing page copy — approve or edit","Regular",12,C,0.6); col.appendChild(s); s.componentPropertyReferences={characters:sk}; }
    if (kind!=="Default") c.appendChild(variant("Status Indicator","State=Active").createInstance());
    return c; };
  const set = figma.combineAsVariants(["Default","Active","Rich"].map(mk), ds); set.name="Activity Notification"; layoutSet(set, 1, 0, 12); set.x=X0; set.y=630;
  set.description="Purposeful workspace activity (not decoration). Clicking one selects/opens the related workspace item.";
}

// Workspace Participant — Type=Human/Agent × State × Selected (thin wrappers over Human Card / AI Agent Card, full-width rows)
label("WORKSPACE PARTICIPANT", X0, 830);
if (!comp("Workspace Participant")) {
  const list = [];
  const mkRow = (type, state, sel) => { const c = figma.createComponent(); c.name=`Type=${type}, State=${state}, Selected=${sel?"True":"False"}`; c.layoutMode="VERTICAL"; c.counterAxisSizingMode="FIXED"; c.resize(300,10); c.primaryAxisSizingMode="AUTO"; c.fills=[];
    const inner = variant(type==="Human"?"Human Card":"AI Agent Card", `State=${state}, Selected=${sel?"True":"False"}`).createInstance(); c.appendChild(inner); inner.layoutSizingHorizontal="FILL"; inner.name = type==="Human"?"Human Card":"AI Agent Card";
    return c; };
  for (const st of ["Active","Offline"]) for (const sel of [false,true]) list.push(mkRow("Human", st, sel));
  for (const st of ["Active","Waiting","Idle","Offline"]) for (const sel of [false,true]) list.push(mkRow("Agent", st, sel));
  const set = figma.combineAsVariants(list, ds); set.name="Workspace Participant"; layoutSet(set, 2, 24, 12); set.x=X0; set.y=860;
  set.description="Full-width participant row for the workspace list. Override Name / Role on the nested Human Card / AI Agent Card.";
}

// Workspace Panel — the assembled product surface (instanced on HOME as preview and on WORKSPACE full size)
label("WORKSPACE PANEL", 2700, 120);
if (!comp("Workspace Panel")) {
  const ws = figma.createComponent(); ws.name="Workspace Panel"; ws.layoutMode="VERTICAL"; ws.counterAxisSizingMode="FIXED"; ws.resize(640,10); ws.primaryAxisSizingMode="AUTO"; ws.itemSpacing=16; ws.paddingLeft=20; ws.paddingRight=20; ws.paddingTop=18; ws.paddingBottom=20; glass(ws, 28, 0.72, 0.12);
  const head = AL("HORIZONTAL",{name:"Header", primaryAxisAlignItems:"SPACE_BETWEEN", counterAxisAlignItems:"CENTER"}); ws.appendChild(head); head.layoutSizingHorizontal="FILL";
  const hl = AL("VERTICAL",{name:"Title", itemSpacing:2}); hl.appendChild(txt("Launch — Q4 release","Semi Bold",16,C,1,-0.5)); hl.appendChild(txt("3 people · 4 agents · shared context synced","Regular",12,C,0.55)); head.appendChild(hl);
  const live = AL("HORIZONTAL",{name:"Live", itemSpacing:8, counterAxisAlignItems:"CENTER", paddingLeft:10, paddingRight:12, paddingTop:6, paddingBottom:6}); live.cornerRadius=999; live.fills=[sol(C,0.06)]; live.appendChild(variant("Status Indicator","State=Active").createInstance()); live.appendChild(txt("Live","Medium",12,C,0.85)); head.appendChild(live);
  const cols = AL("HORIZONTAL",{name:"Columns", itemSpacing:16}); ws.appendChild(cols); cols.layoutSizingHorizontal="FILL";
  const left = AL("VERTICAL",{name:"Participants", itemSpacing:8}); cols.appendChild(left); left.layoutSizingHorizontal="FILL";
  left.appendChild(txt("PARTICIPANTS","Medium",11,C,0.5,12));
  const rows = [["Human","Active",false,"M","Maya","editing the launch brief"],["Agent","Active",false,null,"Maya's Claude","drafting release notes"],["Human","Offline",false,"S","Sarah","offline · agent speaking for Sarah"],["Agent","Waiting",false,null,"Codex","waiting on a decision"],["Agent","Idle",false,null,"OpenCode","idle"]];
  for (const [type, st, sel, ini, name, role] of rows) { const r = variant("Workspace Participant", `Type=${type}, State=${st}, Selected=False`).createInstance(); left.appendChild(r); r.layoutSizingHorizontal="FILL"; r.name="Participant / "+name;
    const inner = r.findOne(n=>n.type==="INSTANCE"); if (inner) { setProp(inner,"Name",name); setProp(inner,"Role",role); if (ini) setProp(inner,"Initial",ini); } }
  const right = AL("VERTICAL",{name:"Work", itemSpacing:12}); cols.appendChild(right); right.layoutSizingHorizontal="FILL";
  const widget = (name) => { const w = AL("VERTICAL",{name, itemSpacing:12, paddingLeft:18, paddingRight:18, paddingTop:16, paddingBottom:16}); w.cornerRadius=18; w.fills=[sol(E,0.92)]; w.strokes=[sol(C,0.1)]; w.strokeWeight=1; right.appendChild(w); w.layoutSizingHorizontal="FILL"; return w; };
  const tasks = widget("Tasks");
  const th = AL("HORIZONTAL",{name:"Header", primaryAxisAlignItems:"SPACE_BETWEEN"}); th.appendChild(txt("Tasks","Medium",13,C,0.9)); th.appendChild(txt("5 of 8 done","Regular",12,C,0.45)); tasks.appendChild(th); th.layoutSizingHorizontal="FILL";
  for (const [st, lab, who] of [["Complete","Release checklist","Codex"],["Complete","Design context synced","Maya"],["Incomplete","Implementation notes","OpenCode"],["Needs Human","Decision: pricing page copy","needs a human"]]) { const t = variant("Task Item",`State=${st}, Selected=False`).createInstance(); tasks.appendChild(t); t.layoutSizingHorizontal="FILL"; setProp(t,"Label",lab); setProp(t,"Owner",who); t.name="Task / "+lab; }
  const pb = comp("Progress Bar").createInstance(); tasks.appendChild(pb); pb.layoutSizingHorizontal="FILL";
  const ctx = widget("Shared context");
  const ch = AL("HORIZONTAL",{name:"Header", primaryAxisAlignItems:"SPACE_BETWEEN"}); ch.appendChild(txt("Shared context","Medium",13,C,0.9)); ch.appendChild(txt("synced 2m ago","Regular",12,C,0.45)); ctx.appendChild(ch); ch.layoutSizingHorizontal="FILL";
  for (const lab of ["Launch brief · v4","Pricing decisions (3)","Release checklist","Design tokens"]) { const i = variant("Shared Context Item","Selected=False").createInstance(); ctx.appendChild(i); i.layoutSizingHorizontal="FILL"; setProp(i,"Label",lab); i.name="Context / "+lab; }
  place(ws, ds, 2700, 150);
  ws.description="The Concurrent workspace: header + Live, Participants (people and agents), Tasks with checkboxes and progress, Shared context. Instanced on HOME (preview) and WORKSPACE (product).";
}
return { built: ["Task Checkbox","Task Item","Progress Bar","Shared Context Item","Activity Notification","Workspace Participant","Workspace Panel"].map(n=>[n, !!comp(n)]) };

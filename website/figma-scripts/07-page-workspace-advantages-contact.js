// 07 — WORKSPACE (page3.jpg), ADVANTAGES (page4.jpg, WarpText hero), CONTACT (page5.jpg) — dark versions.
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
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
const group = (name, parent) => { const g = figma.createFrame(); g.name=name; g.resize(1440,1024); g.fills=[]; g.clipsContent=false; parent.appendChild(g); g.x=0; g.y=0; g.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; return g; };
const pageFrame = (secName, name, overlayStops) => {
  const sec = section(secName); if (sec.findOne(n=>n.name===name)) return null;
  const f = figma.createFrame(); f.name=name; f.resize(1440,1024); f.clipsContent=true; f.fills=[sol(K)]; place(f, sec, 80, 100);
  const g = { bg: group("Background", f), ov: group("Overlay", f), nav: group("Navigation", f), hero: group("Hero", f), content: group("Content", f), deco: group("Decorative", f), frame: f };
  const img = figma.createRectangle(); img.name="Nature Image"; img.resize(1440,1024); img.fills=[sol(S)]; place(img, g.bg, 0, 0); img.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; img.opacity=0.9;
  const ov = figma.createRectangle(); ov.name="Dark Gradient Overlay"; ov.resize(1440,1024); ov.constraints={horizontal:"STRETCH",vertical:"STRETCH"}; ov.fills=[{type:"GRADIENT_LINEAR", gradientTransform:[[0,1,0],[-1,0,1]], gradientStops: overlayStops.map(([p,a])=>({position:p,color:{...K,a}}))}]; place(ov, g.ov, 0, 0);
  const nav = variant("Global Navigation", secName==="CONTACT" ? "State=Default" : "State=Default").createInstance(); nav.name="Global Navigation"; place(nav, g.nav, 80, 24); nav.constraints={horizontal:"STRETCH",vertical:"MIN"};
  if (secName==="CONTACT") { const ci = nav.findOne(n=>n.name==="Nav Item / Contact Us"); if (ci) ci.swapComponent(variant("Navigation Item","State=Active")); }
  return g;
};
// ---- script ----
await loadFonts();
const out = {};

// WORKSPACE — the actual product
let g = pageFrame("WORKSPACE", "WORKSPACE · Dark", [[0,0.5],[0.45,0.2],[1,0.72]]);
if (g) {
  const intro = AL("VERTICAL",{name:"Intro", itemSpacing:12}); place(intro, g.hero, 80, 120); intro.counterAxisSizingMode="FIXED"; intro.resize(720,10); intro.primaryAxisSizingMode="AUTO";
    const h = txt("Where the work happens.","Semi Bold",56,C,1,-2.5,104); intro.appendChild(h); const i = h.characters.indexOf("happens."); h.setRangeFills(i, i+8, [sol(O)]);
  const sub = txt("One room for people and agents. Click anything — participants, tasks, context, notifications — to see how Concurrent keeps everyone aligned.","Regular",17,C,0.72,-0.3,150); intro.appendChild(sub); sub.textAutoResize="HEIGHT"; sub.layoutSizingHorizontal="FILL";
  const ws = comp("Workspace Panel").createInstance(); ws.name="Workspace"; ws.resize(920, ws.height); place(ws, g.content, 260, 330);
  // selection demo state: Maya's Claude selected + detail strip inside the panel
  const row = ws.findOne(n=>n.name==="Participant / Maya's Claude"); if (row) row.swapComponent(variant("Workspace Participant","Type=Agent, State=Active, Selected=True"));
  const n1 = variant("Activity Notification","Type=Active").createInstance(); n1.name="Notification / Codex finished"; place(n1, g.content, 228, 296);
  const n2 = variant("Activity Notification","Type=Rich").createInstance(); n2.name="Notification / Sarah's agent needs a call"; place(n2, g.content, 150, ws.y+ws.height-40);
  const n3 = variant("Activity Notification","Type=Default").createInstance(); n3.name="Notification / Design context synced"; setProp(n3,"Title","Design context synced"); setProp(n3,"Icon", comp("Icon/Lock").id); place(n3, g.content, 1010, ws.y+ws.height-24);
  const detail = AL("HORIZONTAL",{name:"Detail / Maya's Claude", itemSpacing:12, paddingLeft:16, paddingRight:16, paddingTop:14, paddingBottom:14}); detail.cornerRadius=16; detail.fills=[sol(O,0.08)]; detail.strokes=[sol(O,0.35)]; detail.strokeWeight=1; place(detail, g.content, 280, ws.y+ws.height+56); detail.counterAxisSizingMode="AUTO"; detail.primaryAxisSizingMode="FIXED"; detail.resize(880,10);
  const dIc = figma.createFrame(); dIc.resize(28,28); dIc.cornerRadius=999; dIc.fills=[sol(C,0.08)]; const sp = icon("Sparkle",16,O); dIc.appendChild(sp); sp.x=6; sp.y=6; detail.appendChild(dIc);
  const dBody = AL("VERTICAL",{itemSpacing:4}); detail.appendChild(dBody); dBody.layoutSizingHorizontal="FILL"; dBody.appendChild(txt("Maya's Claude · drafting release notes","Semi Bold",14,C));
  const dl = txt("• Context: Launch brief · v4, Pricing decisions (3)   • Scope: can draft, cannot publish   • Next: hand the draft to Maya for a read","Regular",13,C,0.75,0,150); dBody.appendChild(dl); dl.textAutoResize="HEIGHT"; dl.layoutSizingHorizontal="FILL";
  const cl = variant("Close Button","State=Default").createInstance(); cl.resize(28,28); detail.appendChild(cl);
  g.frame.resize(1440, Math.max(1024, detail.y + detail.height + 60)); out.workspace = g.frame.id;
}

// ADVANTAGES — WarpText hero + three cards (no timezone UI)
g = pageFrame("ADVANTAGES", "ADVANTAGES · Dark", [[0,0.42],[0.5,0.22],[1,0.6]]);
if (g) {
  const pill = AL("HORIZONTAL",{name:"Eyebrow Pill", paddingLeft:16, paddingRight:16, paddingTop:9, paddingBottom:9}); glass(pill, 999, 0.5, 0.16); pill.appendChild(txt("WHILE HALF THE TEAM SLEEPS","Medium",11,C,0.9,14)); place(pill, g.hero, 0, 124); pill.x = 720 - pill.width/2;
  const warp = figma.createFrame(); warp.name="WarpText (React Bits) · warpStrength 0.08 · warpScale 1.7 · speed 0.55 · pointerInfluence 0.42 · pointerStrength 0.38 · refraction 0.018 · ripple"; warp.resize(1280,220); warp.fills=[]; place(warp, g.hero, 80, 180);
  const h = txt("Your company stops.\nThe work doesn't.","Bold",96,C,1,-4,96); h.name="Hero statement (WarpText · color #F2EFE8 dark / #0B0D0C light)"; h.textAlignHorizontal="CENTER"; h.textAutoResize="HEIGHT"; h.resize(1280,10); warp.appendChild(h); h.x=0; h.y=10; warp.resize(1280, h.height+20);
  const sub = txt("Your agents keep the project moving overnight — with your context, your calls, and a decision log you can trust in the morning.","Regular",18,C,0.75,-0.3,150); sub.textAlignHorizontal="CENTER"; sub.textAutoResize="HEIGHT"; sub.resize(680,10); place(sub, g.hero, 380, warp.y+warp.height+16);
  const divider = figma.createRectangle(); divider.name="Divider"; divider.resize(1280,1); divider.fills=[sol(C,0.14)]; place(divider, g.deco, 80, sub.y+sub.height+36);
  const cards = [["YOU LOG OFF","You leave a sentence behind. Your agent already knows the project, your calls, and how you'd decide it.","Log Out"],["THE NIGHT SHIFT RUNS","Your agents continue the work, collaborate with other agents, and ask for help when a decision needs a human.","Clock"],["YOU WAKE UP TO DONE","Open completed work, the decision log, and the context behind every action — not a backlog of unanswered messages.","Sunrise"]];
  cards.forEach(([eb, body, ic], i) => { const c = comp("Advantage Card").createInstance(); c.name="Advantage / "+eb; setProp(c,"Eyebrow",eb); setProp(c,"Body",body); setProp(c,"Icon", comp("Icon/"+ic).id); place(c, g.content, 80 + i*440, divider.y + 40); });
  out.advantages = g.frame.id;
}

// CONTACT — calm ending
g = pageFrame("CONTACT", "CONTACT · Dark", [[0,0.45],[0.5,0.25],[1,0.75]]);
if (g) {
    const h = txt("Let's\nbuild\ntogether.","Bold",150,C,1,-4.5,88); h.name="Hero statement (last line = rolling word: together. · aligned. · connected. · in sync. · parallel. · collectively.)"; place(h, g.hero, 76, 440); const i = h.characters.indexOf("together."); h.setRangeFills(i, i+9, [sol(O)]);
  const tag = txt("Multiplayer workspace for people and AI agents.","Regular",14,C,0.6); place(tag, g.hero, 80, h.y+h.height+28);
  const col = AL("VERTICAL",{name:"Contact Content", itemSpacing:14}); place(col, g.content, 912, 650); col.counterAxisSizingMode="FIXED"; col.resize(400,10); col.primaryAxisSizingMode="AUTO";
    const p = txt("Have a project, idea, or question? We'd love to hear from you.","Regular",20,C,0.8,-0.3,150); p.name="Invitation (ScrambledText · radius 100 · duration 1.2 · speed 0.5 · chars .:)"; col.appendChild(p); p.textAutoResize="HEIGHT"; p.layoutSizingHorizontal="FILL";
  const mail = txt("hello@concurrent.work","Medium",17,O,1,-0.3); mail.name="Email link"; col.appendChild(mail);
  const cta = variant("Button","Type=Primary, State=Default").createInstance(); cta.name="Contact us"; setProp(cta,"Label","Contact us"); col.appendChild(cta);
  const rule = figma.createRectangle(); rule.name="Footer rule"; rule.resize(1280,1); rule.fills=[sol(C,0.14)]; place(rule, g.deco, 80, 944); rule.constraints={horizontal:"STRETCH",vertical:"MAX"};
  const foot = AL("HORIZONTAL",{name:"Footer", primaryAxisAlignItems:"SPACE_BETWEEN", counterAxisAlignItems:"CENTER"}); place(foot, g.content, 80, 964); foot.primaryAxisSizingMode="FIXED"; foot.resize(1280,24); foot.constraints={horizontal:"STRETCH",vertical:"MAX"};
  const links = AL("HORIZONTAL",{name:"Links", itemSpacing:28, counterAxisAlignItems:"CENTER"}); foot.appendChild(links);
  for (const [ic, t] of [["LinkedIn","LinkedIn"],["Mail","Email"]]) { const l = AL("HORIZONTAL",{name:t, itemSpacing:8, counterAxisAlignItems:"CENTER"}); l.appendChild(icon(ic,16,C)); l.appendChild(txt(t,"Medium",13,C,0.8)); links.appendChild(l); }
  foot.appendChild(txt("© 2026 Concurrent","Regular",13,C,0.55)); out.contact = g.frame.id;
}
return out;

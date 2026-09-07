// 08 — Light-mode clones of all five pages, Login / Sign Up modal demo frames, and prototype interactions.
// ---- helpers (inlined from _helpers.js) ----
const O = {r:1,g:0.388,b:0.247}, C = {r:0.949,g:0.937,b:0.910}, K = {r:0.043,g:0.051,b:0.047}, S = {r:0.078,g:0.090,b:0.086}, E = {r:0.110,g:0.122,b:0.114};
const sol = (color, opacity=1) => ({ type:"SOLID", color, opacity });
const page = figma.currentPage;
const section = name => page.children.find(n => n.type==="SECTION" && n.name===name);
const comp = name => page.findOne(n => (n.type==="COMPONENT_SET" || n.type==="COMPONENT") && n.name===name);
const variant = (setName, variantName) => { const s = comp(setName); if (!s) throw new Error("Missing component: "+setName); if (s.type==="COMPONENT") return s; return s.children.find(c => c.name===variantName) || s.defaultVariant; };
// ---- light-mode recolour ----
const near = (a,b) => Math.abs(a.r-b.r)<0.02 && Math.abs(a.g-b.g)<0.02 && Math.abs(a.b-b.b)<0.02;
const isDark = c => near(c,K)||near(c,S)||near(c,E);
const keepAsIs = n => n.type==="INSTANCE" && n.mainComponent && /Mode=|Type=Primary|Type=Login|Type=Sign Up/.test(n.mainComponent.name);
const hairlines = ["Fill (62%)","Track","Hairline","Divider","Footer rule","Caret","Bullet","Deep Black base"];
const remap = (p, textLike) => { if (p.type!=="SOLID") return p; const q = {...p}; if (near(p.color,C)) q.color = K; else if (isDark(p.color) && (p.opacity===undefined || p.opacity<0.95 || textLike)) q.color = C; return q; };
function walk(n, insideDark) {
  if (keepAsIs(n)) { if (/Mode=/.test(n.mainComponent.name)) { try { n.swapComponent(variant("Mode Switch","Mode=Light")); } catch(e){} } return; }
  const name = n.name || "";
  if (name.includes("Overlay") && n.type==="RECTANGLE") { n.fills=[{type:"GRADIENT_LINEAR", gradientTransform:[[0,1,0],[-1,0,1]], gradientStops:[{position:0,color:{...C,a:0.35}},{position:0.5,color:{...C,a:0.22}},{position:1,color:{...C,a:0.5}}]}]; return; }
  if (name==="Nature Image") { n.opacity = 1; return; }
  if (name==="Deep Black base") { n.fills=[sol(C)]; return; }
  if (name.startsWith("GridDistortion")) { n.opacity=0.35; n.blendMode="MULTIPLY"; return; }
  if (name.startsWith("Edge mask")) { n.fills = n.fills.map(f => f.type==="GRADIENT_RADIAL" ? {...f, gradientStops: f.gradientStops.map(s=>({...s, color:{...C, a:s.color.a}}))} : f); return; }
  let dark = insideDark;
  if ("fills" in n && Array.isArray(n.fills) && n.fills.length && n.fills[0].type==="SOLID") { const f = n.fills[0];
    const opaqueDark = isDark(f.color) && (f.opacity===undefined || f.opacity>=0.95) && n.type!=="TEXT" && !hairlines.includes(name);
    if (opaqueDark) dark = true; else if (!insideDark) { try { n.fills = n.fills.map(p=>remap(p, n.type==="TEXT")); } catch(e){} } }
  if (!insideDark && "strokes" in n && Array.isArray(n.strokes) && n.strokes.length) { try { n.strokes = n.strokes.map(p=>remap(p,true)); } catch(e){} }
  if ("children" in n) for (const c of n.children) walk(c, dark);
}
const pages = ["HOME","CONNECTION","WORKSPACE","ADVANTAGES","CONTACT"];
const frames = {};
for (const p of pages) { const sec = section(p); const dark = sec.findOne(n=>n.type==="FRAME" && n.name===p+" · Dark"); if (!dark) continue; frames[p] = { dark };
  let light = sec.findOne(n=>n.type==="FRAME" && n.name===p+" · Light");
  if (!light) { light = dark.clone(); sec.appendChild(light); light.name = p+" · Light"; light.x = dark.x; light.y = dark.y + dark.height + 120; light.fills=[sol(C)]; for (const c of light.children) walk(c, false); }
  frames[p].light = light; }
// ---- modal demo frames over HOME (dark + light) ----
const home = section("HOME");
const demo = (base, kind, x) => { const name = `HOME · ${base.name.includes("Light")?"Light":"Dark"} · ${kind} modal open`; if (home.findOne(n=>n.name===name)) return home.findOne(n=>n.name===name);
  const c = base.clone(); home.appendChild(c); c.name=name; c.x=x; c.y=base.y;
  const ovl = figma.createRectangle(); ovl.name="Modal Overlay"; ovl.resize(1440,1024); ovl.fills=[sol(K, base.name.includes("Light")?0.32:0.62)]; c.appendChild(ovl); ovl.x=0; ovl.y=0; ovl.constraints={horizontal:"STRETCH",vertical:"STRETCH"};
  const m = variant("Authentication Modal","Type="+kind).createInstance(); m.name="Authentication Modal"; c.appendChild(m); m.x=(1440-m.width)/2; m.y=(1024-m.height)/2; m.constraints={horizontal:"CENTER",vertical:"CENTER"}; return c; };
const login = demo(frames.HOME.dark, "Login", 80+1440+120), signup = demo(frames.HOME.dark, "Sign Up", 80+2*(1440+120));
const loginL = demo(frames.HOME.light, "Login", 80+1440+120);
home.resizeWithoutConstraints(80+3*(1440+120), Math.max(home.height, 2600));
// ---- prototype interactions ----
const setReactions = async (node, reactions) => { try { if (node.setReactionsAsync) await node.setReactionsAsync(reactions); else node.reactions = reactions; } catch(e) {} };
const navTo = (dest) => ({ trigger:{type:"ON_CLICK"}, actions:[{type:"NODE", destinationId: dest.id, navigation:"NAVIGATE", transition:{type:"SMART_ANIMATE", easing:{type:"EASE_IN_AND_OUT"}, duration:0.3}, resetVideoPosition:false, resetScrollPosition:false, resetInteractiveComponents:false}] });
const overlay = (dest) => ({ trigger:{type:"ON_CLICK"}, actions:[{type:"NODE", destinationId: dest.id, navigation:"NAVIGATE", transition:{type:"DISSOLVE", easing:{type:"EASE_OUT"}, duration:0.2}, resetVideoPosition:false, resetScrollPosition:false, resetInteractiveComponents:false}] });
for (const mode of ["dark","light"]) {
  const other = mode==="dark" ? "light" : "dark";
  const order = pages.map(p => frames[p] && frames[p][mode]).filter(Boolean);
  for (let i=0;i<order.length;i++) { const fr = order[i]; const p = pages[i];
    const nav = fr.findOne(n=>n.type==="INSTANCE" && n.name==="Global Navigation"); if (nav) {
      const item = t => nav.findOne(n=>n.name==="Nav Item / "+t);
      if (item("Home")) await setReactions(item("Home"), [navTo(frames.HOME[mode])]);
      if (item("Contact Us")) await setReactions(item("Contact Us"), [navTo(frames.CONTACT[mode])]);
      if (item("Login / Sign Up")) await setReactions(item("Login / Sign Up"), [overlay(mode==="dark"?login:loginL)]);
      const sw = nav.findOne(n=>n.name==="Mode Switch"); if (sw && frames[p][other]) await setReactions(sw, [navTo(frames[p][other])]);
      const logo = nav.findOne(n=>n.type==="INSTANCE" && n.name==="Logo/Concurrent"); if (logo) await setReactions(logo, [navTo(frames.HOME[mode])]); }
    const hint = fr.findOne(n=>n.type==="TEXT" && n.name.startsWith("Scroll hint →")); if (hint && order[i+1]) await setReactions(hint, [navTo(order[i+1])]);
    const see = fr.findOne(n=>n.name==="See how it works"); if (see && frames.CONNECTION[mode]) await setReactions(see, [navTo(frames.CONNECTION[mode])]);
    for (const nm of ["Get started","Start your night shift"]) { const b = fr.findOne(n=>n.name===nm || (n.type==="INSTANCE" && n.name==="Primary Button")); if (b) await setReactions(b, [overlay(mode==="dark"?signup:loginL)]); }
    const contact = fr.findOne(n=>n.name==="Contact us"); if (contact) await setReactions(contact, [{trigger:{type:"ON_CLICK"}, actions:[{type:"URL", url:"mailto:hello@concurrent.work"}]}]);
  }
}
// modal: close → back, switch link → other modal
for (const [frame, back, otherModal] of [[login, frames.HOME.dark, signup],[signup, frames.HOME.dark, login],[loginL, frames.HOME.light, null]]) {
  const m = frame.findOne(n=>n.name==="Authentication Modal"); if (!m) continue;
  const cl = m.findOne(n=>n.name==="Close Button"); if (cl) await setReactions(cl, [overlay(back)]);
  const ov = frame.findOne(n=>n.name==="Modal Overlay"); if (ov) await setReactions(ov, [overlay(back)]);
  const sw = m.findOne(n=>n.name==="Switch link"); if (sw && otherModal) await setReactions(sw, [overlay(otherModal)]);
}
// workspace / connection selection: participant rows and agent nodes swap to their Selected=True variant on click
for (const fr of Object.values(frames).flatMap(f=>[f.dark, f.light])) {
  for (const inst of fr.findAll(n=>n.type==="INSTANCE" && n.mainComponent && /Selected=False/.test(n.mainComponent.name))) {
    const target = inst.mainComponent.parent && inst.mainComponent.parent.children.find(c => c.name === inst.mainComponent.name.replace("Selected=False","Selected=True"));
    if (target) await setReactions(inst, [{trigger:{type:"ON_CLICK"}, actions:[{type:"NODE", destinationId: target.id, navigation:"CHANGE_TO", transition:{type:"SMART_ANIMATE", easing:{type:"EASE_OUT"}, duration:0.15}, resetVideoPosition:false, resetScrollPosition:false, resetInteractiveComponents:false}]}]);
  }
}
return { frames: Object.fromEntries(Object.entries(frames).map(([k,v])=>[k,{dark:v.dark.id, light:v.light.id}])), modals:[login.id, signup.id, loginL.id] };

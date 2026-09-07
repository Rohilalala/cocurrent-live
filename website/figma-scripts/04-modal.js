// 04 — Authentication Modal (Login / Sign Up)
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
const layoutSet = (set, cols=4, gapX=24, gapY=24) => { let x=0,y=0,rowH=0,i=0; for (const ch of set.children) { if (i && i%cols===0) { x=0; y+=rowH+gapY; rowH=0; } ch.x=x; ch.y=y; x+=ch.width+gapX; rowH=Math.max(rowH,ch.height); i++; } let mx=0,my=0; for (const ch of set.children){ mx=Math.max(mx,ch.x+ch.width); my=Math.max(my,ch.y+ch.height);} set.resizeWithoutConstraints(mx+16,my+16); return set; };
const place = (node, parent, x, y) => { parent.appendChild(node); node.x=x; node.y=y; return node; };
// ---- script ----
await loadFonts();
const ds = section("DESIGN SYSTEM");
place(txt("AUTHENTICATION MODAL","Semi Bold",12,C,0.5,10), ds, 700, 1180);
if (!comp("Authentication Modal")) {
  const mk = (kind) => {
    const c = figma.createComponent(); c.name="Type="+kind; c.layoutMode="VERTICAL"; c.counterAxisSizingMode="FIXED"; c.resize(460,10); c.primaryAxisSizingMode="AUTO"; c.itemSpacing=24; c.paddingLeft=40; c.paddingRight=40; c.paddingTop=36; c.paddingBottom=36; glass(c, 28, 0.88, 0.14);
    const top = AL("HORIZONTAL",{name:"Top", primaryAxisAlignItems:"SPACE_BETWEEN", counterAxisAlignItems:"CENTER"}); c.appendChild(top); top.layoutSizingHorizontal="FILL";
    top.appendChild(comp("Logo/Concurrent").createInstance()); const cl = variant("Close Button","State=Default").createInstance(); cl.name="Close Button"; top.appendChild(cl);
    const login = kind==="Login";
    const head = AL("VERTICAL",{name:"Heading", itemSpacing:8}); c.appendChild(head); head.layoutSizingHorizontal="FILL";
    const h = txt(login?"Welcome back.":"Start working together.","Semi Bold",30,C,1,-2.5,110); head.appendChild(h); h.textAutoResize="HEIGHT"; h.layoutSizingHorizontal="FILL";
    const s = txt(login?"Continue where you left off.":"Bring your people and AI agents into one shared workspace.","Regular",15,C,0.62,0,150); head.appendChild(s); s.textAutoResize="HEIGHT"; s.layoutSizingHorizontal="FILL";
    const form = AL("VERTICAL",{name:"Form", itemSpacing:16}); c.appendChild(form); form.layoutSizingHorizontal="FILL";
    const fields = login ? [["Email","you@company.com"],["Password","••••••••••"]] : [["Name","Maya Chen"],["Email","you@company.com"],["Password","••••••••••"]];
    for (const [l,v] of fields) { const i = variant("Input","State=Default").createInstance(); i.name="Input / "+l; form.appendChild(i); i.layoutSizingHorizontal="FILL"; setProp(i,"Label",l); setProp(i,"Value",v); }
    if (login) { const fp = txt("Forgot password?","Medium",13,O); fp.name="Forgot password link"; form.appendChild(fp); }
    const b = variant("Button","Type=Primary, State=Default").createInstance(); b.name="Primary Button"; c.appendChild(b); b.layoutSizingHorizontal="FILL"; b.primaryAxisAlignItems="CENTER"; setProp(b,"Label", login?"Log in":"Create account");
    const foot = AL("HORIZONTAL",{name:"Footer", itemSpacing:6, primaryAxisAlignItems:"CENTER"}); c.appendChild(foot); foot.layoutSizingHorizontal="FILL";
    foot.appendChild(txt(login?"Don't have an account?":"Already have an account?","Regular",14,C,0.6)); const link = txt(login?"Sign up":"Log in","Semi Bold",14,O); link.name="Switch link"; foot.appendChild(link);
    return c; };
  const set = figma.combineAsVariants([mk("Login"), mk("Sign Up")], ds); set.name="Authentication Modal"; layoutSet(set, 2, 40); set.x=700; set.y=1210;
  set.description="Centered modal over the current page (460 wide, radius 28, glass). Login: email + password + forgot link. Sign Up: name + email + password. Same component system.";
}
return { built: !!comp("Authentication Modal") };

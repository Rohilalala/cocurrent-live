// 00 — FOUNDATIONS: sections, colour variables (Brand / Dark / Light), text styles, effect styles.
// Run first, in a NEW empty Design file. Standard Plugin API (Scripter or Figma MCP use_figma).
const K = {r:0.043,g:0.051,b:0.047};
const page = figma.currentPage; page.name = "Concurrent — Website";
const SECTIONS = ["DESIGN SYSTEM", "HOME", "CONNECTION", "WORKSPACE", "ADVANTAGES", "CONTACT"];
let x = 0;
for (const n of SECTIONS) {
  if (page.children.find(c => c.type==="SECTION" && c.name===n)) { x += (n==="DESIGN SYSTEM" ? 3600 : 3200) + 240; continue; }
  const s = figma.createSection(); s.name = n; page.appendChild(s); s.x = x; s.y = 0;
  const w = n==="DESIGN SYSTEM" ? 3600 : 3200, h = n==="DESIGN SYSTEM" ? 3200 : 2600;
  s.resizeWithoutConstraints(w, h); s.fills = [{type:"SOLID", color:K}]; x += w + 240;
}
// ---- colour variables (Starter plans allow one mode per collection, so Dark and Light are parallel collections) ----
const hex = h => { const n = parseInt(h.slice(1),16); return {r:((n>>16)&255)/255, g:((n>>8)&255)/255, b:(n&255)/255}; };
const rgba = (h,a) => ({...hex(h), a});
const existing = await figma.variables.getLocalVariableCollectionsAsync();
const mk = (colName, defs) => { if (existing.find(c=>c.name===colName)) return; const col = figma.variables.createVariableCollection(colName); const m = col.modes[0].modeId; for (const [n,v,s] of defs) { const vr = figma.variables.createVariable(n, col, "COLOR"); vr.scopes = s; vr.setValueForMode(m, v); } };
const F = ["ALL_FILLS","STROKE_COLOR"];
mk("Concurrent / Brand", [["Deep Black", rgba("#0B0D0C",1), F], ["Surface Black", rgba("#141716",1), F], ["Elevated Surface", rgba("#1C1F1D",1), F], ["Orange", rgba("#FF633F",1), F], ["Cream", rgba("#F2EFE8",1), F]]);
const sem = (bg, fg) => [["Background", rgba(bg,1), F], ["Surface", bg==="#0B0D0C" ? rgba("#141716",0.72) : rgba("#F2EFE8",0.70), F], ["Elevated", bg==="#0B0D0C" ? rgba("#1C1F1D",0.92) : rgba("#F2EFE8",0.92), F], ["Glass", bg==="#0B0D0C" ? rgba("#141716",0.55) : rgba("#F2EFE8",0.55), F], ["Border", rgba(fg,0.14), ["STROKE_COLOR"]], ["Text Primary", rgba(fg,1), F], ["Text Secondary", rgba(fg,0.66), F], ["Text Muted", rgba(fg,0.42), F], ["Line", rgba(fg,0.35), ["STROKE_COLOR"]], ["Accent", rgba("#FF633F",1), F], ["On Accent", rgba("#0B0D0C",1), F], ["Overlay", bg==="#0B0D0C" ? rgba("#0B0D0C",0.62) : rgba("#F2EFE8",0.35), F], ["Input", bg==="#0B0D0C" ? rgba("#1C1F1D",1) : rgba("#F2EFE8",1), F]];
mk("Concurrent / Dark", sem("#0B0D0C","#F2EFE8"));
mk("Concurrent / Light", sem("#F2EFE8","#0B0D0C"));
// ---- text styles ----
const have = figma.getLocalTextStyles().map(s=>s.name);
const styles = [["Display/Hero XL","Bold",176,0.88,-4.5],["Display/Hero","Bold",92,0.96,-4],["Display/Hero Light","Semi Bold",72,1.0,-3],["Display/Card","Semi Bold",56,1.04,-2.5],["Heading/H2","Semi Bold",40,1.1,-1.5],["Heading/H3","Semi Bold",28,1.15,-1.5],["Heading/H4","Semi Bold",18,1.3,-0.2],["Body/Large","Regular",19,1.5,-0.5],["Body/Medium","Regular",16,1.5,0],["Body/Small","Regular",14,1.45,0],["Body/Tiny","Regular",12,1.4,0],["Label/Medium","Medium",14,1.2,0],["Label/Small","Medium",13,1.2,0],["Label/Caps","Medium",12,1.2,8],["Label/Caps Small","Medium",11,1.2,12]];
for (const [n, st, size, lh, ls] of styles) { if (have.includes(n)) continue; await figma.loadFontAsync({family:"Inter", style: st}); const ts = figma.createTextStyle(); ts.name = n; ts.fontName = {family:"Inter", style: st}; ts.fontSize = size; ts.lineHeight = {unit:"PERCENT", value: lh*100}; ts.letterSpacing = {unit:"PERCENT", value: ls}; }
// ---- effect styles ----
const haveE = figma.getLocalEffectStyles().map(s=>s.name);
const mkEff = (name, effects) => { if (haveE.includes(name)) return; const e = figma.createEffectStyle(); e.name = name; e.effects = effects; };
mkEff("Glass/Blur", [{type:"BACKGROUND_BLUR", radius: 24, visible:true}]);
mkEff("Glass/Blur + Shadow", [{type:"BACKGROUND_BLUR", radius: 24, visible:true},{type:"DROP_SHADOW", color:{r:0.043,g:0.051,b:0.047,a:0.18}, offset:{x:0,y:12}, radius:32, spread:0, visible:true, blendMode:"NORMAL"}]);
mkEff("Elevation/Floating", [{type:"DROP_SHADOW", color:{r:0.043,g:0.051,b:0.047,a:0.28}, offset:{x:0,y:20}, radius:48, spread:-8, visible:true, blendMode:"NORMAL"}]);
mkEff("Elevation/Soft", [{type:"DROP_SHADOW", color:{r:0.043,g:0.051,b:0.047,a:0.14}, offset:{x:0,y:6}, radius:18, spread:0, visible:true, blendMode:"NORMAL"}]);
mkEff("Accent/Signal Glow", [{type:"DROP_SHADOW", color:{r:1,g:0.388,b:0.247,a:0.55}, offset:{x:0,y:0}, radius:8, spread:0, visible:true, blendMode:"NORMAL"}]);
return { sections: page.children.filter(c=>c.type==="SECTION").map(s=>({name:s.name,id:s.id})) };

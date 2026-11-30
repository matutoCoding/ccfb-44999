// 单标签全流程验收：自动生成洞穴 → 可见性 → 藻类 → raycast 性能 → 增量重算
// 依赖 main.ts 挂到 window 的同一模块实例：__session / __store / __viewport / __runtime
const PORT = process.env.CDP_PORT ?? "9224";
const list = await (await fetch(`http://localhost:${PORT}/json`)).json();
const tabs = list.filter((t: { type: string; url: string }) => t.type === "page" && t.url.includes("5180"));
if (tabs.length !== 1) {
  console.error("期望 1 个标签，实际", tabs.length);
  process.exit(1);
}
const ws = new WebSocket(tabs[0].webSocketDebuggerUrl);
let msgId = 0;
const pending = new Map<number, (v: unknown) => void>();
const errors: string[] = [];
function send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const id = ++msgId;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data as string);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)!(msg.result);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === "Runtime.exceptionThrown")
    errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
};
await new Promise((r) => (ws.onopen = r));
await send("Runtime.enable");
async function ev<T>(expr: string): Promise<T> {
  const r = (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })) as {
    result?: { value?: T };
    exceptionDetails?: { exception?: { description: string }; text: string };
  };
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result?.value as T;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 30; i++) {
  if (await ev<boolean>("!!window.__session && !!window.__store")) break;
  await sleep(500);
}

// 等洞穴与首次藻类（最多 90s）
let state = null;
for (let i = 0; i < 45; i++) {
  state = await ev<{ cave: boolean; hasAlgae: boolean; computing: boolean; visKeys: number; patches: number }>(
    "({cave:!!window.__session.cave, hasAlgae:!!window.__session.algae, computing:window.__session.computing, occlusion:window.__session.occlusionEnabled, patches:window.__session.surfacePatches.length})"
  );
  if (state.cave && state.hasAlgae && !state.computing) break;
  if (i % 4 === 0) console.log(`  ${i * 2}s`, JSON.stringify(state));
  await sleep(2000);
}
console.log("初始化状态:", JSON.stringify(state));
if (!state.cave) {
  console.error("洞穴未生成");
  process.exit(1);
}

// 纯几何口径下应有非零光照（确认全零 bug 已修）
const nonZero = await ev<number>(
  "window.__session.algae.patches.filter(p=>p.lux>0).length"
);
console.log(`受光表面片: ${nonZero}/${state.patches}（纯几何保守口径）`);
if (nonZero === 0) {
  console.error("所有表面照度为零，光度计算链路异常");
  process.exit(1);
}

// raycast 单次性能
const ray = await ev<{ perRayMs: number; hits: number }>([
  "(()=>{",
  "  const eng=window.__viewport.getEngine();",
  "  const s=window.__session; const p=s.surfacePatches[0];",
  "  const from={x:p.center.x-p.normal.x*0.35,y:p.center.y-p.normal.y*0.35,z:p.center.z-p.normal.z*0.35};",
  "  const lamp=window.__runtime.buildRuntimeLamps(window.__store.project)[0];",
  "  const d={x:lamp.position.x-from.x,y:lamp.position.y-from.y,z:lamp.position.z-from.z};",
  "  const l=Math.hypot(d.x,d.y,d.z); const dir={x:d.x/l,y:d.y/l,z:d.z/l};",
  "  const t0=performance.now(); let hits=0;",
  "  for(let i=0;i<30;i++){ if(eng.raycast(from,dir,30))hits++; }",
  "  return { perRayMs:(performance.now()-t0)/30, hits };",
  "})()",
].join("\n"));
console.log(`单次 raycast: ${ray.perRayMs.toFixed(3)} ms（30 次命中 ${ray.hits}）`);

// 藻类结果一致性
const algae = await ev<{ stats: Record<string, number>; consistent: boolean }>([
  "(()=>{",
  "  const a=window.__session.algae; const cfg=window.__store.project.algaeConfig;",
  "  const dMax=Math.max(...a.patches.filter(p=>p.risk==='danger').map(p=>p.dli),0);",
  "  return { stats:a.stats, consistent: a.stats.danger===0 || dMax>=cfg.dangerDLI };",
  "})()",
].join("\n"));
console.log("藻类:", JSON.stringify(algae.stats), "一致性:", algae.consistent);

// 增量重算时延
const moveMs = await ev<number>([
  "(async()=>{",
  "  const t0=performance.now(); const id=window.__store.project.lamps[0].id;",
  "  window.__store.update(p=>{const l=p.lamps.find(x=>x.id===id);l.position.x+=1;});",
  "  window.__session.invalidateLamps([id]);",
  "  await new Promise(res=>{const u=window.__session.subscribe(()=>{if(!window.__session.computing){u();res(null);}});});",
  "  return Math.round(performance.now()-t0);",
  "})()",
].join("\n"));
const schedMs = await ev<number>([
  "(async()=>{",
  "  const t0=performance.now();",
  "  window.__store.update(p=>{p.schedules[p.zones[0].id][10]=0.4;});",
  "  window.__session.invalidateSchedule();",
  "  await new Promise(res=>{const u=window.__session.subscribe(()=>{if(!window.__session.computing){u();res(null);}});});",
  "  return Math.round(performance.now()-t0);",
  "})()",
].join("\n"));
console.log(`增量重算(移灯): ${moveMs} ms | 时段重算: ${schedMs} ms`);

// 页面导航：8 个页面都应渲染出标题
const pages = ["cave", "luminaire", "layout", "preview", "glare", "algae", "schedule", "inspection"];
const navResults: Record<string, string> = {};
for (const p of pages) {
  await ev(`location.hash='#/${p}'`);
  await sleep(450);
  navResults[p] = await ev<string>("document.querySelector('.page-title')?.textContent ?? 'NO TITLE'");
}
const navOk = pages.every((p) => navResults[p] && navResults[p] !== "NO TITLE");
console.log("页面导航:", navOk ? "8/8 渲染正常" : "存在空白页 " + JSON.stringify(navResults));

// 热力图渲染
await ev(`location.hash='#/algae'`);
await sleep(800);
const heat = await ev<boolean>([
  "(async()=>{",
  "  const { getEngine } = window.__viewport;",
  "  getEngine().applyHeatmap(window.__session.algae, window.__session.surfacePatches);",
  "  await new Promise(r=>setTimeout(r,300));",
  "  return getEngine().isHeatVisible;",
  "})()",
].join("\n"));
console.log("藻类热力覆盖渲染:", heat ? "正常" : "失败");

// IndexedDB 持久化（用应用自身的 db 模块，避免重复打开连接）
const persisted = await ev<boolean>([
  "(async()=>{",
  "  const { idb, STORES } = await import('/src/core/db.ts');",
  "  const projects = await idb.getAll(STORES.project);",
  "  const caves = await idb.getAll(STORES.cave);",
  "  const blobs = await idb.keys(STORES.blob);",
  "  return projects.length>0 && !!projects[0].caveId && projects[0].lamps.length>0",
  "    && caves.length>0 && blobs.length>=2;",
  "})()",
].join("\n"));
console.log("IndexedDB 持久化:", persisted ? "项目/洞穴/网格 blob 均已保存" : "缺失");

const pass =
  state.hasAlgae &&
  algae.consistent &&
  nonZero > 0 &&
  moveMs < 3000 &&
  schedMs < 1500 &&
  navOk &&
  heat &&
  persisted &&
  errors.length === 0;
console.log("页面异常:", errors.length, errors.slice(0, 3).join(" | "));
console.log(pass ? "\n全流程验收通过 ✅" : "\n验收未通过 ❌");
ws.close();
process.exit(pass ? 0 : 1);

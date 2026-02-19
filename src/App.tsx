import React, { useState } from "react";
import { DndContext, useDraggable, useDroppable, DragOverlay, rectIntersection } from "@dnd-kit/core";
import { motion } from "framer-motion";
import dayjs from "dayjs";

/**
 * Surf Camp Scheduler — React Prototype (v3.5)
 * Fix: SyntaxError from accidental re-declare of windDir (ensure only windDirBase scalar + windDir array).
 * UX: Surfline-style tide overlay with hover crosshair; heatmap band; 15‑min hover snap; drop rounds to next 15‑min slot.
 */

// ---------- CONFIG ----------
const CONFIG = {
  tz: "Europe/Lisbon",
  hours: { start: 7, end: 19 }, // visible window
  slotMinutes: 30, // grid resolution along X
  blackoutDays: new Set([3, 6]), // 0=Mon ... 6=Sun (Wed/Sat)
  lessonDurations: { adults: 120, teens: 120, kids: 90 },
  ratios: {
    adults: { instructor: 1, students: 8, flexible: true },
    teens: { instructor: 1, students: 6, flexible: true },
    kids: { instructor: 1, students: 6, flexible: true },
  },
  instructors: [
    { id: "i1", name: "Marta" },
    { id: "i2", name: "Rui" },
    { id: "i3", name: "Tiago" },
  ],
};

// UI behavior
CONFIG.ui = {
  hoverSnapMinutes: 15,   // Hover-Tooltip on 15-min increments
  dropSnapMinutes: 15,    // Drop rounds up to next 15-min slot
  startOnNextSlot: true,  // ceil rounding when between slots
};

// ---------- MOCK SERIES (hourly, 24 per day) ----------
function generateMockSeries() {
  const days = 7, hours = 24;
  return Array.from({ length: days }, (_, d) => {
    // Tide shifts ~+1h per day across the week
    const tideAmp = 1 + ((d % 3) * 0.2);
    const tidePhase = d * 0.15; // small variance
    const waveBase = 0.8 + (d % 2) * 0.3;
    const periodBase = 8 + (d % 3) * 1.5;
    const windBase = 4 + (d % 4);
    const waveDirBase = (d * 25) % 360;
    const windDirBase = (d * 40 + 90) % 360; // scalar base; DO NOT redeclare windDir

    const tide = [], waveH = [], waveP = [], windS = [], waveDir = [], windDir = [];
    for (let h = 0; h < hours; h++) {
      // use (h + d) so low tide slides ~+1h/day
      const x = ((h + d) / 24) * Math.PI * 2 + tidePhase;
      const t = 0.5 + (Math.sin(x) * tideAmp + Math.sin(x * 1.8) * 0.2) * 0.35; // 0..1-ish
      tide.push(Math.max(0, Math.min(1, t)));

      waveH.push(Math.max(0.2, waveBase + Math.sin((h + d) / 7) * 0.4));
      waveP.push(Math.max(5, periodBase + Math.cos((h + d) / 5) * 1.2));
      windS.push(Math.max(0, windBase + Math.sin((h + d) / 6) * 2));

      waveDir.push((waveDirBase + h * 5) % 360);
      windDir.push((windDirBase + h * 8) % 360);
    }
    return { tide, waveH, waveP, windS, waveDir, windDir };
  });
}
const SERIES = generateMockSeries();

const GROUPS = [
  { id: "adults-b", label: "Adults B", role: "adults", level: "B", color: "bg-blue-100 text-blue-900" },
  { id: "adults-bp", label: "Adults B+", role: "adults", level: "B+", color: "bg-blue-200 text-blue-900" },
  { id: "adults-i", label: "Adults I", role: "adults", level: "I", color: "bg-blue-300 text-blue-900" },
  { id: "teens-b", label: "Teens B", role: "teens", level: "B", color: "bg-purple-100 text-purple-900" },
  { id: "teens-bp", label: "Teens B+", role: "teens", level: "B+", color: "bg-purple-200 text-purple-900" },
  { id: "teens-i", label: "Teens I", role: "teens", level: "I", color: "bg-purple-300 text-purple-900" },
  { id: "kids", label: "Kids", role: "kids", level: null, color: "bg-amber-100 text-amber-900" },
];

// ---------- HELPERS ----------
function classNames(...arr) { return arr.filter(Boolean).join(" "); }
const minutesToCols = (minutesFromStart, slotMinutes) => Math.round(minutesFromStart / slotMinutes);
function colToHHmm(col, slotMins) {
  const total = col * slotMins + CONFIG.hours.start * 60;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
function hourFromCol(col, slotMins) {
  const minutes = CONFIG.hours.start * 60 + col * slotMins;
  return Math.max(0, Math.min(23, Math.round(minutes / 60)));
}
// Snap fractional column from percentage using a custom minute grid (e.g., 15m)
function snapColFromPct(pct, cols, slotMins, snapMins, mode = "nearest") {
  const factor = slotMins / snapMins; // e.g., 30/15 = 2 → subslots per column
  const raw = pct * cols * factor;    // subslot index (float)
  const snappedIndex = mode === "ceil" ? Math.ceil(raw) : Math.round(raw);
  return snappedIndex / factor;       // back to column units
}
function clamp01(x){ return Math.max(0, Math.min(1, x)); }
function suitabilityScore({ waveH, waveP, windS }) {
  // Family-friendly default: H≈0.6–1.4m, P≈8–12s, low wind best (≤6 m/s)
  const h = 1 - clamp01(Math.abs((waveH - 1.0) / 0.8));     // peak at 1.0m
  const p = 1 - clamp01(Math.abs((waveP - 10) / 6));        // peak at 10s
  const w = 1 - clamp01(windS / 12);                        // 0→12 m/s maps 1→0
  return clamp01(0.4*h + 0.3*p + 0.3*w);
}
function colorForScore(score){
  // Map 0..1 → red→amber→green via HSL (0→120)
  const hue = Math.round(score * 120);
  return `hsl(${hue} 70% 50%)`;
}

// ---------- DND SOURCES ----------
function DemandChip({ group }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: group.id, data: { type: "group", group } });
  const style = transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` } : undefined;
  return (
    <div ref={setNodeRef} style={style} {...listeners} {...attributes}
      className={classNames("cursor-grab active:cursor-grabbing select-none px-3 py-2 rounded-xl shadow-sm border text-sm font-medium", group.color, isDragging && "opacity-70")}
      title="Drag to timeline">
      {group.label}
    </div>
  );
}

// ---------- OVERLAY: Surfline-style Tide + Heatmap ----------
function DayRowOverlay({ dayIdx, show, height, cols, slotMins, hoverCol }) {
  // Smooth tide curve + fill, high/low labels, hover crosshair; heatmap band at bottom.
  const data = SERIES[dayIdx];
  const H = Math.max(140, Math.floor(height)); // full row height
  const W = 100;      // viewBox width units
  const padX = 4;     // left/right padding
  const padY = 8;     // top/bottom padding

  const tideToM = (v)=> (v * 3.5); // mock tide meters from 0..1

  const norm = {
    tide: (v)=> v,
    windS: (v)=> Math.min(1, v / 14),
  };
  const X = (i) => padX + (i/23) * (W - padX*2);
  const Y = (val, map=(x)=>x) => padY + (1 - map(val)) * (H - padY*2);

  const linePath = (arr, map=(x)=>x) => arr.map((v,i)=> `${i===0?'M':'L'} ${X(i)} ${Y(v,map)}`).join(' ');
  const areaPath = (arr, map=(x)=>x) => `${linePath(arr,map)} L ${W-padX} ${H-padY} L ${padX} ${H-padY} Z`;

  // Detect local highs/lows for labels
  const peaks = [];
  for (let i=1;i<23;i++){
    const prev = data.tide[i-1], cur = data.tide[i], next = data.tide[i+1];
    if (cur>prev && cur>next) peaks.push({ i, type:'high' });
    if (cur<prev && cur<next) peaks.push({ i, type:'low' });
  }

  // Hover helpers
  const hasHover = typeof hoverCol === 'number' && hoverCol>=0 && hoverCol<=cols;
  const hoverX = hasHover ? padX + (hoverCol/cols) * (W - padX*2) : null;
  const hoverHourFloat = hasHover ? (CONFIG.hours.start*60 + hoverCol*slotMins)/60 : null;
  const hoverHour = hasHover ? Math.max(0, Math.min(23, Math.round(hoverHourFloat))) : null;
  const hoverTide = hasHover ? data.tide[hoverHour] : null;

  // Suitability heatmap band (bottom 16px) based on wave/wind
  const heatRects = [];
  for (let c = 0; c < cols; c++) {
    const hour = Math.max(0, Math.min(23, Math.round((CONFIG.hours.start*60 + c*slotMins)/60)));
    const score = suitabilityScore({ waveH: data.waveH[hour], waveP: data.waveP[hour], windS: data.windS[hour] });
    const x0 = (c/cols) * W;
    const x1 = ((c+1)/cols) * W;
    heatRects.push({ x: x0, w: x1 - x0, score });
  }

  return (
    <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="day conditions">
      {/* Heatmap band at bottom */}
      <g>
        {heatRects.map((r, i)=> (
          <rect key={i} x={r.x} y={H - 16} width={r.w} height={16} style={{ fill: colorForScore(r.score) }} />
        ))}
      </g>

      {/* Background */}
      <rect x={0} y={0} width={W} height={H-16} rx={6} className="fill-slate-50" />

      {/* Optional wind area underlay to hint texture */}
      {show.wind && (<path d={areaPath(data.windS, norm.windS)} className="fill-emerald-200/35" />)}

      {/* Tide fill area & curve */}
      <path d={areaPath(data.tide, norm.tide)} className="fill-cyan-200/35" />
      <path d={linePath(data.tide, norm.tide)} className="stroke-slate-800 fill-none" strokeWidth={1.6} />

      {/* High/Low labels */}
      {peaks.map((p,idx)=>{
        const x = X(p.i); const y = Y(data.tide[p.i], norm.tide);
        const dy = p.type==='high' ? -6 : 12;
        const txt1 = dayjs().hour(p.i).minute(0).format("H:mm");
        const txt2 = `${tideToM(data.tide[p.i]).toFixed(1)}m`;
        return (
          <g key={idx} transform={`translate(${x}, ${y})`}>
            <line x1={0} y1={0} x2={0} y2={p.type==='high'?-10:10} className="stroke-slate-300" />
            <text x={0} y={dy-8} textAnchor="middle" className="fill-slate-900 font-semibold" fontSize={6.5}>{txt1}</text>
            <text x={0} y={dy} textAnchor="middle" className="fill-slate-900" fontSize={6}>{txt2}</text>
          </g>
        );
      })}

      {/* Hover crosshair & tooltip */}
      {hasHover && (
        <g>
          <line x1={hoverX} y1={padY} x2={hoverX} y2={H-16} className="stroke-slate-400" />
          <g transform={`translate(${hoverX}, ${padY+10})`}>
            <rect x={-18} y={-12} width={36} height={20} rx={4} className="fill-white" />
            <text x={0} y={-3} textAnchor="middle" className="fill-slate-900 font-semibold" fontSize={6.5}>{dayjs().minute((hoverHourFloat%1)*60).hour(Math.floor(hoverHourFloat||0)).format("H:mm")}</text>
            <text x={0} y={6} textAnchor="middle" className="fill-slate-900" fontSize={6}>{hoverTide!==null? `${tideToM(hoverTide).toFixed(1)}m`: ''}</text>
          </g>
        </g>
      )}
    </svg>
  );
}

// ---------- MAIN APP ----------
export default function App() {
  const [weekStart] = useState(() => dayjs().startOf("week").add(1, "day")); // Monday start
  const [blocks, setBlocks] = useState([]); // {id, dayIdx, startCol, endCol, role, level, label, color, instructorId?, capacity}
  const [active, setActive] = useState(null);
  const [show, setShow] = useState({ tide: true, waveHeight: true, wavePeriod: true, wind: true });

  const hours = CONFIG.hours;
  const slotMins = CONFIG.slotMinutes;
  const cols = ((hours.end - hours.start) * 60) / slotMins; // number of time columns across X

  function onDragStart(e) { setActive(e.active); }
  function onDragEnd(e) {
    const { over, active } = e; setActive(null); if (!over) return; const data = active.data.current; if (data?.type !== "group") return;
    const overData = over.data.current; if (!overData) return;
    const dayIdx = overData.dayIdx;

    // Prefer fine-grained drop (15-min). Fallback to column index if present.
    let startCol = typeof overData.colFloat === 'number'
      ? overData.colFloat
      : (typeof overData.col === 'number' ? overData.col : Math.round((9 - hours.start) * 60 / slotMins));

    // Round up to next configured drop slot (ceil to 15m)
    if (CONFIG.ui.startOnNextSlot) {
      const factor = slotMins / CONFIG.ui.dropSnapMinutes; // e.g. 30/15 = 2
      startCol = Math.ceil(startCol * factor) / factor;    // .0 or .5 steps
    }

    const duration = CONFIG.lessonDurations[data.group.role];
    const endCol = Math.min(cols, startCol + Math.ceil(duration / slotMins));
    const newBlock = {
      id: `b-${Date.now()}-${Math.random().toString(36).slice(2,6)}`,
      dayIdx, startCol, endCol,
      role: data.group.role, level: data.group.level, label: data.group.label, color: data.group.color,
      capacity: CONFIG.ratios[data.group.role].students, instructorId: null,
    };
    setBlocks(prev=> [...prev, newBlock]);
  }

  function updateBlock(id, patch) { setBlocks(prev=> prev.map(b=> b.id===id? { ...b, ...patch }: b)); }
  function deleteBlock(id) { setBlocks(prev=> prev.filter(b=> b.id!==id)); }

  return (
    <div className="min-h-screen w-full bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-10 bg-white/80 backdrop-blur border-b">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-wrap gap-3 items-center justify-between">
          <div>
            <h1 className="text-xl font-bold">Surf Camp Scheduler — Prototype</h1>
            <p className="text-sm text-slate-500">Praia da Tocha • Lisbon TZ</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 text-sm">
              {[ ["tide","Tide"],["waveHeight","Wave H"],["wavePeriod","Period"],["wind","Wind"] ].map(([k,label])=> (
                <button key={k} onClick={()=> setShow(s=> ({...s, [k]: !s[k]}))}
                  className={classNames("px-2.5 py-1 rounded-full border", show[k] ? "bg-slate-900 text-white" : "bg-white hover:bg-slate-100")}>{label}</button>
              ))}
            </div>
            <button onClick={()=>window.print()} className="px-3 py-1.5 rounded-xl border bg-white hover:bg-slate-100 text-sm">Print Day Sheet</button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-4">
        <DndContext onDragStart={onDragStart} onDragEnd={onDragEnd} collisionDetection={rectIntersection}>
          <div className="grid grid-cols-12 gap-4">
            {/* Demand Panel */}
            <aside className="col-span-12 md:col-span-3 lg:col-span-2">
              <div className="p-3 bg-white rounded-2xl shadow-sm border">
                <div className="flex items-center justify-between mb-2">
                  <h2 className="font-semibold">Demand</h2>
                  <span className="text-xs text-slate-500">drag to place</span>
                </div>
                <div className="space-y-2">{GROUPS.map((g)=> <DemandChip key={g.id} group={g} />)}</div>
                <div className="mt-4 text-xs text-slate-500">Default capacity uses ratios (Adults 1:8, Teens 1:6, Kids 1:6).</div>
              </div>
              <div className="mt-4 p-3 bg-white rounded-2xl shadow-sm border">
                <h3 className="font-semibold mb-2">Instructors</h3>
                <ul className="space-y-1 text-sm">
                  {CONFIG.instructors.map(i=> <li key={i.id} className="flex items-center justify-between"><span>• {i.name}</span><span className="text-slate-400">07–13 / 10–16</span></li>)}
                </ul>
              </div>
            </aside>

            {/* Planner: Days as rows, time as columns */}
            <section className="col-span-12 md:col-span-9 lg:col-span-10">
              <div className="overflow-auto rounded-2xl bg-white border shadow-sm">
                {/* Grid header: time labels across X */}
                <TimeHeader />

                {/* Rows: Monday..Sunday */}
                <div className="grid" style={{ gridTemplateColumns: gridColsTemplate(((hours.end - hours.start) * 60) / slotMins) }}>
                  {[0,1,2,3,4,5,6].map((d)=> (
                    <React.Fragment key={d}>
                      {/* Day label cell */}
                      <div className="border-b sticky left-0 bg-white z-[1] flex items-center justify-between px-3 h-[180px]">
                        <div>
                          <div className="text-sm font-semibold">{weekStart.add(d, "day").format("dddd D MMM")}</div>
                        </div>
                      </div>

                      {/* Day timeline: overlay + blocks + drop slots */}
                      <DayRow
                        dayIdx={d}
                        cols={((hours.end - hours.start) * 60) / slotMins}
                        slotMins={slotMins}
                        show={show}
                        blocks={blocks}
                        setBlocks={setBlocks}
                      />
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </section>
          </div>

          <DragOverlay>
            {active?.data?.current?.group ? (
              <GhostChip label={active.data.current.group.label} color={active.data.current.group.color} />
            ) : null}
          </DragOverlay>
        </DndContext>
      </main>

      <footer className="max-w-7xl mx-auto p-4 text-xs text-slate-500">Prototype v3.5 — fixed windDir redeclare; Surfline tide; 15‑min hover & drop snapping; days as rows; drag to place.</footer>
    </div>
  );
}

function gridColsTemplate(cols){ return `160px repeat(${cols}, minmax(40px, 1fr))`; }

function TimeHeader(){
  const slotMins = CONFIG.slotMinutes;
  const cols = ((CONFIG.hours.end - CONFIG.hours.start) * 60) / slotMins;
  return (
    <div className="grid sticky top-0 z-[2] bg-white" style={{ gridTemplateColumns: gridColsTemplate(cols) }}>
      <div className="h-10 border-b" />
      {Array.from({ length: cols }, (_, c)=> (
        <div key={c} className="h-10 border-b text-[11px] text-center flex items-center justify-center">
          {dayjs().hour(CONFIG.hours.start).minute(c*slotMins).format("HH:mm")}
        </div>
      ))}
    </div>
  );
}

function GhostChip({ label, color }) { return (<div className={classNames("px-3 py-2 rounded-xl shadow border", color)}>{label}</div>); }

function DayRow({ dayIdx, cols, slotMins, show, blocks, setBlocks }) {
  const { setNodeRef } = useDroppable({ id: `dayrow-${dayIdx}`, data: { type: "day", dayIdx } });
  const rowHeight = 180; // px
  const [hoverCol, setHoverCol] = useState(null);

  const dayBlocks = blocks.filter(b=> b.dayIdx===dayIdx);

  return (
    <div
      ref={setNodeRef}
      className="relative border-b"
      style={{ height: rowHeight, gridColumn: "2 / -1" }}
      onMouseMove={(e)=>{
        const rect = (e.currentTarget).getBoundingClientRect();
        const x = e.clientX - rect.left; const pct = Math.min(1, Math.max(0, x / rect.width));
        const snapped = snapColFromPct(pct, cols, slotMins, CONFIG.ui.hoverSnapMinutes, "nearest");
        setHoverCol(snapped);
      }}
      onMouseLeave={()=> setHoverCol(null)}
    >
      {/* Forecast overlay fills full row */}
      <DayRowOverlay dayIdx={dayIdx} show={show} height={rowHeight} cols={cols} slotMins={slotMins} hoverCol={hoverCol} />

      {/* Blocks */}
      {dayBlocks.map((b)=> (
        <LessonBlockRow key={b.id} block={b} cols={cols} slotMins={slotMins}
          update={(patch)=> setBlocks(prev=> prev.map(x=> x.id===b.id?{...x, ...patch}:x))}
          remove={()=> setBlocks(prev=> prev.filter(x=> x.id!==b.id))}
        />
      ))}

      {/* Drop slots across the full row (fine-grained by dropSnapMinutes) */}
      <div className="absolute inset-0">
        {(() => {
          const factor = CONFIG.slotMinutes / CONFIG.ui.dropSnapMinutes; // e.g. 30/15 = 2
          const totalSub = cols * factor; // number of droppable sub-slots
          const widthPct = 100 / totalSub;
          return Array.from({ length: totalSub }, (_, k) => (
            <SlotDrop key={k} dayIdx={dayIdx} colFloat={k / factor} leftPct={k * widthPct} widthPct={widthPct} />
          ));
        })()}
      </div>
    </div>
  );
}

function SlotDrop({ dayIdx, colFloat, leftPct, widthPct }){
  const { setNodeRef, isOver } = useDroppable({ id: `slot-${dayIdx}-${colFloat}`, data: { type: "slot", dayIdx, colFloat } });
  return (
    <div ref={setNodeRef} className={classNames("absolute top-0 bottom-0", isOver && "bg-cyan-100/30 outline outline-1 outline-cyan-400")}
      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
      aria-label={`Drop at ${colToHHmm(colFloat, CONFIG.slotMinutes)}`} />
  );
}

function LessonBlockRow({ block, cols, slotMins, update, remove }) {
  const top = 96; // px from top of row (sits over curves, above heatmap)
  const height = 56; // px
  const leftPct = (block.startCol/cols)*100;
  const widthPct = ((block.endCol - block.startCol)/cols)*100;

  // Compute mid-time conditions for badge display
  const midCol = Math.round((block.startCol + block.endCol) / 2);
  const hour = hourFromCol(midCol, slotMins);
  const d = SERIES[block.dayIdx];
  const vals = { waveH: d.waveH[hour], waveP: d.waveP[hour], windS: d.windS[hour], windDir: d.windDir[hour], waveDir: d.waveDir[hour] };
  const score = suitabilityScore(vals);

  return (
    <motion.div layout initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}
      className={classNames("absolute rounded-xl shadow-sm border p-2 text-xs", block.color)} style={{ top, left: `${leftPct}%`, width: `${widthPct}%`, height }}>
      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold truncate">{block.label}</div>
        <button onClick={remove} className="text-slate-500 hover:text-slate-900" title="Delete">✕</button>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2">
        <div className="font-mono text-[11px]">{colToHHmm(block.startCol, slotMins)}–{colToHHmm(block.endCol, slotMins)}</div>
        <div className="text-[11px] px-1.5 py-0.5 rounded-md border" style={{ backgroundColor: colorForScore(score), color: "white", borderColor: "rgba(255,255,255,0.4)" }}>
          {vals.waveH.toFixed(1)}m · {Math.round(vals.waveP)}s · wind {Math.round(vals.windS)}m/s · swell {Math.round(vals.waveDir)}° · wind {Math.round(vals.windDir)}°
        </div>
      </div>
      <div className="mt-1 grid grid-cols-3 gap-1 items-center">
        <div className="col-span-1">
          <div className="text-[11px]">Capacity</div>
          <input type="number" min={1} value={block.capacity} onChange={(e)=> update({ capacity: +e.target.value })} className="w-full border rounded-md px-1 py-0.5 text-[11px] bg-white" />
        </div>
        <div className="col-span-2">
          <label className="text-[11px] mr-1">Instructor</label>
          <select className="border rounded-md px-1 py-0.5 text-[11px] bg-white w-full" value={block.instructorId||""} onChange={(e)=> update({ instructorId: e.target.value||null })}>
            <option value="">Unassigned</option>
            {CONFIG.instructors.map(i=> <option key={i.id} value={i.id}>{i.name}</option>)}
          </select>
        </div>
      </div>
    </motion.div>
  );
}

// ---------- Lightweight Self-tests (run in browser console) ----------
if (typeof window !== "undefined") {
  try {
    console.assert(colToHHmm(0, 30) === "07:00", "colToHHmm @0 should be 07:00");
    console.assert(colToHHmm(2, 30) === "08:00", "colToHHmm @2 should be 08:00");
    console.assert(minutesToCols(60, 30) === 2, "minutesToCols 60m @30 should be 2");
    console.assert(hourFromCol(0, 30) === 7, "hourFromCol at col 0 should map to 07h");
    const s = suitabilityScore({waveH:1,waveP:10,windS:2});
    console.assert(s >= 0 && s <= 1, "suitabilityScore must be in [0,1]");
    console.assert(colorForScore(0.5).startsWith("hsl("), "colorForScore returns hsl string");

    // generateMockSeries sanity
    const testDay = SERIES[0];
    console.assert(testDay.tide.length === 24 && testDay.windDir.length === 24, "series should have 24 hourly points");

    // Hover snap around midday to 15-min grid
    const cols24 = ((CONFIG.hours.end - CONFIG.hours.start) * 60) / 30; // 24 cols at 30m
    const snapped15 = snapColFromPct(0.5, cols24, 30, 15, "nearest");
    console.assert(Math.abs(snapped15 * 30 - 480) <= 15, "hover snap ~12:00 ±15m");

    // Drop rounding (ceil) — a mid-column (e.g., 12.2) should go to 12.5 when slotMins=30 => 15m grid
    const factor = CONFIG.slotMinutes / CONFIG.ui.dropSnapMinutes; // 2
    const ceilTo15 = (c) => Math.ceil(c * factor) / factor;
    console.assert(ceilTo15(12.2) === 12.5 && ceilTo15(12.5) === 12.5, "ceil to next 15-min works");
  } catch (e) {}
}

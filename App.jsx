import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { db, dbRef, dbSet, dbGet, onValue, dbOff, fbPush } from './firebase.js';

/* ═══════════════════════════════════════════════════════
   ARENA — البلياردو · البلوت · الهند · الجاكارو
   Babel-safe: no array destructuring outside hooks
═══════════════════════════════════════════════════════ */

// ══════════════════════════════════════════════════════════
//  🎙️  VOICE CHAT — WebRTC + Firebase Signaling
// ══════════════════════════════════════════════════════════
function useWebRTCVoice() {
  const [voiceState, setVoiceState] = useState('idle'); // idle|connecting|connected|error
  const [muted,      setMuted]      = useState(false);
  const [myLevel,    setMyLevel]    = useState(0);
  const pcRef      = useRef(null);
  const streamRef  = useRef(null);
  const remAudRef  = useRef(null);
  const unsubsRef  = useRef([]);
  const startedRef = useRef(false);

  const stop = useCallback(() => {
    startedRef.current = false;
    unsubsRef.current.forEach(fn => { try { fn(); } catch(_) {} });
    unsubsRef.current = [];
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      if (streamRef.current._vuStop) streamRef.current._vuStop();
      streamRef.current = null;
    }
    if (pcRef.current) { pcRef.current.close(); pcRef.current = null; }
    if (remAudRef.current) {
      remAudRef.current.srcObject = null;
      try { remAudRef.current.remove(); } catch(_){}
      remAudRef.current = null;
    }
    setVoiceState('idle'); setMyLevel(0); setMuted(false);
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(async (roomId, isHost) => {
    if (startedRef.current || !roomId) return;
    startedRef.current = true;
    setVoiceState('connecting');

    try {
      // ── 1. الميكروفون ──────────────────────────────────
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation:true, noiseSuppression:true, autoGainControl:true },
        video: false,
      });
      streamRef.current = stream;

      // ── 2. RTCPeerConnection ────────────────────────────
      const pc = new RTCPeerConnection({ iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ]});
      pcRef.current = pc;
      stream.getTracks().forEach(t => pc.addTrack(t, stream));

      pc.ontrack = (e) => {
        const a = document.createElement('audio');
        a.autoplay = true; a.srcObject = e.streams[0];
        document.body.appendChild(a);
        remAudRef.current = a;
        setVoiceState('connected');
      };

      pc.onconnectionstatechange = () => {
        if (['disconnected','failed','closed'].includes(pc.connectionState))
          setVoiceState('idle');
      };

      const base     = `mamlaka/${roomId}/rtc`;
      const mySide   = isHost ? 'host' : 'guest';
      const peerSide = isHost ? 'guest' : 'host';

      // ── 3. ICE — إرسال ─────────────────────────────────
      pc.onicecandidate = (e) => {
        if (e.candidate)
          fbPush(dbRef(db, `${base}/ice_${mySide}`), e.candidate.toJSON()).catch(()=>{});
      };

      // ── 4. ICE — استقبال ───────────────────────────────
      const iceUnsub = onValue(dbRef(db, `${base}/ice_${peerSide}`), (snap) => {
        if (!snap.exists() || !pc.remoteDescription) return;
        snap.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c.val())).catch(()=>{}));
      });
      unsubsRef.current.push(iceUnsub);

      if (isHost) {
        // ── 5a. المضيف: Offer ──────────────────────────────
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await dbSet(dbRef(db, `${base}/offer`), { type:offer.type, sdp:offer.sdp });

        const ansUnsub = onValue(dbRef(db, `${base}/answer`), async (snap) => {
          if (!snap.exists() || pc.signalingState !== 'have-local-offer') return;
          try { await pc.setRemoteDescription(new RTCSessionDescription(snap.val())); } catch(_){}
        });
        unsubsRef.current.push(ansUnsub);

      } else {
        // ── 5b. الضيف: Answer ─────────────────────────────
        const offerUnsub = onValue(dbRef(db, `${base}/offer`), async (snap) => {
          if (!snap.exists() || pc.signalingState !== 'stable') return;
          try {
            await pc.setRemoteDescription(new RTCSessionDescription(snap.val()));
            const ans = await pc.createAnswer();
            await pc.setLocalDescription(ans);
            await dbSet(dbRef(db, `${base}/answer`), { type:ans.type, sdp:ans.sdp });
          } catch(_){}
        });
        unsubsRef.current.push(offerUnsub);
      }

      // ── 6. VU Meter — مستوى الصوت ──────────────────────
      try {
        const ac  = new AudioContext();
        const src = ac.createMediaStreamSource(stream);
        const anl = ac.createAnalyser(); anl.fftSize = 256;
        src.connect(anl);
        const buf = new Uint8Array(anl.frequencyBinCount);
        let raf;
        const tick = () => {
          anl.getByteFrequencyData(buf);
          setMyLevel(Math.min(100, Math.round(buf.reduce((s,v)=>s+v,0)/buf.length * 2.5)));
          raf = requestAnimationFrame(tick);
        };
        tick();
        stream._vuStop = () => { cancelAnimationFrame(raf); ac.close(); };
      } catch(_){}

    } catch(err) {
      startedRef.current = false;
      setVoiceState('error');
    }
  }, []);

  const toggleMute = useCallback(() => {
    setMuted(m => {
      const next = !m;
      streamRef.current?.getAudioTracks().forEach(t => { t.enabled = !next; });
      return next;
    });
  }, []);

  return { voiceState, muted, myLevel, start, stop, toggleMute };
}

// ══════════════════════════════════════════════════════════
//  🌐  ONLINE MULTIPLAYER — Firebase Realtime Database
// ══════════════════════════════════════════════════════════
function useOnlineGame() {
  const [roomId,      setRoomId]      = useState(null);
  const [playerIdx,   setPlayerIdx]   = useState(null);
  const [remoteState, setRemoteState] = useState(null);
  const pathRef  = useRef(null);
  const unsubRef = useRef(null);

  useEffect(() => () => { if (unsubRef.current) unsubRef.current(); }, []);

  const _listen = (path) => {
    if (unsubRef.current) unsubRef.current();
    const r = dbRef(db, `${path}/state`);
    const unsub = onValue(r, snap => { if (snap.exists()) setRemoteState(snap.val()); });
    unsubRef.current = unsub;
  };

  const push = useCallback((state) => {
    if (!pathRef.current) return;
    dbSet(dbRef(db, `${pathRef.current}/state`), state).catch(() => {});
  }, []);

  const createRoom = useCallback(async (gid) => {
    const rid = Math.random().toString(36).slice(2, 8).toUpperCase();
    const path = `mamlaka/${rid}`;
    await dbSet(dbRef(db, path), { gameId: gid, t: Date.now(), state: null });
    pathRef.current = path;
    setRoomId(rid); setPlayerIdx(0); setRemoteState(null);
    _listen(path);
    return rid;
  }, []);

  const joinRoom = useCallback(async (rid) => {
    const clean = rid.trim().toUpperCase();
    const path = `mamlaka/${clean}`;
    const snap = await dbGet(dbRef(db, path));
    if (!snap.exists()) throw new Error('الغرفة غير موجودة');
    pathRef.current = path;
    setRoomId(clean); setPlayerIdx(1); setRemoteState(null);
    _listen(path);
    return snap.val().gameId;
  }, []);

  const leaveRoom = useCallback(() => {
    if (unsubRef.current) { unsubRef.current(); unsubRef.current = null; }
    pathRef.current = null;
    setRoomId(null); setPlayerIdx(null); setRemoteState(null);
  }, []);

  return { roomId, playerIdx, remoteState, push, createRoom, joinRoom, leaveRoom };
}

// ── نافذة إنشاء/انضمام غرفة أونلاين ────────────────────────
function OnlineRoomModal({ online, gameId, onClose }) {
  const [mode, setMode] = useState("menu");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err,  setErr]  = useState("");
  const [myCode, setMyCode] = useState("");

  const GAME_NAMES = {chess:"شطرنج",ludo:"لودو",baloot:"بلوت",jackaroo:"جاكارو",billiards:"بلياردو"};

  const doCreate = async () => {
    setBusy(true); setErr("");
    try { const rid = await online.createRoom(gameId); setMyCode(rid); setMode("waiting"); }
    catch(e) { setErr("خطأ في الاتصال — تحقق من إعدادات Firebase"); }
    finally { setBusy(false); }
  };

  const doJoin = async () => {
    if (!code.trim()) return;
    setBusy(true); setErr("");
    try { await online.joinRoom(code); onClose(); }
    catch(e) { setErr(e.message || "كود غير صحيح"); }
    finally { setBusy(false); }
  };

  const overlay = {position:"fixed",inset:0,zIndex:3000,background:"rgba(0,0,0,.8)",backdropFilter:"blur(12px)",display:"flex",alignItems:"center",justifyContent:"center"};
  const box = {background:"linear-gradient(160deg,rgba(14,6,36,.99),rgba(6,2,20,.99))",border:"1px solid rgba(124,58,237,.4)",borderRadius:24,padding:"28px 22px",width:"min(340px,92vw)",fontFamily:"'Cairo',sans-serif",direction:"rtl"};
  const btn = (bg, col="#fff") => ({width:"100%",padding:"13px",borderRadius:14,border:"none",background:bg,color:col,cursor:"pointer",fontFamily:"inherit",fontWeight:800,fontSize:15,marginBottom:10});
  const inp = {width:"100%",padding:"12px",borderRadius:12,border:"1.5px solid rgba(124,58,237,.4)",background:"rgba(255,255,255,.07)",color:"#fff",fontSize:20,fontFamily:"inherit",fontWeight:900,outline:"none",textAlign:"center",letterSpacing:6};

  if (mode === "waiting") return (
    <div style={overlay} onClick={onClose}>
      <div style={box} onClick={e=>e.stopPropagation()}>
        <div style={{textAlign:"center",marginBottom:20}}>
          <div style={{fontSize:13,color:"rgba(200,180,255,.6)",marginBottom:8}}>كود الغرفة — شاركه مع صديقك</div>
          <div style={{fontSize:36,fontWeight:900,letterSpacing:8,color:"#f0b429",padding:"16px 0"}}>{myCode}</div>
          <div style={{fontSize:12,color:"rgba(200,180,255,.45)"}}>بانتظار انضمام المنافس…</div>
          <div style={{width:32,height:32,border:"3px solid rgba(124,58,237,.6)",borderTopColor:"#a78bfa",borderRadius:"50%",animation:"spin 1s linear infinite",margin:"14px auto 0"}}/>
        </div>
        <button style={btn("rgba(255,255,255,.06)","rgba(200,180,255,.5)")} onClick={()=>{online.leaveRoom();setMode("menu");}}>إلغاء</button>
      </div>
    </div>
  );

  if (mode === "join") return (
    <div style={overlay} onClick={()=>setMode("menu")}>
      <div style={box} onClick={e=>e.stopPropagation()}>
        <div style={{fontSize:17,fontWeight:900,color:"#fff",marginBottom:18}}>انضم بكود</div>
        <input style={inp} value={code} onChange={e=>setCode(e.target.value.toUpperCase())} placeholder="XXXXXX" maxLength={8}/>
        {err && <div style={{color:"#f87171",fontSize:12,margin:"6px 0"}}>{err}</div>}
        <button style={{...btn("#7c3aed"),marginTop:12}} onClick={doJoin} disabled={busy}>
          {busy?"جارٍ الاتصال…":"انضم"}
        </button>
        <button style={btn("rgba(255,255,255,.06)","rgba(200,180,255,.5)")} onClick={()=>{setMode("menu");setErr("");}}>رجوع</button>
      </div>
    </div>
  );

  return (
    <div style={overlay} onClick={onClose}>
      <div style={box} onClick={e=>e.stopPropagation()}>
        <div style={{fontSize:17,fontWeight:900,color:"#fff",marginBottom:4}}>🌐 لعب أونلاين</div>
        <div style={{fontSize:12,color:"rgba(200,180,255,.5)",marginBottom:20}}>{GAME_NAMES[gameId]||""} — لاعبان عبر الإنترنت</div>
        <button style={btn("linear-gradient(135deg,#7c3aed,#5b21b6)")} onClick={doCreate} disabled={busy}>
          {busy?"جارٍ الإنشاء…":"إنشاء غرفة جديدة"}
        </button>
        <button style={btn("rgba(124,58,237,.2)","#c4b5fd")} onClick={()=>setMode("join")}>
          انضم بكود
        </button>
        {err && <div style={{color:"#f87171",fontSize:12,margin:"6px 0"}}>{err}</div>}
        <button style={{...btn("rgba(255,255,255,.05)","rgba(200,180,255,.4)"),marginTop:4}} onClick={onClose}>إلغاء</button>
      </div>
    </div>
  );
}

// ── inject styles once ──────────────────────────────────
function GS() {
  useEffect(() => {
    const s = document.createElement("style");
    s.textContent = `
@import url('https://fonts.googleapis.com/css2?family=Cairo:wght@400;700;800;900&display=swap');
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;user-select:none}
body{margin:0;background:#03010c;font-family:'Cairo',sans-serif;overflow:hidden}
::-webkit-scrollbar{width:3px}::-webkit-scrollbar-thumb{background:#2a104a;border-radius:2px}
@keyframes floatY{0%,100%{transform:translateY(0)}50%{transform:translateY(-10px)}}
@keyframes shimmer{0%{background-position:-300% 0}100%{background-position:300% 0}}
@keyframes popIn{0%{transform:scale(.4);opacity:0}65%{transform:scale(1.15)}100%{transform:scale(1);opacity:1}}
@keyframes slideUp{from{transform:translateY(22px);opacity:0}to{transform:translateY(0);opacity:1}}
@keyframes confettiFall{0%{transform:translateY(-10px) rotate(0);opacity:1}100%{transform:translateY(280px) rotate(900deg);opacity:0}}
@keyframes dealCard{from{transform:translateX(-70px) rotate(-18deg) scale(.5);opacity:0}to{transform:none;opacity:1}}
@keyframes twinkle{0%{opacity:.2}100%{opacity:.9}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
@keyframes shake{0%,100%{transform:translateX(0)}20%,60%{transform:translateX(-6px)}40%,80%{transform:translateX(6px)}}
@keyframes fadeIn{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}
@keyframes shake{0%,100%{transform:translateX(0)}20%{transform:translateX(-8px)}40%{transform:translateX(8px)}60%{transform:translateX(-5px)}80%{transform:translateX(5px)}}
@keyframes fadeIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
    `;
    document.head.appendChild(s);
    return () => s.remove();
  }, []);
  return null;
}

// ── theme ────────────────────────────────────────────────
const BG   = "#03010c";
const DARK = "#06021a";
const CARD = "#0e0826";
const B1   = "#160c34";
const B2   = "#1e1248";
const GOLD = "#f0b429";
const MUTT = "#4b5569";

const PC = ["#dc2626","#16a34a","#2563eb","#d97706"];
const PN = ["أنت","ناصر","سارة","خالد"];
const PAV= ["🧙","⚔️","🏹","🛡️"];

function lh(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, ((n >> 16) & 255) + amt);
  const g = Math.min(255, ((n >>  8) & 255) + amt);
  const b = Math.min(255, ( n        & 255) + amt);
  return `rgb(${r},${g},${b})`;
}
function dk(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.max(0, ((n >> 16) & 255) - amt);
  const g = Math.max(0, ((n >>  8) & 255) - amt);
  const b = Math.max(0, ( n        & 255) - amt);
  return `rgb(${r},${g},${b})`;
}

// ── shared widgets ───────────────────────────────────────
function Stars() {
  return (
    <div style={{position:"fixed",inset:0,pointerEvents:"none",overflow:"hidden",zIndex:0}}>
      {Array.from({length:80},(_,i) => (
        <div key={i} style={{
          position:"absolute",
          left:`${(Math.sin(i*7.3)*.5+.5)*100}%`,
          top:`${(Math.cos(i*5.7)*.5+.5)*100}%`,
          width:`${.5+Math.sin(i*3.1)*.5}px`,
          height:`${.5+Math.sin(i*3.1)*.5}px`,
          background:"rgba(255,255,255,.7)",
          borderRadius:"50%",
          animation:`twinkle ${1.5+((i*37)%25)*.1}s ${(i*13)%40*.1}s infinite alternate`,
        }}/>
      ))}
    </div>
  );
}

function Confetti({on}) {
  if (!on) return null;
  const cols = [GOLD,"#dc2626","#16a34a","#2563eb","#a855f7","#ec4899","#06b6d4"];
  return (
    <div style={{position:"fixed",inset:0,pointerEvents:"none",overflow:"hidden",zIndex:9999}}>
      {Array.from({length:50},(_,i) => (
        <div key={i} style={{
          position:"absolute",
          left:`${3+(i*179)%94}%`,
          top:-20,
          width:`${7+(i*31)%12}px`,
          height:`${7+(i*31)%12}px`,
          background:cols[i%cols.length],
          borderRadius:(i%3===0)?"50%":"3px",
          animation:`confettiFall ${1.1+(i%23)*.1}s ${(i%7)*.11}s both ease-in`,
        }}/>
      ))}
    </div>
  );
}

function Toast({msg, color}) {
  if (!msg) return null;
  const c = color || GOLD;
  return (
    <div style={{
      textAlign:"center",padding:"7px 16px",borderRadius:14,margin:"0 0 7px",
      background:`${c}1a`,border:`1px solid ${c}50`,
      color:c,fontWeight:800,fontSize:13,animation:"popIn .3s both",
    }}>
      {msg}
    </div>
  );
}

function ScorePill({label, score, color, active, sub}) {
  return (
    <div style={{
      flex:1, borderRadius:16, padding:"9px 10px 7px", transition:"all .3s",
      background: active
        ? `linear-gradient(145deg,${color}22,${color}0a)`
        : `linear-gradient(145deg,${CARD},${DARK})`,
      border:`2px solid ${active ? color : B1}`,
      boxShadow: active ? `0 0 22px ${color}44` : "none",
    }}>
      <div style={{fontSize:10,fontWeight:800,color:active?color:MUTT,marginBottom:1}}>{label}</div>
      <div style={{fontSize:34,fontWeight:900,color:"#fff",lineHeight:1}}>{score}</div>
      {sub && <div style={{fontSize:9,color:MUTT,marginTop:2}}>{sub}</div>}
    </div>
  );
}

function Shell({title, icon, accent, onBack, onReset, onShowOnline, online, children}) {
  return (
    <div style={{
      minHeight:"100dvh",background:BG,direction:"rtl",
      maxWidth:440,margin:"0 auto",display:"flex",flexDirection:"column",
      fontFamily:"'Cairo',sans-serif",position:"relative",zIndex:1,
    }}>
      <div style={{
        position:"sticky",top:0,zIndex:100,
        padding:"9px 12px",display:"flex",alignItems:"center",gap:8,
        background:`linear-gradient(180deg,${accent}28 0%,rgba(3,1,12,.96) 100%)`,
        borderBottom:`1px solid ${accent}35`,backdropFilter:"blur(16px)",
      }}>
        <button onClick={onBack} style={{
          padding:"5px 12px",borderRadius:9,
          border:`1px solid ${MUTT}40`,background:`${DARK}cc`,
          color:MUTT,cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,
        }}>← رجوع</button>
        <div style={{
          flex:1,textAlign:"center",fontWeight:900,fontSize:17,
          color:accent,textShadow:`0 0 28px ${accent}99`,
        }}>
          {icon} {title}
          {online?.roomId && <span style={{fontSize:9,color:"#4ade80",marginRight:4}}>● {online.roomId}</span>}
        </div>
        {onShowOnline && (
          <button onClick={onShowOnline} style={{
            padding:"5px 8px",borderRadius:9,
            border:`1px solid ${online?.roomId?"rgba(74,222,128,.4)":"rgba(124,58,237,.4)"}`,
            background:online?.roomId?"rgba(74,222,128,.1)":"rgba(124,58,237,.1)",
            color:online?.roomId?"#4ade80":"#a78bfa",
            cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,
          }}>🌐</button>
        )}
        <button onClick={onReset} style={{
          padding:"5px 12px",borderRadius:9,
          border:"1px solid #ef444444",background:"#2a0a0acc",
          color:"#ef4444",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,
        }}>↺ جديد</button>
      </div>
      <div style={{flex:1,padding:"8px 8px 28px",overflowY:"auto"}}>{children}</div>
    </div>
  );
}

// ── SVG Playing Card ─────────────────────────────────────
function Card({rank,suit,faceDown,selected,onClick,w,h,rot,faded,noAnim,delay}) {
  const W  = w || 58;
  const H  = h || 84;
  const RO = rot || 0;
  const DL = delay || 0;
  const red  = suit === "♥" || suit === "♦";
  const fc   = red ? "#b91c1c" : "#0f172a";
  const face = rank === "J" || rank === "Q" || rank === "K";
  const glyph = rank === "J" ? "♞" : rank === "Q" ? "♛" : "♚";
  const uid  = `cd${rank}${suit}${W}`.replace(/[^a-zA-Z0-9]/g,"x");
  const raised = selected ? "translateY(-22px) scale(1.12)" : "scale(1)";

  const style = {
    cursor: onClick ? "pointer" : "default",
    flexShrink: 0,
    display: "block",
    opacity: faded ? .46 : 1,
    transform: `rotate(${RO}deg) ${raised}`,
    transition: noAnim ? "none" : "transform .26s cubic-bezier(.34,1.56,.64,1)",
    filter: selected
      ? "drop-shadow(0 0 16px rgba(240,180,41,1)) drop-shadow(0 10px 22px rgba(0,0,0,.8))"
      : "drop-shadow(0 3px 10px rgba(0,0,0,.7))",
    animation: (!noAnim && DL) ? `dealCard .38s ${DL}s both` : "none",
  };

  if (faceDown) {
    return (
      <svg width={W} height={H} viewBox="0 0 58 84" onClick={onClick} style={style}>
        <defs>
          <linearGradient id={uid+"B"} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#152660"/>
            <stop offset="100%" stopColor="#0d1558"/>
          </linearGradient>
        </defs>
        <rect width={58} height={84} rx={6} fill={`url(#${uid}B)`} stroke="rgba(255,255,255,.15)" strokeWidth={.8}/>
        <rect x={3} y={3} width={52} height={78} rx={5} fill="none" stroke="rgba(255,255,255,.08)" strokeWidth={.8}/>
      </svg>
    );
  }

  return (
    <svg width={W} height={H} viewBox="0 0 58 84" onClick={onClick} style={style}>
      <defs>
        <linearGradient id={uid+"F"} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#fff"/>
          <stop offset="100%" stopColor="#edf0f7"/>
        </linearGradient>
        <linearGradient id={uid+"G"} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="rgba(255,255,255,.22)"/>
          <stop offset="100%" stopColor="rgba(255,255,255,0)"/>
        </linearGradient>
      </defs>
      <rect width={58} height={84} rx={6} fill={`url(#${uid}F)`}
        stroke={selected ? "rgba(240,180,41,.9)" : "rgba(0,0,0,.22)"}
        strokeWidth={selected ? 2 : 1}/>
      <text x={3.5} y={13} fontSize={10.5} fontWeight="800" fill={fc} fontFamily="Georgia,serif">{rank}</text>
      <text x={3.5} y={21} fontSize={8.5} fill={fc}>{suit}</text>
      <g transform="rotate(180,29,42)">
        <text x={3.5} y={13} fontSize={10.5} fontWeight="800" fill={fc} fontFamily="Georgia,serif">{rank}</text>
        <text x={3.5} y={21} fontSize={8.5} fill={fc}>{suit}</text>
      </g>
      {rank === "A" && (
        <text x={29} y={48} textAnchor="middle" dominantBaseline="middle" fontSize={34} fill={fc}>{suit}</text>
      )}
      {face && (
        <>
          <rect x={8} y={14} width={42} height={56} rx={3} fill={`${fc}0d`} stroke={`${fc}22`} strokeWidth={1}/>
          <text x={29} y={44} textAnchor="middle" dominantBaseline="middle" fontSize={28} fill={fc}>{glyph}</text>
          <text x={29} y={63} textAnchor="middle" fontSize={12} fontWeight="900" fill={fc} fontFamily="Georgia,serif">{rank}</text>
        </>
      )}
      {!face && rank !== "A" && (
        <text x={29} y={48} textAnchor="middle" dominantBaseline="middle" fontSize={22} fill={fc}>{suit}</text>
      )}
      <rect width={58} height={42} rx={6} fill={`url(#${uid}G)`} pointerEvents="none"/>
      <rect width={58} height={84} rx={6} fill="none" stroke="rgba(255,255,255,.38)" strokeWidth={.5} pointerEvents="none"/>
    </svg>
  );
}

/* ════════════════════════════════════════════════════════
   HOME
════════════════════════════════════════════════════════ */

const TICKER_MSGS = [
  "👑 سلطان حقق المركز الأول في بطولة البلياردو ودخل قائمة الملوك!",
  "🔥 ناصر فاز بـ ١٥ مباراة متتالية في اللودو!",
  "💎 سارة أكملت بطولة البلوت بدون خسارة واحدة!",
  "⚡ تحدي جديد: بطولة الجاكارو الليلية — الجائزة ٥٠٠ كأس!",
  "🏆 أحمد ارتقى لرتبة المحترف في مملكة العب!",
  "🎯 بطولة البلياردو الكبرى تبدأ خلال ساعتين — سجّل الآن!",
];

const TOURNAMENTS = [
  {id:1,name:"بطولة مملكة العب الكبرى",game:"🎱",gameId:"billiards",color:"#16a34a",prize:"٥٠٠ 🏆",players:64, live:true, ends:"٢ ساعة"},
  {id:2,name:"كأس اللودو الذهبي",   game:"🎲",gameId:"ludo",     color:"#7c3aed",prize:"٣٠٠ 🥇",players:128,live:true, ends:"٤ ساعات"},
  {id:3,name:"بطولة البلوت الليلية",game:"🃏",gameId:"baloot",   color:"#f0b429",prize:"٢٠٠ 💎",players:32, live:false,ends:"غداً"},
  {id:4,name:"الجاكارو الدوري",      game:"♟", gameId:"jackaroo",color:"#0891b2",prize:"١٠٠ ⚡",players:16, live:true, ends:"١ ساعة"},
];

const LIVE_ROOMS = [
  {id:"vr1",name:"غرفة الأبطال 🔥",game:"🎱",gameId:"billiards",col:"#16a34a",players:[{av:1},{av:2},{av:0}],maxPlayers:6,live:true, desc:"بلياردو تنافسي"},
  {id:"vr2",name:"روم اللودو الحماسي",game:"🎲",gameId:"ludo",  col:"#7c3aed",players:[{av:3},{av:4}],          maxPlayers:4,live:true, desc:"اللودو الملكي"},
  {id:"vr3",name:"كأس البلوت الذهبي",game:"🃏",gameId:"baloot", col:"#f0b429",players:[{av:5},{av:1},{av:2},{av:3}],maxPlayers:4,live:true, desc:"جولة نهائية"},
  {id:"vr4",name:"الجاكارو المحترفين",game:"♟",gameId:"jackaroo",col:"#0891b2",players:[{av:6},{av:0}],         maxPlayers:4,live:false,desc:"للمحترفين فقط"},
];

const LEADERBOARD = [
  {rank:1,name:"سلطان",av:0,score:4280,badge:"👑 ملك",  col:"#f0b429",glow:"rgba(240,180,41,.8)"},
  {rank:2,name:"ناصر", av:1,score:3740,badge:"💎 محترف",col:"#94a3b8",glow:"rgba(148,163,184,.6)"},
  {rank:3,name:"سارة", av:2,score:3190,badge:"⚔️ مقاتل",col:"#b87333",glow:"rgba(184,115,51,.6)"},
];

const GAMES = [
  {id:"billiards",name:"البلياردو",icon:"🎱",color:"#16a34a",glow:"rgba(22,163,74,.7)", desc:"فيزياء 3D · عصا احترافية",players:1247},
  {id:"ludo",    name:"اللودو",   icon:"🎲",color:"#7c3aed",glow:"rgba(124,58,237,.7)",desc:"نرد 3D · أكل وتكسير",     players:3821},
  {id:"baloot",  name:"البلوت",   icon:"🃏",color:"#b45309",glow:"rgba(180,83,9,.7)",  desc:"بيلوت · ذكاء اصطناعي",  players:892},
  {id:"jackaroo",name:"الجاكارو", icon:"♟", color:"#0891b2",glow:"rgba(8,145,178,.7)", desc:"لوح دائري · كروت",       players:556},
  {id:"chess",   name:"الشطرنج",  icon:"♜", color:"#e2e8f0",glow:"rgba(226,232,240,.7)",desc:"كلاسيكي · ذكاء اصطناعي",players:2104},
];

// ── مكوّنات خفيفة خارج Home (لا تُعاد إنشاؤها) ─────────
// ── GameCard ─────────────────────────────────────────────
function GameCard({g, onSelect}) {
  return (
    <div
      onPointerDown={e=>{e.currentTarget.style.transform="scale(.93)translateY(2px)";e.currentTarget.style.filter=`brightness(.85)`;}}
      onPointerUp={e=>{e.currentTarget.style.transform="";e.currentTarget.style.filter="";}}
      onPointerLeave={e=>{e.currentTarget.style.transform="";e.currentTarget.style.filter="";}}
      onClick={()=>{ onSelect(g.id); try{window.navigator?.vibrate?.(25);}catch(_){} }}
      style={{
        borderRadius:20,overflow:"hidden",cursor:"pointer",
        background:`linear-gradient(145deg,rgba(255,255,255,.075) 0%,rgba(0,0,0,.2) 100%)`,
        border:`1px solid ${g.color}44`,
        boxShadow:`0 4px 24px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.05), inset 0 1px 0 rgba(255,255,255,.08)`,
        transition:"transform .16s cubic-bezier(.34,1.5,.64,1), filter .16s",
        position:"relative",
        backdropFilter:"blur(8px)",
      }}>
      {/* Gradient corner */}
      <div style={{position:"absolute",top:0,right:0,width:80,height:80,background:`radial-gradient(circle at top right,${g.color}22,transparent 70%)`,pointerEvents:"none"}}/>
      {/* Bottom glow line */}
      <div style={{position:"absolute",bottom:0,left:0,right:0,height:1,background:`linear-gradient(90deg,transparent,${g.color}66,transparent)`,pointerEvents:"none"}}/>

      <div style={{padding:"16px 14px 14px",position:"relative",zIndex:1}}>
        <div style={{fontSize:40,lineHeight:1,marginBottom:10,filter:`drop-shadow(0 0 10px ${g.color}99)`}}>{g.icon}</div>
        <div style={{fontSize:17,fontWeight:900,color:"#fff",marginBottom:3,letterSpacing:"-.3px"}}>{g.name}</div>
        <div style={{fontSize:10,color:"rgba(200,185,255,.42)",marginBottom:12,lineHeight:1.5}}>{g.desc}</div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div style={{display:"flex",alignItems:"center",gap:4}}>
            <div style={{width:5,height:5,borderRadius:"50%",background:"#22c55e",boxShadow:"0 0 6px #22c55e",animation:"neonPulse 1.4s infinite"}}/>
            <span style={{fontSize:9,color:"rgba(200,200,200,.4)",fontVariantNumeric:"tabular-nums"}}>{g.players.toLocaleString("ar-SA")}</span>
          </div>
          <div style={{padding:"4px 12px",borderRadius:20,background:`${g.color}20`,border:`1px solid ${g.color}55`,fontSize:10,fontWeight:800,color:g.color,letterSpacing:".5px"}}>العب</div>
        </div>
      </div>
    </div>
  );
}

// ── TournCard ─────────────────────────────────────────────
function TournCard({t, onSelect}) {
  return (
    <div onClick={()=>onSelect(t.gameId)} style={{
      flexShrink:0, width:188, borderRadius:18, overflow:"hidden",
      background:"rgba(255,255,255,.045)",
      border:`1px solid ${t.color}44`,
      boxShadow:`0 0 20px ${t.color}18, inset 0 1px 0 rgba(255,255,255,.07)`,
      cursor:"pointer", position:"relative",
      backdropFilter:"blur(8px)",
    }}>
      {t.live&&(
        <div style={{position:"absolute",top:10,left:10,display:"flex",alignItems:"center",gap:4,padding:"3px 8px",borderRadius:20,background:"rgba(239,68,68,.18)",border:"1px solid rgba(239,68,68,.45)"}}>
          <div style={{width:5,height:5,borderRadius:"50%",background:"#ef4444",animation:"neonPulse .7s infinite"}}/>
          <span style={{fontSize:8,fontWeight:800,color:"#ef4444",letterSpacing:1}}>LIVE</span>
        </div>
      )}
      <div style={{padding:"36px 14px 14px"}}>
        <div style={{fontSize:30,marginBottom:8,filter:`drop-shadow(0 0 8px ${t.color}88)`}}>{t.game}</div>
        <div style={{fontSize:12,fontWeight:900,color:"#fff",marginBottom:3,lineHeight:1.3}}>{t.name}</div>
        <div style={{fontSize:9,color:"rgba(200,180,255,.4)",marginBottom:10}}>ينتهي خلال {t.ends}</div>
        <div style={{display:"flex",alignItems:"center",gap:6,padding:"5px 10px",borderRadius:10,background:"rgba(240,180,41,.08)",border:"1px solid rgba(240,180,41,.2)",marginBottom:8}}>
          <span style={{fontSize:13,filter:"drop-shadow(0 0 5px rgba(240,180,41,.8))"}}>🏆</span>
          <span style={{fontSize:13,fontWeight:900,color:"#f0b429"}}>{t.prize}</span>
        </div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div style={{fontSize:9,color:"rgba(200,180,255,.35)"}}>{t.players} لاعب</div>
          <button style={{padding:"4px 10px",borderRadius:9,border:"none",background:`${t.color}33`,color:t.color,cursor:"pointer",fontFamily:"inherit",fontWeight:800,fontSize:10}}>انضم</button>
        </div>
      </div>
    </div>
  );
}

// ── Home ─────────────────────────────────────────────────
function Home({onSelect}) {
  const [tickerIdx,  setTickerIdx]  = useState(0);
  const [tickerAnim, setTickerAnim] = useState(true);
  const [joiningRoom,setJoiningRoom]= useState(null);
  const [heroLoaded, setHeroLoaded] = useState(false);

  useEffect(()=>{
    const t=setTimeout(()=>setHeroLoaded(true),80);
    return()=>clearTimeout(t);
  },[]);

  useEffect(()=>{
    const iv=setInterval(()=>{
      setTickerAnim(false);
      setTimeout(()=>{ setTickerIdx(i=>(i+1)%TICKER_MSGS.length); setTickerAnim(true); },280);
    },4500);
    return()=>clearInterval(iv);
  },[]);

  const quickJoin=(room)=>{
    setJoiningRoom(room.id);
    setTimeout(()=>{ setJoiningRoom(null); onSelect(room.gameId); },600);
  };

  return (
    <div style={{
      minHeight:"100dvh",
      background:"#03010c",
      direction:"rtl",fontFamily:"'Cairo',sans-serif",
      overflowX:"hidden",overflowY:"auto",
      position:"relative",
      WebkitOverflowScrolling:"touch",
    }}>
      <style>{`
        @keyframes arenaIn{from{opacity:0;transform:translateY(22px)}to{opacity:1;transform:translateY(0)}}
        @keyframes shimmer{0%{background-position:0% 50%}100%{background-position:300% 50%}}
        @keyframes neonPulse{0%,100%{opacity:.55}50%{opacity:1}}
        @keyframes fabRing{0%{transform:scale(1);opacity:.5}100%{transform:scale(1.9);opacity:0}}
        @keyframes spin{to{transform:rotate(360deg)}}
        @keyframes scanLine{0%{transform:translateY(-100%)}100%{transform:translateY(100vh)}}
        @keyframes heroSlide{from{opacity:0;transform:translateY(-14px)}to{opacity:1;transform:translateY(0)}}
        @keyframes statPop{from{opacity:0;transform:scale(.7)}to{opacity:1;transform:scale(1)}}
      `}</style>

      {/* ── خلفية ambient ── */}
      <div style={{position:"fixed",inset:0,pointerEvents:"none",zIndex:0,overflow:"hidden"}}>
        {/* blob رئيسي */}
        <div style={{position:"absolute",top:"-10%",left:"50%",transform:"translateX(-50%)",width:"140%",height:"60%",background:"radial-gradient(ellipse,rgba(124,58,237,.12) 0%,rgba(8,145,178,.06) 40%,transparent 70%)",borderRadius:"50%"}}/>
        {/* grid دقيقة */}
        <svg style={{position:"absolute",inset:0,opacity:.028}} width="100%" height="100%">
          <defs><pattern id="hg" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M40 0L0 0 0 40" fill="none" stroke="#7c3aed" strokeWidth=".8"/>
          </pattern></defs>
          <rect width="100%" height="100%" fill="url(#hg)"/>
        </svg>
        {/* scan line */}
        <div style={{position:"absolute",left:0,right:0,height:"1px",background:"linear-gradient(90deg,transparent,rgba(124,58,237,.18),transparent)",animation:"scanLine 8s linear infinite",pointerEvents:"none"}}/>
      </div>

      <div style={{position:"relative",zIndex:1,maxWidth:440,margin:"0 auto",paddingBottom:100}}>

        {/* ── HERO ── */}
        <div style={{
          padding:"32px 16px 0",
          textAlign:"center",
          opacity:heroLoaded?1:0,
          transform:heroLoaded?"translateY(0)":"translateY(-16px)",
          transition:"all .6s cubic-bezier(.34,.8,.64,1)",
        }}>
          {/* كلمة مملكة العب */}
          <h1 style={{
            margin:"0 0 6px",
            fontSize:52,fontWeight:900,
            letterSpacing:"-3px",lineHeight:1,
            background:"linear-gradient(120deg,#b8870e 0%,#f0b429 28%,#fffde0 48%,#f0b429 68%,#b8870e 100%)",
            WebkitBackgroundClip:"text",WebkitTextFillColor:"transparent",
            backgroundSize:"300%",animation:"shimmer 3s linear infinite",
          }}>مملكة العب</h1>

          <div style={{
            fontSize:11,fontWeight:700,letterSpacing:"1.5px",
            color:"rgba(200,180,255,.45)",
            marginBottom:22,textTransform:"uppercase",
          }}>⚡ ملكك — العب واربح</div>

          {/* الإحصاءات */}
          <div style={{display:"flex",justifyContent:"center",gap:0,marginBottom:24}}>
            {[
              {v:"٦٥٠٠+",l:"أونلاين",c:"#22c55e",delay:.1},
              {v:"٥",    l:"ألعاب",  c:"#a78bfa",delay:.2},
              {v:"٨",    l:"بطولات", c:"#f0b429", delay:.3},
            ].map(({v,l,c,delay},i)=>(
              <div key={l} style={{
                flex:1,padding:"12px 4px",
                borderRight:i<2?"1px solid rgba(255,255,255,.07)":"none",
                animation:`statPop .5s ${delay}s both`,
              }}>
                <div style={{fontSize:22,fontWeight:900,color:c,lineHeight:1,textShadow:`0 0 14px ${c}88`}}>{v}</div>
                <div style={{fontSize:9,color:"rgba(200,180,255,.38)",marginTop:3,letterSpacing:".5px"}}>{l}</div>
              </div>
            ))}
          </div>
        </div>

        {/* ── Ticker ── */}
        <div style={{
          display:"flex",alignItems:"center",
          background:"linear-gradient(90deg,rgba(240,180,41,.07),rgba(240,180,41,.04))",
          borderTop:"1px solid rgba(240,180,41,.2)",
          borderBottom:"1px solid rgba(240,180,41,.15)",
          padding:"6px 0",overflow:"hidden",marginBottom:0,
        }}>
          <div style={{flexShrink:0,padding:"2px 12px 2px 14px",borderLeft:"1px solid rgba(240,180,41,.28)",display:"flex",alignItems:"center",gap:6}}>
            <div style={{width:6,height:6,borderRadius:"50%",background:"#f0b429",boxShadow:"0 0 6px #f0b429",animation:"neonPulse .9s infinite"}}/>
            <span style={{fontSize:9,fontWeight:900,color:"#f0b429",letterSpacing:"1px",whiteSpace:"nowrap"}}>LIVE</span>
          </div>
          <div style={{
            flex:1,overflow:"hidden",padding:"0 14px",
            opacity:tickerAnim?1:0,
            transform:tickerAnim?"translateY(0)":"translateY(6px)",
            transition:"all .28s ease",
          }}>
            <div style={{fontSize:11,fontWeight:700,color:"rgba(245,225,140,.8)",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{TICKER_MSGS[tickerIdx]}</div>
          </div>
        </div>

        {/* ── Leaderboard ── */}
        <div style={{padding:"20px 14px 8px"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
            <div style={{width:3,height:18,borderRadius:2,background:"linear-gradient(180deg,#f0b429,#b45309)",boxShadow:"0 0 8px rgba(240,180,41,.5)"}}/>
            <div style={{fontSize:15,fontWeight:900,color:"#fff",letterSpacing:"-.3px"}}>قائمة الصدارة</div>
          </div>

          <div style={{borderRadius:20,overflow:"hidden",background:"rgba(255,255,255,.035)",border:"1px solid rgba(240,180,41,.15)",backdropFilter:"blur(8px)"}}>
            {LEADERBOARD.map((p,i)=>(
              <div key={i} style={{
                display:"flex",alignItems:"center",gap:10,
                padding:"11px 14px",
                borderBottom:i<2?"1px solid rgba(255,255,255,.045)":"none",
                background:i===0?"linear-gradient(90deg,rgba(240,180,41,.06),transparent)":"none",
              }}>
                {/* Rank badge */}
                <div style={{
                  width:28,height:28,borderRadius:9,flexShrink:0,
                  display:"flex",alignItems:"center",justifyContent:"center",
                  background:i===0?"rgba(240,180,41,.18)":i===1?"rgba(148,163,184,.1)":"rgba(184,115,51,.1)",
                  fontSize:i===0?16:13,
                }}>{i===0?"👑":i===1?"🥈":"🥉"}</div>

                {/* Avatar */}
                <div style={{
                  width:36,height:36,borderRadius:12,flexShrink:0,
                  background:`linear-gradient(145deg,${AV_BG[p.av]},${AV_BG[p.av]}88)`,
                  display:"flex",alignItems:"center",justifyContent:"center",padding:7,
                  boxShadow:`0 0 12px ${p.col}33`,
                  border:`1px solid ${p.col}33`,
                }}><AvatarSVG index={p.av} size={20}/></div>

                <div style={{flex:1}}>
                  <div style={{fontSize:14,fontWeight:900,color:p.col,letterSpacing:"-.2px"}}>{p.name}</div>
                  <div style={{
                    fontSize:9,padding:"1px 7px",borderRadius:9,
                    background:`${p.col}14`,border:`1px solid ${p.col}2e`,
                    color:p.col,display:"inline-block",marginTop:2,letterSpacing:".5px",
                  }}>{p.badge}</div>
                </div>

                <div style={{fontSize:17,fontWeight:900,color:p.col,letterSpacing:"-1px",fontVariantNumeric:"tabular-nums"}}>{p.score.toLocaleString("ar-SA")}</div>
              </div>
            ))}
          </div>
        </div>

        {/* ── البطولات ── */}
        <div style={{padding:"8px 14px 18px"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
            <div style={{width:3,height:18,borderRadius:2,background:"linear-gradient(180deg,#ef4444,#f97316)",boxShadow:"0 0 8px rgba(239,68,68,.5)"}}/>
            <div style={{fontSize:15,fontWeight:900,color:"#fff",letterSpacing:"-.3px"}}>البطولات المباشرة</div>
            <div style={{
              padding:"2px 9px",borderRadius:9,
              background:"rgba(239,68,68,.14)",border:"1px solid rgba(239,68,68,.38)",
              fontSize:9,fontWeight:800,color:"#ef4444",
              display:"flex",alignItems:"center",gap:4,letterSpacing:1,
              animation:"neonPulse .8s infinite",
            }}>
              <div style={{width:4,height:4,borderRadius:"50%",background:"#ef4444"}}/>LIVE
            </div>
          </div>
          <div style={{display:"flex",gap:10,overflowX:"auto",paddingBottom:4,scrollbarWidth:"none"}}>
            {TOURNAMENTS.map(t=><TournCard key={t.id} t={t} onSelect={onSelect}/>)}
          </div>
        </div>

        {/* ── الألعاب ── */}
        <div style={{padding:"0 14px"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:16}}>
            <div style={{width:3,height:18,borderRadius:2,background:"linear-gradient(180deg,#7c3aed,#06b6d4)",boxShadow:"0 0 8px rgba(124,58,237,.5)"}}/>
            <div style={{fontSize:15,fontWeight:900,color:"#fff",letterSpacing:"-.3px"}}>اختر لعبتك</div>
            <div style={{marginRight:"auto",fontSize:10,color:"rgba(200,180,255,.3)",letterSpacing:".5px"}}>٥ ألعاب</div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:11}}>
            {GAMES.map((g,i)=>(
              <div key={g.id} style={{animation:`arenaIn .45s ${i*.08}s both`}}>
                <GameCard g={g} onSelect={onSelect}/>
              </div>
            ))}
          </div>
        </div>

        {/* ── الغرف الصوتية ── */}
        <div style={{padding:"20px 14px 8px"}}>
          <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:14}}>
            <div style={{width:3,height:18,borderRadius:2,background:"linear-gradient(180deg,#22c55e,#15803d)",boxShadow:"0 0 8px rgba(34,197,94,.5)"}}/>
            <div style={{fontSize:15,fontWeight:900,color:"#fff",letterSpacing:"-.3px"}}>التحديات الصوتية</div>
            <div style={{
              padding:"2px 8px",borderRadius:9,
              background:"rgba(34,197,94,.1)",border:"1px solid rgba(34,197,94,.3)",
              fontSize:9,fontWeight:800,color:"#22c55e",
              display:"flex",alignItems:"center",gap:4,
            }}>
              <div style={{width:4,height:4,borderRadius:"50%",background:"#22c55e",animation:"neonPulse .9s infinite"}}/>
              {LIVE_ROOMS.filter(r=>r.live).length} مباشر
            </div>
          </div>

          <div style={{display:"flex",flexDirection:"column",gap:10}}>
            {LIVE_ROOMS.map((room,ri)=>{
              const isJoining=joiningRoom===room.id;
              return(
                <div key={room.id} style={{
                  borderRadius:18,overflow:"hidden",
                  background:"rgba(255,255,255,.038)",
                  border:`1px solid ${room.live?room.col+"38":"rgba(255,255,255,.07)"}`,
                  backdropFilter:"blur(8px)",
                  boxShadow:room.live?`0 0 18px ${room.col}12`:"none",
                  animation:`arenaIn .4s ${ri*.07}s both`,
                }}>
                  <div style={{padding:"11px 13px"}}>
                    <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:9}}>
                      <div style={{
                        width:38,height:38,borderRadius:12,flexShrink:0,
                        background:`${room.col}1a`,border:`1px solid ${room.col}33`,
                        display:"flex",alignItems:"center",justifyContent:"center",
                        fontSize:20,
                      }}>{room.game}</div>
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{fontSize:13,fontWeight:900,color:"#fff",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",letterSpacing:"-.2px"}}>{room.name}</div>
                        <div style={{fontSize:10,color:"rgba(200,180,255,.38)"}}>{room.desc}</div>
                      </div>
                      {room.live&&<div style={{width:7,height:7,borderRadius:"50%",background:"#22c55e",boxShadow:"0 0 8px #22c55e",animation:"neonPulse 1.2s infinite",flexShrink:0}}/>}
                    </div>

                    <div style={{display:"flex",alignItems:"center",gap:10}}>
                      {/* Avatars */}
                      <div style={{display:"flex"}}>
                        {room.players.map((p,pi)=>(
                          <div key={pi} style={{
                            width:28,height:28,borderRadius:"50%",
                            background:`${AV_BG[p.av%12]}99`,
                            display:"flex",alignItems:"center",justifyContent:"center",
                            padding:5,border:"2px solid #03010c",
                            marginLeft:pi>0?-10:0,
                            zIndex:room.players.length-pi,position:"relative",
                          }}>
                            <AvatarSVG index={p.av} size={16}/>
                          </div>
                        ))}
                        <div style={{
                          width:26,height:26,borderRadius:"50%",
                          background:"rgba(255,255,255,.06)",border:"2px solid rgba(255,255,255,.1)",
                          display:"flex",alignItems:"center",justifyContent:"center",
                          marginLeft:-10,fontSize:8,color:"rgba(255,255,255,.4)",fontWeight:700,
                        }}>{room.players.length}/{room.maxPlayers}</div>
                      </div>

                      {/* Wave */}
                      {room.live&&(
                        <div style={{flex:1,display:"flex",gap:2,alignItems:"center",height:18}}>
                          {Array.from({length:8},(_,j)=>(
                            <div key={j} style={{
                              width:2.5,borderRadius:2,background:`${room.col}88`,
                              height:`${4+Math.sin(j*1.6)*7}px`,
                              animation:`neonPulse ${.7+j*.12}s ${j*.09}s infinite`,
                            }}/>
                          ))}
                        </div>
                      )}

                      <button onClick={()=>quickJoin(room)}
                        disabled={isJoining||room.players.length>=room.maxPlayers}
                        style={{
                          flexShrink:0,padding:"7px 16px",borderRadius:12,
                          border:`1px solid ${room.col}44`,
                          background:isJoining?"rgba(124,58,237,.25)":`${room.col}28`,
                          color:room.col,cursor:"pointer",fontFamily:"inherit",
                          fontWeight:800,fontSize:11,
                          display:"flex",alignItems:"center",gap:5,
                          transition:"all .18s",letterSpacing:".3px",
                        }}>
                        {isJoining&&<div style={{width:10,height:10,borderRadius:"50%",border:"2px solid rgba(200,160,255,.3)",borderTopColor:"#c4a0ff",animation:"spin .6s linear infinite"}}/>}
                        {isJoining?"جاري…":"انضمام"}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

      </div>

      {/* FAB */}
      <div style={{position:"fixed",bottom:84,left:"50%",transform:"translateX(-50%)",zIndex:500,display:"flex",alignItems:"center",justifyContent:"center"}}>
        {[1,2].map(i=>(
          <div key={i} style={{position:"absolute",width:`${54+i*22}px`,height:`${54+i*22}px`,borderRadius:"50%",border:`1.5px solid rgba(124,58,237,${.28-i*.1})`,animation:`fabRing ${1.6+i*.35}s ${i*.22}s ease-out infinite`,pointerEvents:"none"}}/>
        ))}
        <button onClick={()=>onSelect("chess")} style={{
          width:54,height:54,borderRadius:18,border:"none",
          background:"linear-gradient(135deg,#6d28d9,#7c3aed,#9333ea)",
          cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",
          flexDirection:"column",gap:1,
          boxShadow:"0 0 32px rgba(124,58,237,.6),0 6px 24px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.2)",
          position:"relative",zIndex:1,
          outline:"1.5px solid rgba(255,255,255,.12)",
        }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round">
            <line x1="12" y1="5" x2="12" y2="19"/>
            <line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
          <div style={{fontSize:7,fontWeight:900,color:"rgba(255,255,255,.75)",letterSpacing:".5px"}}>تحدي</div>
        </button>
      </div>
    </div>
  );
}

// ══════════════════════════════════════════════════════════
//  🎱  BILLIARDS
// ══════════════════════════════════════════════════════════
(function() {})(); // separator

// ── أبعاد الطاولة — نسبة 1:1.6 مثل طاولة البلياردو الحقيقية ──
const _BW  = Math.min(window.innerWidth, 430);
const _BH  = Math.round(_BW * 1.6);          // نسبة أفضل للجوال
const _BRL = Math.round(_BW * 0.08);          // إطار خشبي أرفع
const _BBR = Math.max(9, Math.round(_BW * 0.028)); // كرة أكبر قليلاً
const _FL  = _BRL, _FR = _BW-_BRL, _FT = _BRL, _FB = _BH-_BRL;
const _FW  = _FR - _FL;   // عرض منطقة اللعب
const _FHH = _FB - _FT;   // ارتفاع منطقة اللعب
const _FRICTION = 0.972;          // احتكاك أكبر = توقف أسرع
const _MAXV     = Math.round(_BW * 0.28);  // سرعة أقل بكثير (كانت 0.65)
const _MAXSHOT  = Math.round(_BW * 0.32);  // مسافة السحب للضربة الكاملة
const _PKR      = Math.round(_BBR * 1.35);
const _PKTS     = [
  {x:_FL,   y:_FT},
  {x:_BW/2, y:_FT},
  {x:_FR,   y:_FT},
  {x:_FL,   y:_FB},
  {x:_BW/2, y:_FB},
  {x:_FR,   y:_FB},
];
const _BC = {
  1:"#f0d020",2:"#1a6ad4",3:"#d03030",4:"#7a1aaa",5:"#e07030",
  6:"#1a9030",7:"#902020",8:"#111111",
  9:"#f0d020",10:"#1a6ad4",11:"#d03030",12:"#7a1aaa",
  13:"#e07030",14:"#1a9030",15:"#902020",
};
const _TC = ["#e53e3e","#2563eb"];



function Billiards({onBack, online, onShowOnline}) {
  const cvs  = useRef(null);
  const st   = useRef(null);
  const drag = useRef({on:false,x:0,y:0});
  const raf  = useRef(null);

  // ── حالات اللعبة ─────────────────────────────────────────
  const [scores,  setScores]  = useState([0,0]);
  const [turn,    setTurn]    = useState(0);       // 0=لاعب1, 1=لاعب2
  const [busy,    setBusy]    = useState(false);
  const [msg,     setMsg]     = useState("🎱 اضرب الكرة البيضاء (الكسر)");
  const [winner,  setWinner]  = useState(null);
  const [groups,  setGroups]  = useState([null,null]); // null|"solid"|"stripe"
  const [open,    setOpen]    = useState(true);    // الطاولة مفتوحة
  const [foul,    setFoul]    = useState(false);
  const [pktLog,  setPktLog]  = useState([[],[]]);
  const [isBreak, setIsBreak] = useState(true);   // ضربة الكسر
  const [placingCue, setPlacingCue] = useState(false); // وضع الكرة بيدك
  const [power,      setPower]      = useState(0);     // قوة الضربة 0-1
  const [vsAI,       setVsAI]       = useState(true);  // ضد AI
  const placingRef     = useRef(false);
  const vsAIRef        = useRef(true);
  const billOnlineRef  = useRef(null);
  billOnlineRef.current = online;
  const billSeqRef     = useRef(0);
  const lastShotByMe   = useRef(false);  // هل آخر ضربة كانت مني؟

  // ── صوت WebRTC ───────────────────────────────────────────
  const voice = useWebRTCVoice();

  // ابدأ الصوت تلقائياً عند الانضمام لغرفة أونلاين
  useEffect(()=>{
    if (online?.roomId) voice.start(online.roomId, online.playerIdx === 0);
    else voice.stop();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[online?.roomId]);

  // ── مزامنة أونلاين (بلياردو) ─────────────────────────────
  useEffect(()=>{
    const rs = online?.remoteState;
    if (!rs || !rs._biseq) return;
    if (rs._biseq <= billSeqRef.current) return;
    billSeqRef.current = rs._biseq;
    if (!st.current) return;

    if (rs.type === 'settle') {
      // ── تصحيح الحالة النهائية (مواقع الكرات) ────────────
      if (rs.balls) {
        rs.balls.forEach(rb => {
          const b = st.current.balls.find(x => x.id === rb.id);
          if (b) { b.x=rb.x; b.y=rb.y; b.pkt=rb.pkt; b.vx=0; b.vy=0; }
        });
      }
      st.current.turn  = rs.turn;
      if (rs.groups) { st.current.groups = [...rs.groups]; setGroups([...rs.groups]); }
      if (rs.open !== undefined) { st.current.open = rs.open; setOpen(rs.open); }
      st.current.busy  = false; st.current.shotPktd = [];
      setTurn(rs.turn); setBusy(false);
      if (rs.foul && online.playerIdx === rs.turn) {
        setPlacingCue(true); placingRef.current = true;
        setMsg("⚠️ فاول! — ضع الكرة البيضاء أينما تريد");
      }
      lastShotByMe.current = false;
      return;
    }

    // ── استقبال ضربة خصم (type='shot') ──────────────────
    const cue = st.current.balls.find(b=>b.isCue&&!b.pkt);
    if (!cue) return;
    if (rs.cueX !== undefined) { cue.x = rs.cueX; cue.y = rs.cueY; }
    cue.vx = rs.shotDx * rs.force;
    cue.vy = rs.shotDy * rs.force;
    st.current.busy=true; st.current.shotPktd=[];
    st.current.foul=false; st.current.firstHit=null; st.current.wallHit=false;
    setBusy(true); setFoul(false);
    lastShotByMe.current = false;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[online?.remoteState]);

  const grpLabel = i => !groups[i]?"مفتوح":groups[i]==="solid"?"مصمت ●":"مخطط ◎";

  // ── إعداد الكرات (مثلث هندسي دقيق) ──────────────────────
  const makeBalls = ()=>{
    const balls = [];
    // الكرة البيضاء — خط البداية (ثلث أسفل الطاولة)
    balls.push({
      id:0, isCue:true, pkt:false, num:0, vx:0, vy:0,
      x: _FL + _FW/2,
      y: _FT + _FHH * 0.72,
    });

    // المثلث — مرتكز في المنتصف العلوي (45% من الأعلى)
    // كل صف يتقدم للأسفل بمقدار R*sin(60°) = R*√3/2
    // كل صف يتمركز أفقياً
    const apexX = _FL + _FW / 2;
    const apexY = _FT + _FHH * 0.28;
    const R  = _BBR * 2.06;     // المسافة بين مركزين
    const dY = R * Math.sin(Math.PI/3);  // فرق Y بين الصفوف
    const dX = R * 0.5;                  // فرق X داخل الصف

    // ترتيب 8-ball: الـ8 في المنتصف الصف 3، زوايا مختلطة
    const layout = [
      [1],
      [2,  9],
      [3,  8, 10],
      [11, 4, 14, 5],
      [12, 6, 13, 7, 15],
    ];

    layout.forEach((row, ri) => {
      const rowY  = apexY + ri * dY;
      const startX = apexX - (row.length - 1) * dX;
      row.forEach((num, ci) => {
        balls.push({
          id:num, isCue:false, pkt:false, num, vx:0, vy:0,
          x: startX + ci * R,
          y: rowY,
        });
      });
    });
    return balls;
  };

  // ── Reset ─────────────────────────────────────────────────
  const reset = useCallback(()=>{
    st.current = {
      balls:makeBalls(), turn:0, busy:false,
      shotPktd:[], foul:false,
      groups:[null,null], open:true, isBreak:true,
      firstHit:null, wallHit:false,
    };
    setScores([0,0]); setTurn(0); setBusy(false);
    setWinner(null); setFoul(false); setPktLog([[],[]]);
    setGroups([null,null]); setOpen(true); setIsBreak(true);
    setMsg("🎱 اضرب الكرة البيضاء (الكسر)");
    setPlacingCue(false); setPower(0);
    placingRef.current=false;
    drag.current={on:false,x:0,y:0};
  },[]);
  // ── دوال مساعدة للألوان ──────────────────────────────────
  const lightenCol=(hex,amt)=>{
    const n=parseInt(hex.slice(1),16);
    const r=Math.min(255,((n>>16)&255)+Math.round(255*amt));
    const g=Math.min(255,((n>>8)&255)+Math.round(255*amt));
    const b=Math.min(255,(n&255)+Math.round(255*amt));
    return`#${((1<<24)+(r<<16)+(g<<8)+b).toString(16).slice(1)}`;
  };
  const darkenCol=(hex,amt)=>{
    const n=parseInt(hex.slice(1),16);
    const r=Math.max(0,((n>>16)&255)-Math.round(255*amt));
    const g=Math.max(0,((n>>8)&255)-Math.round(255*amt));
    const b=Math.max(0,(n&255)-Math.round(255*amt));
    return`#${((1<<24)+(r<<16)+(g<<8)+b).toString(16).slice(1)}`;
  };

  // ── رسم الطاولة الواقعية 3D ──────────────────────────────
  const drawScene = useCallback(()=>{
    const c=cvs.current; if(!c||!st.current) return;
    const ctx=c.getContext("2d");
    const W=_BW, H=_BH;
    ctx.clearRect(0,0,W,H);

    // 1. الإطار الخشبي 3D Glossy
    ctx.save();
    ctx.shadowColor="rgba(0,0,0,.7)"; ctx.shadowBlur=20; ctx.shadowOffsetY=6;
    const wg=ctx.createLinearGradient(0,0,W,H);
    wg.addColorStop(0,"#5a2a0a"); wg.addColorStop(.15,"#9b5218");
    wg.addColorStop(.35,"#c87828"); wg.addColorStop(.5,"#e89038");
    wg.addColorStop(.65,"#c47020"); wg.addColorStop(.85,"#8a4410");
    wg.addColorStop(1,"#4a1e06");
    ctx.fillStyle=wg; ctx.beginPath(); ctx.roundRect(0,0,W,H,14); ctx.fill();
    ctx.restore();
    // لمعان خشب
    ctx.save();
    const ws=ctx.createLinearGradient(0,0,W*.65,H*.3);
    ws.addColorStop(0,"rgba(255,200,90,.2)"); ws.addColorStop(.4,"rgba(255,180,60,.07)"); ws.addColorStop(1,"rgba(0,0,0,0)");
    ctx.fillStyle=ws; ctx.beginPath(); ctx.roundRect(0,0,W,H,14); ctx.fill();
    ctx.restore();
    // حبوب الخشب
    ctx.save(); ctx.globalAlpha=.055;
    for(let y=3;y<H-3;y+=5){
      ctx.strokeStyle=`hsl(${26+Math.sin(y*.35)*5},58%,${18+Math.sin(y*.22)*5}%)`;
      ctx.lineWidth=.7; ctx.beginPath(); ctx.moveTo(3,y); ctx.lineTo(W-3,y); ctx.stroke();
    }
    ctx.restore();

    // 2. القماش اللباد
    const fg=ctx.createRadialGradient(W/2,_FT+(_FB-_FT)*.28,_BW*.04,W/2,_FT+(_FB-_FT)*.42,_BW*.9);
    fg.addColorStop(0,"#26b058"); fg.addColorStop(.22,"#209048");
    fg.addColorStop(.58,"#187038"); fg.addColorStop(1,"#0e4220");
    ctx.fillStyle=fg; ctx.fillRect(_FL,_FT,_FR-_FL,_FB-_FT);
    // نسيج اللباد
    ctx.save(); ctx.globalAlpha=.032; ctx.strokeStyle="#80ff80"; ctx.lineWidth=.5;
    for(let y=_FT;y<_FB;y+=4.5){ ctx.beginPath();ctx.moveTo(_FL,y);ctx.lineTo(_FR,y);ctx.stroke(); }
    ctx.globalAlpha=.016;
    for(let x=_FL;x<_FR;x+=4.5){ ctx.beginPath();ctx.moveTo(x,_FT);ctx.lineTo(x,_FB);ctx.stroke(); }
    ctx.restore();
    // توهج المركز (إضاءة من الأعلى)
    const spot=ctx.createRadialGradient(W/2,_FT+(_FB-_FT)*.3,0,W/2,_FT+(_FB-_FT)*.3,_BW*.55);
    spot.addColorStop(0,"rgba(255,255,200,.08)"); spot.addColorStop(.5,"rgba(255,255,200,.03)"); spot.addColorStop(1,"rgba(0,0,0,0)");
    ctx.fillStyle=spot; ctx.fillRect(_FL,_FT,_FR-_FL,_FB-_FT);
    // خط الكسر
    ctx.save(); ctx.globalAlpha=.15; ctx.strokeStyle="#d0ffd0"; ctx.lineWidth=.7; ctx.setLineDash([5,9]);
    const bY=_FT+(_FB-_FT)*.63;
    ctx.beginPath(); ctx.moveTo(_FL+6,bY); ctx.lineTo(_FR-6,bY); ctx.stroke();
    ctx.setLineDash([]); ctx.restore();

    // 3. الجيوب العميقة
    _PKTS.forEach(p=>{
      const ps=ctx.createRadialGradient(p.x+1.5,p.y+2.5,0,p.x,p.y,_PKR*2.4);
      ps.addColorStop(0,"rgba(0,0,0,.75)"); ps.addColorStop(.55,"rgba(0,0,0,.32)"); ps.addColorStop(1,"rgba(0,0,0,0)");
      ctx.fillStyle=ps; ctx.beginPath(); ctx.arc(p.x,p.y,_PKR*2.4,0,Math.PI*2); ctx.fill();
      const pr=ctx.createRadialGradient(p.x-_PKR*.3,p.y-_PKR*.3,0.5,p.x,p.y,_PKR*1.22);
      pr.addColorStop(0,"#604020"); pr.addColorStop(.45,"#381808"); pr.addColorStop(1,"#180800");
      ctx.fillStyle=pr; ctx.beginPath(); ctx.arc(p.x,p.y,_PKR*1.18,0,Math.PI*2); ctx.fill();
      const pd=ctx.createRadialGradient(p.x,p.y,0,p.x,p.y,_PKR);
      pd.addColorStop(0,"#000"); pd.addColorStop(.65,"#080300"); pd.addColorStop(1,"#100500");
      ctx.fillStyle=pd; ctx.beginPath(); ctx.arc(p.x,p.y,_PKR,0,Math.PI*2); ctx.fill();
      ctx.save(); ctx.globalAlpha=.35;
      const pg=ctx.createLinearGradient(p.x-_PKR*.6,p.y-_PKR*.6,p.x+_PKR*.3,p.y+_PKR*.3);
      pg.addColorStop(0,"rgba(255,170,60,.5)"); pg.addColorStop(1,"rgba(255,170,60,0)");
      ctx.fillStyle=pg; ctx.beginPath(); ctx.arc(p.x,p.y,_PKR*1.18,0,Math.PI*2); ctx.fill();
      ctx.restore();
    });

    // 4. العصا والتصويب
    const d=drag.current;
    const cue=st.current.balls.find(b=>b.isCue&&!b.pkt);
    if(d.on&&cue&&!st.current.busy){
      const dx=cue.x-d.x,dy=cue.y-d.y,len=Math.sqrt(dx*dx+dy*dy);
      if(len>5){
        const nx=dx/len,ny=dy/len,pw=Math.min(1,len/_MAXSHOT);
        const aL=Math.min(len*2.8,(_FB-_FT)*.9);
        ctx.save(); ctx.shadowColor="rgba(255,255,255,.25)"; ctx.shadowBlur=3;
        ctx.globalAlpha=.22+pw*.2; ctx.strokeStyle="#fff"; ctx.lineWidth=1.1; ctx.setLineDash([10,8]);
        ctx.beginPath(); ctx.moveTo(cue.x,cue.y); ctx.lineTo(cue.x+nx*aL,cue.y+ny*aL); ctx.stroke();
        ctx.setLineDash([]); ctx.restore();
        ctx.beginPath(); ctx.arc(cue.x+nx*aL,cue.y+ny*aL,5,0,Math.PI*2);
        ctx.fillStyle=`rgba(255,255,255,${.12+pw*.18})`; ctx.fill();
        const bk=_BBR+9+pw*20,sL=_BW*.47;
        const tx=cue.x-nx*bk,ty=cue.y-ny*bk,ex=tx-nx*sL,ey=ty-ny*sL;
        ctx.save(); ctx.shadowColor="rgba(0,0,0,.6)"; ctx.shadowBlur=7; ctx.shadowOffsetX=1.5; ctx.shadowOffsetY=2.5;
        const sg=ctx.createLinearGradient(tx,ty,ex,ey);
        sg.addColorStop(0,"#fff5b0"); sg.addColorStop(.04,"#e8c840"); sg.addColorStop(.18,"#c08020");
        sg.addColorStop(.55,"#784010"); sg.addColorStop(.88,"#402008"); sg.addColorStop(1,"#201004");
        ctx.lineWidth=Math.max(5,_BBR*.5); ctx.lineCap="round"; ctx.strokeStyle=sg;
        ctx.beginPath(); ctx.moveTo(tx,ty); ctx.lineTo(ex,ey); ctx.stroke();
        const perp={x:-ny,y:nx};
        ctx.globalAlpha=.22; ctx.lineWidth=1.2; ctx.strokeStyle="rgba(255,240,160,.9)";
        ctx.beginPath(); ctx.moveTo(tx+perp.x*1.8,ty+perp.y*1.8); ctx.lineTo(ex+perp.x*1.8,ey+perp.y*1.8); ctx.stroke();
        ctx.restore();
      }
    }

    // 5. الكرات الواقعية 3D
    st.current.balls.forEach(b=>{
      if(b.pkt) return;
      const R=_BBR;
      const sh=ctx.createRadialGradient(b.x+R*.38,b.y+R*.5,0,b.x+R*.28,b.y+R*.42,R*1.15);
      sh.addColorStop(0,"rgba(0,0,0,.48)"); sh.addColorStop(.55,"rgba(0,0,0,.18)"); sh.addColorStop(1,"rgba(0,0,0,0)");
      ctx.fillStyle=sh; ctx.beginPath(); ctx.arc(b.x+R*.28,b.y+R*.42,R*1.15,0,Math.PI*2); ctx.fill();

      if(b.isCue){
        const g=ctx.createRadialGradient(b.x-R*.38,b.y-R*.38,R*.04,b.x+R*.08,b.y+R*.08,R);
        g.addColorStop(0,"#ffffff"); g.addColorStop(.3,"#f8f8f8"); g.addColorStop(.72,"#d8d8d8"); g.addColorStop(1,"#a0a0a0");
        ctx.beginPath(); ctx.arc(b.x,b.y,R,0,Math.PI*2); ctx.fillStyle=g; ctx.fill();
      } else {
        const col=_BC[b.num]||"#888";
        const stripe=b.num>8;
        const hexToRgb=h=>{const n=parseInt(h.slice(1),16);return[(n>>16)&255,(n>>8)&255,n&255];};
        ctx.save(); ctx.beginPath(); ctx.arc(b.x,b.y,R,0,Math.PI*2); ctx.clip();
        if(stripe){
          const bg=ctx.createRadialGradient(b.x-R*.35,b.y-R*.35,R*.04,b.x,b.y,R);
          bg.addColorStop(0,"#fff"); bg.addColorStop(.5,"#f0f0f0"); bg.addColorStop(1,"#c0c0c0");
          ctx.fillStyle=bg; ctx.fillRect(b.x-R,b.y-R,R*2,R*2);
          const rgb=hexToRgb(col);
          const sw=ctx.createLinearGradient(b.x-R,b.y-R*.47,b.x-R,b.y+R*.47);
          sw.addColorStop(0,`rgba(${rgb},0.75)`); sw.addColorStop(.5,col); sw.addColorStop(1,`rgba(${rgb},0.75)`);
          ctx.fillStyle=sw; ctx.fillRect(b.x-R,b.y-R*.45,R*2,R*.9);
        } else {
          const c2=b.num===8?"#282828":col;
          const g=ctx.createRadialGradient(b.x-R*.38,b.y-R*.38,R*.03,b.x+R*.1,b.y+R*.12,R*1.08);
          const r2=parseInt(c2.slice(1,3),16),g2=parseInt(c2.slice(3,5),16),b2=parseInt(c2.slice(5,7),16);
          g.addColorStop(0,`rgb(${Math.min(255,r2+80)},${Math.min(255,g2+80)},${Math.min(255,b2+80)})`);
          g.addColorStop(.35,c2); g.addColorStop(.78,`rgb(${Math.max(0,r2-60)},${Math.max(0,g2-60)},${Math.max(0,b2-60)})`);
          g.addColorStop(1,`rgb(${Math.max(0,r2-100)},${Math.max(0,g2-100)},${Math.max(0,b2-100)})`);
          ctx.fillStyle=g; ctx.fillRect(b.x-R,b.y-R,R*2,R*2);
        }
        ctx.restore();
        ctx.save(); ctx.shadowColor="rgba(0,0,0,.35)"; ctx.shadowBlur=2;
        ctx.beginPath(); ctx.arc(b.x,b.y,R*.41,0,Math.PI*2);
        ctx.fillStyle=stripe?col+"e0":"rgba(255,255,255,.92)"; ctx.fill();
        ctx.shadowBlur=0;
        ctx.fillStyle=stripe?"#fff":"#1a1a1a";
        ctx.font=`900 ${R*.58}px Arial`; ctx.textAlign="center"; ctx.textBaseline="middle";
        ctx.fillText(b.num,b.x,b.y+.5); ctx.restore();
      }
      const spX=b.x-R*.36,spY=b.y-R*.36;
      const sp=ctx.createRadialGradient(spX,spY,0,spX,spY,R*.44);
      sp.addColorStop(0,"rgba(255,255,255,.75)"); sp.addColorStop(.38,"rgba(255,255,255,.25)"); sp.addColorStop(1,"rgba(255,255,255,0)");
      ctx.beginPath(); ctx.arc(b.x,b.y,R,0,Math.PI*2); ctx.fillStyle=sp; ctx.fill();
      ctx.beginPath(); ctx.arc(b.x,b.y,R,0,Math.PI*2); ctx.strokeStyle="rgba(0,0,0,.2)"; ctx.lineWidth=.7; ctx.stroke();
    });

    const tc=st.current.turn===0?"rgba(229,62,62,.5)":"rgba(37,99,235,.5)";
    ctx.strokeStyle=tc; ctx.lineWidth=2.5;
    ctx.beginPath(); ctx.roundRect(_FL,_FT,_FR-_FL,_FB-_FT,3); ctx.stroke();

    // حلقة ذهبية حول الكرة البيضاء في وضع الإمساك
    if(placingRef.current){
      const cb=st.current.balls.find(b=>b.isCue&&!b.pkt);
      if(cb){
        ctx.save(); ctx.setLineDash([5,4]); ctx.strokeStyle="#f0b429";
        ctx.lineWidth=2.5; ctx.globalAlpha=.9;
        ctx.beginPath(); ctx.arc(cb.x,cb.y,_BBR+7,0,Math.PI*2); ctx.stroke();
        ctx.restore();
      }
    }
  },[]);

  // ── فيزياء ───────────────────────────────────────────────
  const physics = useCallback(()=>{
    if(!st.current) return;
    const balls=st.current.balls;
    let moving=false;

    balls.forEach(b=>{
      if(b.pkt||(!b.vx&&!b.vy)) return;
      moving=true;
      b.x+=b.vx; b.y+=b.vy;
      b.vx*=_FRICTION; b.vy*=_FRICTION;
      if(Math.abs(b.vx)<.06) b.vx=0;
      if(Math.abs(b.vy)<.06) b.vy=0;
      // ارتداد
      if(b.x-_BBR<_FL){b.x=_FL+_BBR;b.vx=Math.abs(b.vx)*.8;st.current.wallHit=true;}
      if(b.x+_BBR>_FR){b.x=_FR-_BBR;b.vx=-Math.abs(b.vx)*.8;st.current.wallHit=true;}
      if(b.y-_BBR<_FT){b.y=_FT+_BBR;b.vy=Math.abs(b.vy)*.8;st.current.wallHit=true;}
      if(b.y+_BBR>_FB){b.y=_FB-_BBR;b.vy=-Math.abs(b.vy)*.8;st.current.wallHit=true;}
      // جيوب
      _PKTS.forEach(p=>{
        if((b.x-p.x)**2+(b.y-p.y)**2 < (_PKR+1.5)**2){
          b.pkt=true;b.vx=0;b.vy=0;
          if(b.isCue){
            st.current.foul=true;
            setTimeout(()=>{
              if(!st.current) return;
              const cb=st.current.balls.find(x=>x.isCue);
              if(cb){
                cb.x=_BW/2; cb.y=_FT+(_FB-_FT)*.75;
                cb.pkt=false;cb.vx=0;cb.vy=0;
              }
            },700);
          } else {
            st.current.shotPktd.push(b);
            try{sfxBallPocket();}catch(_){}
          }
        }
      });
    });

    // تصادمات
    for(let i=0;i<balls.length;i++){
      const a=balls[i]; if(a.pkt) continue;
      for(let j=i+1;j<balls.length;j++){
        const b=balls[j]; if(b.pkt) continue;
        const dx=b.x-a.x, dy=b.y-a.y;
        const dist=Math.sqrt(dx*dx+dy*dy);
        if(dist>=_BBR*2||dist<.01) continue;
        const nx=dx/dist, ny=dy/dist;
        const ov=(_BBR*2-dist)*.52;
        a.x-=nx*ov; a.y-=ny*ov; b.x+=nx*ov; b.y+=ny*ov;
        const dvx=b.vx-a.vx, dvy=b.vy-a.vy;
        const dot=dvx*nx+dvy*ny;
        if(dot>=0) continue;
        const imp=(1+.93)*dot/2;
        a.vx+=imp*nx; a.vy+=imp*ny;
        b.vx-=imp*nx; b.vy-=imp*ny;
        // تتبع أول تلامس (للكرة البيضاء)
        if(a.isCue && !st.current.firstHit) st.current.firstHit=b;
        if(b.isCue && !st.current.firstHit) st.current.firstHit=a;
        try{sfxBallCollision(.5);}catch(_){}
        [a,b].forEach(x=>{
          x.vx=Math.max(-_MAXV,Math.min(_MAXV,x.vx));
          x.vy=Math.max(-_MAXV,Math.min(_MAXV,x.vy));
        });
        moving=true;
      }
    }

    // ── انتهت الحركة ─────────────────────────────────────────
    if(st.current.busy && !moving){
      const t=st.current.turn;
      const pkd=st.current.shotPktd;
      const grps=[...st.current.groups];
      const isBreakShot=st.current.isBreak;
      let newMsg="";
      let sameTurn=false;
      let foulOccurred=st.current.foul;

      // ── قاعدة الضرب الأول (بعد ضربة الكسر فقط) ─────────────
      if(!isBreakShot && !foulOccurred && st.current.firstHit){
        const hit=st.current.firstHit;
        const grp=grps[t];
        if(grp){
          const myLeft=balls.filter(b=>!b.pkt&&!b.isCue&&(grp==="solid"?b.num<=7:b.num>=9&&b.num<=15)).length;
          if(myLeft>0){
            const hitOk=grp==="solid"?hit.num<=7:(hit.num>=9&&hit.num<=15);
            if(!hitOk){foulOccurred=true;st.current.foul=true;}
          } else {
            if(hit.num!==8){foulOccurred=true;st.current.foul=true;}
          }
        } else if(hit.num===8){
          foulOccurred=true;st.current.foul=true;
        }
      }

      // ── تحقق من الفوز بالكرة 8 ───────────────────────────
      const ball8=balls.find(b=>b.num===8);
      if(ball8?.pkt){
        const myGroup=grps[t];
        const myRemaining=balls.filter(b=>!b.pkt&&!b.isCue&&(myGroup==="solid"?b.num<=7:b.num>=9&&b.num<=15));
        if(myRemaining.length===0 && !foulOccurred){
          // فاز!
          setWinner(t===0?"🏆 لاعب 1 فاز!":"🏆 لاعب 2 فاز!");
          setMsg(t===0?"🏆 أنت فزت بإدخال الكرة 8!":"🏆 الخصم فاز!");
          setScores(s=>{const n=[...s];n[t]++;return n;});
          st.current.busy=false; setBusy(false);
          return;
        } else {
          // خسارة (أدخل 8 قبل الأوان أو مع فاول)
          setWinner(t===0?"🏆 لاعب 2 فاز!":"🏆 لاعب 1 فاز!");
          setMsg(t===0?"❌ أدخلت الكرة 8 قبل الأوان!":"❌ الخصم أدخل 8 قبل الأوان!");
          st.current.busy=false; setBusy(false);
          return;
        }
      }

      // ── فاول ─────────────────────────────────────────────
      if(foulOccurred){
        newMsg="⚠️ فاول! — الكرة البيضاء بيد الخصم";
        sameTurn=false;
      }
      // ── ضربة الكسر ───────────────────────────────────────
      else if(isBreakShot){
        st.current.isBreak=false;
        setIsBreak(false);
        if(pkd.length>0){
          // حدد المجموعات إذا جميع الأكلات من نوع واحد
          const solids=pkd.filter(b=>b.num<=7);
          const stripes=pkd.filter(b=>b.num>=9&&b.num<=15);
          if(solids.length>0&&stripes.length===0){
            grps[t]="solid"; grps[1-t]="stripe";
            setGroups([...grps]); st.current.groups=[...grps];
            setOpen(false); st.current.open=false;
          } else if(stripes.length>0&&solids.length===0){
            grps[t]="stripe"; grps[1-t]="solid";
            setGroups([...grps]); st.current.groups=[...grps];
            setOpen(false); st.current.open=false;
          } else {
            // نوعان مختلطان → طاولة مفتوحة ويختار اللاعب
            newMsg="الطاولة مفتوحة — أدخل كرة لتحديد مجموعتك";
          }
          sameTurn=true;
          if(!newMsg) newMsg=`✓ كسر ممتاز! أدخلت ${pkd.length} كرة`;
        } else {
          newMsg="دور الخصم →";
          sameTurn=false;
        }
      }
      // ── ضربة عادية ───────────────────────────────────────
      else {
        const myGroup=grps[t];
        const myPkd=pkd.filter(b=>{
          if(!myGroup) return b.num!==8;
          return myGroup==="solid"?(b.num>=1&&b.num<=7):(b.num>=9&&b.num<=15);
        });
        const wrongPkd=pkd.filter(b=>b.num!==8&&!myPkd.includes(b));

        if(myPkd.length>0 && !foulOccurred){
          // أكلة صحيحة
          sameTurn=true;
          newMsg=`✓ أحسنت! أدخلت ${myPkd.length} كرة`;
          // تحديث المجموعات إذا كانت الطاولة مفتوحة
          if(st.current.open && myGroup===null){
            const firstType=myPkd[0].num<=7?"solid":"stripe";
            grps[t]=firstType; grps[1-t]=firstType==="solid"?"stripe":"solid";
            setGroups([...grps]); st.current.groups=[...grps];
            setOpen(false); st.current.open=false;
          }
        } else {
          sameTurn=false;
          newMsg=pkd.length>0?"أدخلت كرة خصمك — دور الخصم →":"لا أكلة — دور الخصم →";
        }
      }

      // ── تحديث سجل الأكلات ────────────────────────────────
      if(pkd.length>0){
        setPktLog(prev=>{
          const newLog=[[...prev[0]],[...prev[1]]];
          pkd.forEach(b=>{ if(!b.isCue) newLog[t].push(b.num); });
          return newLog;
        });
      }

      // ── تبديل الدور أو إبقاؤه ────────────────────────────
      const nt = sameTurn && !foulOccurred ? t : 1-t;
      st.current.turn=nt;
      st.current.busy=false;
      st.current.shotPktd=[];
      st.current.foul=false;
      st.current.firstHit=null;
      st.current.wallHit=false;

      setTurn(nt); setBusy(false); setFoul(foulOccurred);
      if(newMsg) setMsg(newMsg);
      // ── أونلاين: ادفع الحالة النهائية (أنا من ضرب فقط) ──
      if (billOnlineRef.current && lastShotByMe.current) {
        lastShotByMe.current = false;
        billSeqRef.current++;
        billOnlineRef.current.push({
          type: 'settle',
          balls: st.current.balls.map(b=>({id:b.id,isCue:b.isCue,num:b.num,x:b.x,y:b.y,pkt:b.pkt,vx:0,vy:0})),
          turn: nt,
          groups: [...st.current.groups],
          open: st.current.open,
          foul: foulOccurred,
          _biseq: billSeqRef.current,
        });
      }
      // Ball in hand: فعّل الوضع للاعب البشري التالي
      if(foulOccurred && !(vsAIRef.current && nt===1)){
        setPlacingCue(true); placingRef.current=true;
      }
    }
  },[]);

  // ── Game Loop ─────────────────────────────────────────────
  useEffect(()=>{
    reset();
    const loop=()=>{ physics(); drawScene(); raf.current=requestAnimationFrame(loop); };
    raf.current=requestAnimationFrame(loop);
    return()=>cancelAnimationFrame(raf.current);
  },[reset,physics,drawScene]);

  // ── أحداث السحب ──────────────────────────────────────────
  const getPos=(e)=>{
    const c=cvs.current; if(!c) return {x:0,y:0};
    const r=c.getBoundingClientRect();
    const src=e.touches?.[0]||e;
    return {
      x:(src.clientX-r.left)*(_BW/r.width),
      y:(src.clientY-r.top)*(_BH/r.height),
    };
  };
  const onStart=e=>{
    e.preventDefault();const p=getPos(e);
    if(placingCue&&st.current){
      const cb=st.current.balls.find(b=>b.isCue);
      if(cb){
        cb.x=Math.max(_FL+_BBR+3,Math.min(_FR-_BBR-3,p.x));
        cb.y=Math.max(_FT+_BBR+3,Math.min(_FB-_BBR-3,p.y));
      }
    }
    drag.current={on:true,x:p.x,y:p.y};
  };
  const onMove=e=>{
    e.preventDefault();if(!drag.current.on)return;const p=getPos(e);
    drag.current.x=p.x;drag.current.y=p.y;
    if(placingCue&&st.current){
      const cb=st.current.balls.find(b=>b.isCue);
      if(cb){
        cb.x=Math.max(_FL+_BBR+3,Math.min(_FR-_BBR-3,p.x));
        cb.y=Math.max(_FT+_BBR+3,Math.min(_FB-_BBR-3,p.y));
      }
      return;
    }
    const cue=st.current?.balls.find(b=>b.isCue&&!b.pkt);
    if(cue){const dx=cue.x-p.x,dy=cue.y-p.y,len=Math.sqrt(dx*dx+dy*dy);setPower(Math.min(1,len/_MAXSHOT));}
  };
  const onEnd=e=>{
    e.preventDefault();
    const d=drag.current;d.on=false;
    if(placingCue){
      setPlacingCue(false);placingRef.current=false;
      setMsg(turn===0||!vsAI?"📍 تم — اضرب الآن":"📍 تم وضع الكرة");
      return;
    }
    setPower(0);
    if(!st.current||st.current.busy||winner) return;
    const myT = billOnlineRef.current ? billOnlineRef.current.playerIdx : 0;
    if(billOnlineRef.current && turn!==myT) return;
    if(vsAI&&turn===1) return;
    const cue=st.current.balls.find(b=>b.isCue&&!b.pkt); if(!cue) return;
    const dx=cue.x-d.x, dy=cue.y-d.y;
    const len=Math.sqrt(dx*dx+dy*dy); if(len<5) return;
    const pw=Math.min(1,len/_MAXSHOT);
    const force=Math.pow(pw,1.4)*_MAXV;
    cue.vx=(dx/len)*force;
    cue.vy=(dy/len)*force;
    st.current.busy=true; st.current.shotPktd=[];
    st.current.foul=false; st.current.firstHit=null; st.current.wallHit=false;
    setBusy(true); setFoul(false);
    // ── دفع الضربة للمنافس أونلاين ──────────────────────────
    if (billOnlineRef.current) {
      lastShotByMe.current = true;
      billSeqRef.current++;
      billOnlineRef.current.push({type:'shot',shotDx:dx/len,shotDy:dy/len,force,cueX:cue.x,cueY:cue.y,_biseq:billSeqRef.current});
    }
    try{sfxCueHit(pw);}catch(_){}
  };

  // ── حساب ضربة الـ AI (Ghost Ball Method) ─────────────────
  const calcAIShot = useCallback(()=>{
    if(!st.current) return null;
    const balls=st.current.balls;
    const cue=balls.find(b=>b.isCue&&!b.pkt); if(!cue) return null;
    const grp=st.current.groups[1];
    const isBreakShot=st.current.isBreak;
    let targets;
    if(isBreakShot){
      targets=balls.filter(b=>!b.pkt&&!b.isCue).slice(0,4);
    } else {
      const my=balls.filter(b=>!b.pkt&&!b.isCue&&
        (grp==="solid"?b.num<=7:grp==="stripe"?(b.num>=9&&b.num<=15):b.num!==8));
      targets=my.length>0?my:[balls.find(b=>b.num===8&&!b.pkt)].filter(Boolean);
    }
    if(!targets.length) return null;
    let best=null,bestScore=-Infinity;
    targets.forEach(tgt=>{
      _PKTS.forEach(pkt=>{
        const dx=pkt.x-tgt.x,dy=pkt.y-tgt.y,d=Math.sqrt(dx*dx+dy*dy);if(d<1)return;
        const nx=dx/d,ny=dy/d;
        const gx=tgt.x-nx*_BBR*2,gy=tgt.y-ny*_BBR*2;
        if(gx<_FL+_BBR+3||gx>_FR-_BBR-3||gy<_FT+_BBR+3||gy>_FB-_BBR-3)return;
        const cgDx=gx-cue.x,cgDy=gy-cue.y,cgD=Math.sqrt(cgDx*cgDx+cgDy*cgDy);if(cgD<1)return;
        const score=8000-d*0.6-cgD*0.35+(Math.random()*100-50);
        if(score>bestScore){
          bestScore=score;
          const cnx=cgDx/cgD,cny=cgDy/cgD;
          const force=Math.min(_MAXV,_MAXV*(isBreakShot?0.92:0.42+Math.random()*0.38));
          best={nx:cnx,ny:cny,force};
        }
      });
    });
    if(!best&&targets.length){
      const tgt=targets[0];
      const dx=tgt.x-cue.x,dy=tgt.y-cue.y,d=Math.sqrt(dx*dx+dy*dy)||1;
      best={nx:dx/d,ny:dy/d,force:_MAXV*(isBreakShot?0.88:0.5)};
    }
    return best;
  },[]);

  // ── AI تشغيل تلقائي ───────────────────────────────────────
  useEffect(()=>{
    if(turn!==1||busy||!!winner||!vsAI||placingCue||billOnlineRef.current) return;
    const timer=setTimeout(()=>{
      if(!st.current||st.current.busy) return;
      const shot=calcAIShot(); if(!shot) return;
      const cue=st.current.balls.find(b=>b.isCue&&!b.pkt); if(!cue) return;
      cue.vx=shot.nx*shot.force; cue.vy=shot.ny*shot.force;
      st.current.busy=true; st.current.shotPktd=[];
      st.current.foul=false; st.current.firstHit=null; st.current.wallHit=false;
      setBusy(true); setFoul(false); setPower(0);
      try{sfxCueHit(shot.force/_MAXV);}catch(_){}
    },1400);
    return()=>clearTimeout(timer);
  },[turn,busy,winner,vsAI,placingCue,calcAIShot]);

  // مزامنة الـ refs في كل render
  placingRef.current=placingCue;
  vsAIRef.current=vsAI;

  const t=turn;
  const myGroup=groups[t];
  const myRemaining=!winner?st.current?.balls.filter(b=>!b.pkt&&!b.isCue&&(myGroup==="solid"?b.num<=7:myGroup==="stripe"?b.num>=9&&b.num<=15:true)).length??15:0;

  return (
    <div style={{position:"fixed",inset:0,zIndex:10,background:"#03010c",direction:"rtl",fontFamily:"'Cairo',sans-serif",display:"flex",flexDirection:"column",overflow:"hidden"}}>
      <Confetti on={!!winner}/>

      {/* Header */}
      <div style={{flexShrink:0,display:"flex",alignItems:"center",gap:6,padding:"10px 10px 8px",background:"rgba(0,0,0,.85)",borderBottom:"1px solid rgba(22,163,74,.2)"}}>
        <button onClick={onBack} style={{flexShrink:0,padding:"7px 10px",borderRadius:10,border:"1px solid rgba(255,255,255,.15)",background:"rgba(0,0,0,.5)",color:"rgba(255,255,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,whiteSpace:"nowrap"}}>← رجوع</button>
        <button onClick={()=>{if(!busy&&!winner){setVsAI(v=>!v);reset();}}} style={{flexShrink:0,padding:"7px 10px",borderRadius:10,border:`1px solid ${vsAI?"#7c3aed44":"#16a34a44"}`,background:vsAI?"rgba(124,58,237,.15)":"rgba(22,163,74,.15)",color:vsAI?"#a78bfa":"#4ade80",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,whiteSpace:"nowrap"}}>
          {vsAI?"🤖 AI":"👥 2P"}
        </button>
        <div style={{flex:1,textAlign:"center",fontWeight:900,fontSize:15,color:"#22c55e",textShadow:"0 0 14px rgba(34,197,94,.7)",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
          🎱 البلياردو {online?.roomId&&<span style={{fontSize:9,color:"#4ade80"}}>● {online.roomId}</span>}
        </div>
        <button onClick={onShowOnline} style={{flexShrink:0,padding:"7px 8px",borderRadius:10,border:`1px solid ${online?.roomId?"rgba(74,222,128,.4)":"rgba(124,58,237,.4)"}`,background:online?.roomId?"rgba(74,222,128,.1)":"rgba(124,58,237,.1)",color:online?.roomId?"#4ade80":"#a78bfa",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11}}>🌐</button>
        <button onClick={reset} style={{flexShrink:0,padding:"7px 10px",borderRadius:10,border:"1px solid rgba(239,68,68,.35)",background:"rgba(0,0,0,.5)",color:"#ef4444",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,whiteSpace:"nowrap"}}>↺ جديد</button>
      </div>

      {/* ── شريط الصوت الأونلاين ── */}
      {online?.roomId && (
        <div style={{flexShrink:0,display:"flex",alignItems:"center",gap:8,padding:"5px 10px",
          background:"rgba(0,0,0,.7)",borderBottom:"1px solid rgba(74,222,128,.15)"}}>
          {/* مستوى الصوت */}
          <div style={{display:"flex",gap:2,alignItems:"flex-end",height:16}}>
            {[0.35,0.55,0.72,0.88,1].map((h,i)=>(
              <div key={i} style={{
                width:3,height:`${h*100}%`,borderRadius:2,
                background:voice.myLevel>i*18?"#4ade80":"rgba(255,255,255,.15)",
                transition:"background .08s",
              }}/>
            ))}
          </div>
          <span style={{
            fontSize:11,fontWeight:700,flexShrink:0,
            color:voice.voiceState==='connected'?"#4ade80":voice.voiceState==='connecting'?"#fbbf24":"rgba(200,180,255,.55)",
          }}>
            {voice.voiceState==='connected'?"🎙️ متصل بالصوت":voice.voiceState==='connecting'?"⏳ جاري الاتصال…":voice.voiceState==='error'?"❌ لا يوجد ميكروفون":"🎙️ صوت"}
          </span>
          <div style={{flex:1}}/>
          {/* كتم */}
          <button onClick={voice.toggleMute} style={{
            padding:"4px 10px",borderRadius:10,border:"none",
            background:voice.muted?"rgba(239,68,68,.25)":"rgba(74,222,128,.15)",
            color:voice.muted?"#f87171":"#4ade80",
            cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,
          }}>{voice.muted?"🔇 مكتوم":"🎙️ يسمع"}</button>
        </div>
      )}

      {/* بطاقات اللاعبين */}
      <div style={{flexShrink:0,display:"flex",gap:6,padding:"6px 10px"}}>
        {[0,1].map(i=>{
          const tc=i===0?"#e53e3e":"#2563eb";
          const grp=groups[i];
          const rem=st.current?.balls.filter(b=>!b.pkt&&!b.isCue&&(grp==="solid"?b.num<=7:grp==="stripe"?b.num>=9&&b.num<=15:false)).length??0;
          return(
            <div key={i} style={{flex:1,borderRadius:11,padding:"5px 10px",background:turn===i?`${tc}22`:"rgba(255,255,255,.04)",border:`1.5px solid ${turn===i?tc:"rgba(255,255,255,.1)"}`,transition:"all .3s"}}>
              <div style={{display:"flex",alignItems:"center",gap:5}}>
                <div style={{width:7,height:7,borderRadius:"50%",background:tc}}/>
                <span style={{fontSize:10,fontWeight:700,color:turn===i?tc:"rgba(255,255,255,.5)"}}>
                  {online?.roomId ? (i===0?(online.playerIdx===0?"أنت":"منافسك"):(online.playerIdx===1?"أنت":"منافسك")) : (i===0?"أنت":vsAI?"AI":"لاعب 2")}
                </span>
                <span style={{marginRight:"auto",fontSize:8,color:"rgba(255,255,255,.35)",padding:"1px 5px",borderRadius:6,background:"rgba(255,255,255,.07)"}}>{grpLabel(i)}</span>
                {grp&&<span style={{fontSize:9,color:"rgba(255,255,255,.4)"}}>{rem} متبقي</span>}
              </div>
              {/* كرات أُكلت */}
              {pktLog[i].length>0&&(
                <div style={{display:"flex",flexWrap:"wrap",gap:2,marginTop:3}}>
                  {pktLog[i].slice(-8).map((n,k)=>(
                    <div key={k} style={{width:12,height:12,borderRadius:"50%",background:_BC[n]||"#555",display:"flex",alignItems:"center",justifyContent:"center",fontSize:5,color:"#fff",fontWeight:700,border:"1px solid rgba(255,255,255,.2)"}}>{n}</div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* رسالة */}
      <div style={{flexShrink:0,margin:"0 10px 2px",padding:"4px 12px",borderRadius:10,textAlign:"center",background:"rgba(0,0,0,.55)",border:`1px solid ${placingCue?"#f0b429":foul?"#ef4444":winner?"#f0b429":turn===0?"#e53e3e":"#2563eb"}44`,color:placingCue?"#f0b429":foul?"#ef4444":winner?"#f0b429":turn===0?"#e53e3e":"#2563eb",fontWeight:700,fontSize:11}}>
        {placingCue?"📍 اسحب الكرة البيضاء إلى مكانك ثم ارفع إصبعك":msg}
      </div>

      {/* شريط القوة */}
      {power>0&&!busy&&!winner&&!placingCue&&(
        <div style={{flexShrink:0,margin:"0 10px 2px",display:"flex",alignItems:"center",gap:7}}>
          <span style={{fontSize:9,color:"rgba(255,255,255,.4)",whiteSpace:"nowrap"}}>قوة</span>
          <div style={{flex:1,height:5,borderRadius:4,background:"rgba(255,255,255,.1)",overflow:"hidden"}}>
            <div style={{height:"100%",width:`${power*100}%`,borderRadius:4,
              background:power>.75?"#ef4444":power>.4?"#f59e0b":"#22c55e",
              transition:"width .04s"}}/>
          </div>
          <span style={{fontSize:9,color:"rgba(255,255,255,.4)",minWidth:22,textAlign:"left"}}>{Math.round(power*100)}%</span>
        </div>
      )}

      {/* الطاولة */}
      <div id="billards-container" style={{flex:1,background:"#050e05",display:"flex",alignItems:"center",justifyContent:"center",minHeight:0,overflow:"hidden",padding:"3px",position:"relative"}}>
        <canvas ref={el=>{
          cvs.current=el;
          if(!el) return;
          // ضبط حجم CSS بناءً على الحاوية
          const fit=()=>{
            const p=el.parentElement;
            if(!p) return;
            const scale=Math.min(p.clientWidth/_BW, p.clientHeight/_BH);
            const w=Math.floor(_BW*scale), h=Math.floor(_BH*scale);
            if(w>0&&h>0){el.style.width=w+"px";el.style.height=h+"px";}
          };
          setTimeout(fit,30);
          const ro=new ResizeObserver(fit);
          ro.observe(el.parentElement);
          el._ro=ro;
        }} width={_BW} height={_BH}
          style={{display:"block",touchAction:"none",cursor:busy||!!winner?"default":placingCue?"move":"crosshair",borderRadius:10,boxShadow:"0 0 20px rgba(0,0,0,.6)"}}
          onTouchStart={onStart} onTouchMove={onMove} onTouchEnd={onEnd}
          onMouseDown={onStart}  onMouseMove={onMove}  onMouseUp={onEnd}/>
      </div>
    </div>
  );
}


const BSUITS = ["♠","♥","♦","♣"];
const BRANKS = ["A","K","Q","J","10","9","8","7"];
const BRS = {A:11,K:4,Q:3,J:2,"10":10,"9":0,"8":0,"7":0};
const BTS = {J:20,A:11,"10":10,K:4,Q:3,"9":14,"8":0,"7":0};

function Baloot({onBack, online, onShowOnline}) {
  const isRed  = s => s==="♥"||s==="♦";
  const mkDeck = () => BSUITS.flatMap(s => BRANKS.map(r => ({s,r,id:`${r}${s}`})));
  const shuf   = d => [...d].sort(() => Math.random()-.5);
  const teamOf = p => p%2;
  const PNAMES = ["أنت","ناصر","شريكك","خالد"];

  // ── scoring helpers ───────────────────────────────────
  const cardPts = (card, trump, sun) =>
    (sun || card.s===trump) ? (BTS[card.r]||0) : (BRS[card.r]||0);

  const trickWinner = (cards, trump, sun) => {
    const lead = cards[0].card.s;
    let best = cards[0];
    for (let i=1; i<cards.length; i++) {
      const c = cards[i].card, b = best.card;
      if (sun) {
        if ((BTS[c.r]||0)>(BTS[b.r]||0)) best=cards[i];
        continue;
      }
      const cTr=c.s===trump, bTr=b.s===trump, cLd=c.s===lead, bLd=b.s===lead;
      if (cTr&&!bTr)                                   { best=cards[i]; continue; }
      if (!cTr&&bTr)                                   continue;
      if (cTr&&bTr&&(BTS[c.r]||0)>(BTS[b.r]||0))     { best=cards[i]; continue; }
      if (!cTr&&!bTr&&cLd&&!bLd)                      { best=cards[i]; continue; }
      if (!cTr&&!bTr&&cLd&&bLd&&(BRS[c.r]||0)>(BRS[b.r]||0)) { best=cards[i]; continue; }
    }
    return best.p;
  };

  const legalCards = (hand, trick, trump, sun) => {
    if (!trick.length) return hand;
    const lead = trick[0].card.s;
    const sameSuit = hand.filter(c=>c.s===lead);
    if (sameSuit.length) return sameSuit;
    if (!sun) {
      const hasTrump = hand.filter(c=>c.s===trump);
      if (hasTrump.length) return hasTrump;
    }
    return hand;
  };

  // ── AI card selection ─────────────────────────────────
  const aiChoose = (hand, trick, trump, sun, p) => {
    const legal = legalCards(hand, trick, trump, sun);
    if (legal.length===1) return legal[0];
    const hi = c => cardPts(c,trump,sun);
    if (!trick.length) {
      const jTr = legal.find(c=>c.s===trump&&c.r==="J");
      if (jTr) return jTr;
      return legal.reduce((a,b)=>hi(a)>=hi(b)?a:b);
    }
    const curWin = trickWinner(trick,trump,sun);
    if (teamOf(curWin)===teamOf(p))
      return legal.reduce((a,b)=>hi(a)<=hi(b)?a:b); // partner winning – dump low
    return legal.reduce((a,b)=>hi(a)>=hi(b)?a:b);   // opponent winning – play high
  };

  // ── state ─────────────────────────────────────────────
  const [hands,    setHands]    = useState(null);
  const [trick,    setTrick]    = useState([]);
  const [last,     setLast]     = useState([]);
  const [scores,   setScores]   = useState([0,0]);
  const [tot,      setTot]      = useState([0,0]);
  const [trump,    setTrump]    = useState(null);
  const [phase,    setPhase]    = useState("bid"); // bid|bidSuit|play|done
  const [tw,       setTw]       = useState([0,0]);
  const [sel,      setSel]      = useState(null);
  const [confetti, setConfetti] = useState(false);
  const [round,    setRound]    = useState(1);
  const [tMsg,     setTMsg]     = useState("");
  const [leader,   setLeader]   = useState(0);
  const [curP,     setCurP]     = useState(0);
  const [bidStep,  setBidStep]  = useState(0);
  const [aiThink,  setAiThink]  = useState(false);
  const balootSeqRef = useRef(0);

  // ── مزامنة أونلاين (بلوت) ───────────────────────────────
  useEffect(()=>{
    const rs = online?.remoteState;
    if (!rs || !rs._blseq) return;
    if (rs._blseq <= balootSeqRef.current) return;
    balootSeqRef.current = rs._blseq;
    if (rs.hands)    setHands(rs.hands);
    if (rs.trick)    setTrick(rs.trick);
    if (rs.scores)   setScores(rs.scores);
    if (rs.tot)      setTot(rs.tot);
    if (rs.trump!==undefined) setTrump(rs.trump);
    if (rs.phase)    setPhase(rs.phase);
    if (rs.tw)       setTw(rs.tw);
    if (rs.leader!==undefined) setLeader(rs.leader);
    if (rs.curP!==undefined)   setCurP(rs.curP);
    if (rs.bidStep!==undefined) setBidStep(rs.bidStep);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[online?.remoteState]);

  const deal = useCallback(() => {
    const d = shuf(mkDeck());
    setHands([d.slice(0,8),d.slice(8,16),d.slice(16,24),d.slice(24,32)]);
    setTrick([]); setLast([]); setPhase("bid"); setTrump(null);
    setTw([0,0]); setScores([0,0]); setSel(null); setTMsg("");
    setLeader(0); setCurP(0); setBidStep(0); setAiThink(false);
  }, []);

  useEffect(() => { deal(); }, []);

  // ── finalize completed trick ───────────────────────────
  const finalizeTrick = useCallback((nt, nh, trumpV, sun, curTw, curSc) => {
    const winner = trickWinner(nt, trumpV, sun);
    const pts    = nt.reduce((s,e)=>s+cardPts(e.card,trumpV,sun), 0);
    const newTw  = [curTw[0],curTw[1]]; newTw[teamOf(winner)]++;
    const newSc  = [curSc[0],curSc[1]]; newSc[teamOf(winner)]+=pts;
    if (teamOf(winner)===0) sfxTrickWin();
    setLast(nt); setTrick([]); setTw(newTw);
    setTMsg(`${PNAMES[winner]} فاز (+${pts} نقطة)`);
    if (nh[0].length===0) {
      const fin = [...newSc]; fin[teamOf(winner)]+=10;
      setScores(fin);
      setTot(prev=>[prev[0]+fin[0], prev[1]+fin[1]]);
      setConfetti(true); setPhase("done"); setRound(r=>r+1);
      setTimeout(()=>sfxWin(), 300);
      setTimeout(()=>setConfetti(false), 2200);
    } else {
      setScores(newSc);
      setLeader(winner); setCurP(winner);
    }
  }, []);

  // ── bidding AI ────────────────────────────────────────
  useEffect(() => {
    if (phase!=="bid" || !hands || bidStep===0) return;
    setAiThink(true);
    const t = setTimeout(() => {
      setAiThink(false);
      const hand = hands[bidStep];
      const willBid = hand.filter(c=>["J","A","10"].includes(c.r)).length>=3
                   || hand.some(c=>c.r==="J");
      if (willBid) {
        const best = BSUITS
          .map(s=>({s,n:hand.filter(c=>c.s===s).length,hasJ:hand.some(c=>c.s===s&&c.r==="J")}))
          .reduce((a,b)=>b.hasJ||(!a.hasJ&&b.n>a.n)?b:a);
        setTrump(best.s); setPhase("play");
        setLeader(bidStep); setCurP(bidStep);
        setTMsg(`${PNAMES[bidStep]} يلعب بـ ${best.s}`);
      } else {
        if (bidStep<3) setBidStep(bidStep+1);
        else { setTMsg("الكل مرّر! توزيع جديد..."); setTimeout(deal, 1200); }
      }
    }, 700);
    return () => clearTimeout(t);
  }, [phase, bidStep, hands, deal]);

  // ── AI play trigger ───────────────────────────────────
  useEffect(() => {
    if (phase!=="play" || curP===0 || !hands) return;
    setAiThink(true);
    const sun = trump==="sun";
    const t = setTimeout(() => {
      const card = aiChoose(hands[curP], trick, trump, sun, curP);
      sfxCardPlay();
      const nh = hands.map((h,i)=>i===curP?h.filter(c=>c.id!==card.id):h);
      const nt = [...trick, {p:curP,card}];
      setAiThink(false);
      if (nt.length<4) {
        setHands(nh); setTrick(nt);
        setCurP((leader+nt.length)%4);
      } else {
        setHands(nh);
        finalizeTrick(nt, nh, trump, sun, tw, scores);
      }
    }, 700);
    return () => clearTimeout(t);
  }, [curP, phase, hands, trick, trump, leader, tw, scores, finalizeTrick]);

  // ── user plays a card ─────────────────────────────────
  const userPlay = id => {
    const myP = online ? online.playerIdx : 0;
    if (phase!=="play"||!hands||curP!==myP||aiThink) return;
    const sun   = trump==="sun";
    const legal = legalCards(hands[myP], trick, trump, sun);
    const card  = hands[myP].find(c=>c.id===id);
    if (!card||!legal.find(c=>c.id===id)) {
      setTMsg("❌ يجب اتباع لون الورقة الأولى أو الأطو!"); return;
    }
    sfxCardPlay();
    const nh = hands.map((h,i)=>i===myP?h.filter(c=>c.id!==id):h);
    const nt = [...trick, {p:myP,card}];
    setSel(null);
    const nextCurP = (leader+nt.length)%4;
    if (nt.length<4) {
      setHands(nh); setTrick(nt); setCurP(nextCurP);
      if (online) {
        balootSeqRef.current++;
        online.push({hands:nh,trick:nt,scores,tot,trump,phase,tw,leader,curP:nextCurP,bidStep,_blseq:balootSeqRef.current});
      }
    } else {
      setHands(nh);
      if (online) {
        balootSeqRef.current++;
        online.push({hands:nh,trick:nt,scores,tot,trump,phase,tw,leader,curP:0,bidStep,_blseq:balootSeqRef.current});
      }
      finalizeTrick(nt, nh, trump, sun, tw, scores);
    }
  };

  // ── user bidding ──────────────────────────────────────
  const userBidPlay = () => setPhase("bidSuit");
  const userBidPass = () => { setBidStep(1); };
  const userPickSuit = suit => {
    sfxTrumpSelect();
    setTrump(suit); setPhase("play"); setLeader(0); setCurP(0);
    setTMsg(suit==="sun"?"☀️ شمس! جميع الأوراق تحسب كأطو":`اخترت ${suit} أطواً`);
  };

  const sun = trump==="sun";
  const myLegal = (phase==="play"&&hands&&curP===0)
    ? legalCards(hands[0],trick,trump,sun).map(c=>c.id) : [];

  // ── render ────────────────────────────────────────────
  return (
    <Shell title="البلوت" icon="🃏" accent="#b45309" onBack={onBack} onReset={deal} onShowOnline={onShowOnline} online={online}>
      <Confetti on={confetti}/>

      <div style={{display:"flex",gap:8,marginBottom:8}}>
        <ScorePill label="فريقك (١+٣)" score={tot[0]} color="#ca8a04" active={false} sub={`جولة: ${scores[0]} | حيل: ${tw[0]}/8`}/>
        <ScorePill label="الخصوم (٢+٤)" score={tot[1]} color="#7c3aed" active={false} sub={`جولة: ${scores[1]} | حيل: ${tw[1]}/8`}/>
      </div>

      {tMsg && <Toast msg={tMsg} color={tMsg.startsWith("❌")?"#ef4444":GOLD}/>}

      {/* طاولة اللعب */}
      <div style={{background:"radial-gradient(ellipse at 38% 36%,#1e7844,#0d4825)",borderRadius:22,padding:14,border:"5px solid #8b4812",boxShadow:"inset 0 4px 22px rgba(0,0,0,.7)",marginBottom:10}}>

        {/* شريكك (لاعب 2) - الأعلى */}
        <div style={{display:"flex",justifyContent:"center",alignItems:"center",gap:0,marginBottom:12,paddingBottom:10,borderBottom:"1px solid rgba(255,255,255,.1)"}}>
          <span style={{fontSize:9,color:"rgba(255,255,255,.3)",marginLeft:6}}>شريكك</span>
          {(hands?hands[2]:[...Array(8)]).map((_,i)=>(
            <div key={i} style={{marginLeft:i>0?-34:0,zIndex:i}}>
              <Card rank="?" suit="?" faceDown w={38} h={54}/>
            </div>
          ))}
        </div>

        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:6}}>
          {/* ناصر (لاعب 1) - يسار */}
          <div style={{display:"flex",flexDirection:"column",alignItems:"center"}}>
            <div style={{fontSize:9,color:"rgba(255,255,255,.3)",marginBottom:2}}>ناصر</div>
            {(hands?hands[1]:[...Array(5)]).slice(0,5).map((_,i)=>(
              <div key={i} style={{marginTop:i>0?-48:0,transform:"rotate(90deg)"}}>
                <Card rank="?" suit="?" faceDown w={34} h={50}/>
              </div>
            ))}
          </div>

          {/* منطقة اللعب الوسطى */}
          <div style={{flex:1,minHeight:110,display:"flex",flexWrap:"wrap",gap:3,justifyContent:"center",alignItems:"center",position:"relative"}}>
            {trump && (
              <div style={{position:"absolute",top:-6,right:2,fontSize:10,
                color:trump==="sun"?"#fde68a":isRed(trump)?"#fca5a5":"rgba(255,255,255,.5)",
                background:"rgba(0,0,0,.5)",padding:"2px 8px",borderRadius:12}}>
                {trump==="sun"?"☀️ شمس":`أطو: ${trump}`}
              </div>
            )}
            {(trick.length>0?trick:last).map((e,i)=>(
              <div key={i} style={{display:"flex",flexDirection:"column",alignItems:"center",
                transform:`rotate(${(i-1.5)*11}deg) translateY(${i%2===0?4:-4}px)`,zIndex:i}}>
                <div style={{fontSize:8,color:"rgba(255,255,255,.4)",marginBottom:1}}>{PNAMES[e.p]}</div>
                <Card rank={e.card.r} suit={e.card.s} w={46} h={66} noAnim/>
              </div>
            ))}
            {trick.length===0&&last.length===0&&(
              <div style={{color:"rgba(255,255,255,.13)",fontSize:12}}>{phase==="play"?"العب ورقة ↓":""}</div>
            )}
            {aiThink&&(
              <div style={{position:"absolute",bottom:0,left:"50%",transform:"translateX(-50%)",
                fontSize:10,color:"rgba(255,255,255,.4)",animation:"pulse 1s infinite"}}>يفكر...</div>
            )}
          </div>

          {/* خالد (لاعب 3) - يمين */}
          <div style={{display:"flex",flexDirection:"column",alignItems:"center"}}>
            <div style={{fontSize:9,color:"rgba(255,255,255,.3)",marginBottom:2}}>خالد</div>
            {(hands?hands[3]:[...Array(5)]).slice(0,5).map((_,i)=>(
              <div key={i} style={{marginTop:i>0?-48:0,transform:"rotate(-90deg)"}}>
                <Card rank="?" suit="?" faceDown w={34} h={50}/>
              </div>
            ))}
          </div>
        </div>

        {/* عداد الحيل */}
        <div style={{display:"flex",justifyContent:"center",gap:24,marginTop:10,paddingTop:8,borderTop:"1px solid rgba(255,255,255,.07)"}}>
          {["فريقك","الخصوم"].map((n,i)=>(
            <div key={i} style={{display:"flex",gap:5,alignItems:"center"}}>
              <span style={{fontSize:10,color:"rgba(255,255,255,.3)"}}>{n}</span>
              <span style={{fontSize:15,fontWeight:900,color:i===0?"#fcd34d":"#c4b5fd"}}>{tw[i]}</span>
            </div>
          ))}
        </div>

        {/* يد اللاعب */}
        {phase==="play"&&hands&&(
          <div style={{borderTop:"1px solid rgba(255,255,255,.11)",paddingTop:12,marginTop:8}}>
            <div style={{fontSize:10,color:"rgba(255,255,255,.3)",textAlign:"center",marginBottom:6}}>
              {curP===0?"دورك — اضغط مرتين للعب":`دور ${PNAMES[curP]}...`}
            </div>
            <div style={{display:"flex",justifyContent:"center",gap:0,overflowX:"auto"}}>
              {hands[0].map((c,i)=>{
                const legal = myLegal.includes(c.id);
                return (
                  <div key={c.id} style={{marginLeft:i>0?-24:0,zIndex:sel===c.id?99:i,position:"relative",
                    opacity:curP!==0?0.6:legal?1:0.35,
                    filter:(!legal&&curP===0)?"grayscale(.5)":"none",transition:"opacity .2s"}}>
                    <Card rank={c.r} suit={c.s} selected={sel===c.id} w={64} h={92} delay={i*.04}
                      onClick={()=>{if(curP!==0)return; if(sel===c.id)userPlay(c.id);else setSel(c.id);}}/>
                    {sel===c.id&&curP===0&&(
                      <div style={{position:"absolute",bottom:-20,left:"50%",transform:"translateX(-50%)",
                        fontSize:9,color:GOLD,whiteSpace:"nowrap"}}>اضغط للعب</div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* مرحلة المزايدة - دور اللاعب */}
      {phase==="bid"&&bidStep===0&&(
        <div style={{background:`linear-gradient(135deg,${CARD},${DARK})`,borderRadius:18,padding:20,border:`1px solid ${B2}`,textAlign:"center"}}>
          <div style={{color:GOLD,fontWeight:900,fontSize:16,marginBottom:5}}>مرحلة المزايدة 👑</div>
          <div style={{color:"rgba(255,255,255,.45)",fontSize:12,marginBottom:16}}>هل تريد اختيار الأطو وتلعب؟</div>
          <div style={{display:"flex",gap:12,justifyContent:"center"}}>
            <button onClick={userBidPlay} style={{flex:1,padding:"14px 8px",borderRadius:14,
              border:"2px solid #22c55e",background:"rgba(34,197,94,.15)",color:"#22c55e",
              cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:15}}>✋ اللعب</button>
            <button onClick={userBidPass} style={{flex:1,padding:"14px 8px",borderRadius:14,
              border:`2px solid ${MUTT}40`,background:`${DARK}cc`,color:MUTT,
              cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:15}}>↩ تمرير</button>
          </div>
        </div>
      )}

      {/* انتظار مزايدة الـ AI */}
      {phase==="bid"&&bidStep>0&&(
        <div style={{background:`linear-gradient(135deg,${CARD},${DARK})`,borderRadius:18,padding:16,
          border:`1px solid ${B2}`,textAlign:"center",color:MUTT,fontSize:13,animation:"pulse 1s infinite"}}>
          {PNAMES[bidStep]} يفكر في المزايدة...
        </div>
      )}

      {/* اختيار الأطو */}
      {phase==="bidSuit"&&(
        <div style={{background:`linear-gradient(135deg,${CARD},${DARK})`,borderRadius:18,padding:20,border:`1px solid ${B2}`,textAlign:"center"}}>
          <div style={{color:GOLD,fontWeight:900,fontSize:17,marginBottom:14}}>اختر الأطو 👑</div>
          <div style={{display:"flex",gap:8,justifyContent:"center",flexWrap:"wrap"}}>
            {BSUITS.map((s,i)=>(
              <div key={s} onClick={()=>userPickSuit(s)}
                style={{width:64,height:90,background:"linear-gradient(160deg,#fff,#f0f0f0)",borderRadius:14,
                  display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",
                  cursor:"pointer",fontSize:30,color:isRed(s)?"#b91c1c":"#0f172a",
                  boxShadow:"0 8px 28px rgba(0,0,0,.45)",gap:4,animation:`dealCard .35s ${i*.08}s both`}}>
                {s}
                <div style={{fontSize:9,fontWeight:800,color:isRed(s)?"#991b1b":"#334155"}}>
                  {["سبات","قلوب","دنانير","كبة"][i]}
                </div>
              </div>
            ))}
            <div onClick={()=>userPickSuit("sun")}
              style={{width:64,height:90,background:"linear-gradient(160deg,#fef3c7,#fde68a)",borderRadius:14,
                display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",
                cursor:"pointer",fontSize:28,boxShadow:"0 8px 28px rgba(0,0,0,.45)",gap:4,
                animation:"dealCard .35s .32s both"}}>
              ☀️<div style={{fontSize:9,fontWeight:800,color:"#92400e"}}>شمس</div>
            </div>
          </div>
        </div>
      )}

      {/* نهاية الجولة */}
      {phase==="done"&&(
        <div style={{background:`linear-gradient(135deg,${CARD},${DARK})`,borderRadius:20,padding:22,
          border:`2.5px solid ${GOLD}`,textAlign:"center"}}>
          <div style={{fontSize:46}}>{scores[0]>scores[1]?"🏆":"😔"}</div>
          <div style={{color:GOLD,fontSize:20,fontWeight:900,marginBottom:8}}>
            {scores[0]>scores[1]?"فريقك فاز!":scores[0]===scores[1]?"تعادل!":"الخصوم فازوا!"}
          </div>
          <div style={{display:"flex",gap:16,justifyContent:"center",marginBottom:8}}>
            <div style={{textAlign:"center"}}>
              <div style={{fontSize:10,color:MUTT}}>فريقك</div>
              <div style={{fontSize:30,fontWeight:900,color:"#fcd34d"}}>{scores[0]}</div>
            </div>
            <div style={{fontSize:22,color:MUTT,alignSelf:"center"}}>—</div>
            <div style={{textAlign:"center"}}>
              <div style={{fontSize:10,color:MUTT}}>الخصوم</div>
              <div style={{fontSize:30,fontWeight:900,color:"#c4b5fd"}}>{scores[1]}</div>
            </div>
          </div>
          <div style={{color:MUTT,fontSize:11,marginBottom:14}}>المجموع: {tot[0]} — {tot[1]}</div>
          <button onClick={deal} style={{padding:"12px 34px",borderRadius:14,
            border:`2.5px solid ${GOLD}`,background:`${GOLD}20`,color:GOLD,
            cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:14}}>
            🃏 جولة {round}
          </button>
        </div>
      )}
    </Shell>
  );
}

/* ════════════════════════════════════════════════════════
   ♟  JACKAROO — Octagonal Board · Shared Global Track
════════════════════════════════════════════════════════ */
// مسار مشترك عالمي: tracks[0][0..17] + tracks[1] + tracks[2] + tracks[3] = 72 خلية
// كل لاعب يبدأ من gIdx = player*18 ويتحرك بزيادة gIdx % 72
// الوصول للبيت عند relPos >= 72 (= gIdx نسبي بعد لفة كاملة)

// نقطة انطلاق كل لاعب على المسار العالمي (gIdx)
const JK_START = [0, 18, 36, 54];

const JK_PLAYERS = [
  {id:0,name:"أنت",  color:"#e53e3e",light:"#ff8888",glow:"rgba(229,62,62,.7)"},
  {id:1,name:"ناصر", color:"#d97706",light:"#ffd060",glow:"rgba(217,119,6,.7)"},
  {id:2,name:"سارة", color:"#16a34a",light:"#7fe07f",glow:"rgba(22,163,74,.7)"},
  {id:3,name:"خالد", color:"#2563eb",light:"#8099ff",glow:"rgba(37,99,235,.7)"},
];
const JK_SUITS     = ["♠","♥","♦","♣"];
const JK_RANKS     = ["A","2","3","4","5","6","7","8","9","10","J","Q","K"];
const JK_CARD_STEPS= {A:1,"2":2,"3":3,"4":-4,"5":5,"6":6,"7":7,"8":8,"9":9,"10":10,J:"jack",Q:12,K:13};
const jkMkDeck     = () => JK_SUITS.flatMap(s=>JK_RANKS.map(r=>({s,r,id:`${r}${s}${Math.random()}`}))).sort(()=>Math.random()-.5);

function octPts(cx,cy,r){
  return Array.from({length:8},(_,i)=>{const a=(i/8)*Math.PI*2-Math.PI/8;return{x:cx+r*Math.cos(a),y:cy+r*Math.sin(a)};});
}
function sideTrack(oct,sideIdx,n=18){
  const a=oct[sideIdx],b=oct[(sideIdx+1)%8];
  return Array.from({length:n},(_,i)=>{const t=(i+.5)/n;return{x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t};});
}
function homeLane(cx,cy,entryPt,n=5){
  return Array.from({length:n},(_,i)=>{const t=(i+1)/(n+1);return{x:entryPt.x+(cx-entryPt.x)*t,y:entryPt.y+(cy-entryPt.y)*t};});
}
function baseZone(cx,cy,cornerX,cornerY,SZ){
  const dx=cx-cornerX,dy=cy-cornerY,len=Math.sqrt(dx*dx+dy*dy)||1;
  const ox=cornerX+(dx/len)*SZ*.12,oy=cornerY+(dy/len)*SZ*.12,sp=SZ*.032;
  const px=-dy/len*sp,py=dx/len*sp;
  return[{x:ox-px*.8,y:oy-py*.8},{x:ox+px*.8,y:oy-py*.8},{x:ox-px*.8,y:oy+py*.8},{x:ox+px*.8,y:oy+py*.8}];
}
function buildBoard(CX,CY,R,SZ){
  const oct=octPts(CX,CY,R);
  const trackSides=[7,1,3,5];
  const tracks=trackSides.map(s=>sideTrack(oct,s,18));
  const lanes=tracks.map(trk=>homeLane(CX,CY,trk[9],5));
  const cornerIdx=[0,2,4,6];
  const bases=cornerIdx.map(ci=>baseZone(CX,CY,oct[ci].x,oct[ci].y,SZ));
  return{oct,tracks,lanes,bases};
}

// ── حساب اللوحة مرة واحدة خارج الـ component ────────────
const _JK_SZ = 430; // ثابت — الـ SVG يتمدد مع viewBox
const _JK_CX = _JK_SZ/2, _JK_CY = _JK_SZ/2, _JK_R = _JK_SZ*0.46;
const JK_BOARD = buildBoard(_JK_CX, _JK_CY, _JK_R, _JK_SZ);
const JK_DOT   = Math.max(5.5, _JK_SZ*0.014);
const JK_BR    = _JK_SZ*0.034;

function Jackaroo({onBack, online, onShowOnline}) {
  const SZ    = _JK_SZ;
  const CX    = _JK_CX, CY = _JK_CY;
  const R     = _JK_R;
  const DOT   = JK_DOT;
  const BR    = JK_BR;
  const BOARD = JK_BOARD;

  const initPcs = () => JK_PLAYERS.flatMap(p =>
    Array.from({length:4},(_,i)=>({id:`${p.id}_${i}`,player:p.id,piece:i,pos:{zone:"base",idx:i,player:p.id},animXY:null}))
  );

  const initHands = () => {
    const d=jkMkDeck(), h=[[],[],[],[]];
    for(let i=0;i<5;i++) for(let p=0;p<4;p++) if(d.length) h[p].push(d.shift());
    return h;
  };

  const [pcs,     setPcs]     = useState(initPcs);
  const [hands,   setHands]   = useState(initHands);
  const [deck,    setDeck]    = useState(()=>{const d=jkMkDeck();for(let i=0;i<20;i++)d.shift();return d;});
  const [turn,    setTurn]    = useState(0);
  const [selCard, setSelCard] = useState(null);
  const jkOnlineRef  = useRef(null);
  jkOnlineRef.current = online;
  const jkSeqRef = useRef(0);

  // ── مزامنة أونلاين (جاكارو) ──────────────────────────────
  useEffect(()=>{
    const rs = online?.remoteState;
    if (!rs || !rs._jkseq) return;
    if (rs._jkseq <= jkSeqRef.current) return;
    jkSeqRef.current = rs._jkseq;
    if (rs.pcs)   setPcs(rs.pcs);
    if (rs.hands) setHands(rs.hands);
    if (rs.deck)  setDeck(rs.deck);
    if (rs.turn !== undefined) setTurn(rs.turn);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[online?.remoteState]);
  const [selId,   setSelId]   = useState(null);
  const [valid,   setValid]   = useState([]);
  const [jackMode,setJackMode]= useState(false);
  const [msg,     setMsg]     = useState("اختر ورقة، ثم خرزة 🎯");
  const [log,     setLog]     = useState([]);
  const [winner,  setWinner]  = useState(null);
  const [busy,    setBusy]    = useState(false);
  const aiRef = useRef(false);

  const getXY = useCallback((pos) => {
    if (!pos) return {x:CX,y:CY};
    const {zone, player} = pos;
    if (zone==="base") {
      return JK_BOARD?.bases?.[player]?.[pos.idx] || {x:CX,y:CY};
    }
    if (zone==="track") {
      // gIdx: موقع عالمي 0-71 على المسار المشترك
      const seg = Math.floor(pos.gIdx / 18);
      const loc = pos.gIdx % 18;
      return JK_BOARD?.tracks?.[seg]?.[loc] || {x:CX,y:CY};
    }
    if (zone==="home") {
      return JK_BOARD?.lanes?.[player]?.[pos.idx] || {x:CX,y:CY};
    }
    if (zone==="done") {
      const a=(player/4)*Math.PI*2-Math.PI/2;
      return {x:CX+Math.cos(a)*SZ*.07, y:CY+Math.sin(a)*SZ*.07};
    }
    return {x:CX,y:CY};
  },[]);

  const getLegal = useCallback((pc, card, allPcs) => {
    if (!card || pc.pos.zone==="done") return [];
    const steps = JK_CARD_STEPS[card.r];
    const {zone, player} = pc.pos;

    // ── خروج من القاعدة ─────────────────────────────────
    if (zone==="base") {
      if (card.r==="A" || card.r==="K") {
        const startG = JK_START[player];
        const blocked = allPcs.some(p=>p.player===player&&p.id!==pc.id&&p.pos.zone==="track"&&p.pos.gIdx===startG);
        if (!blocked) return [{to:{zone:"track",gIdx:startG,relPos:0,player}}];
      }
      return [];
    }

    // ── ورقة جاك (تبادل) ────────────────────────────────
    if (steps==="jack") {
      // أُعيد حساب الأهداف في onPieceClick — نُرجع علامة فقط
      return [{type:"jack"}];
    }

    if (typeof steps !== "number") return [];

    // ── على المسار العالمي ──────────────────────────────
    if (zone==="track") {
      const newRel = pc.pos.relPos + steps;
      if (newRel < 0) return []; // لا رجوع للوراء قبل البداية
      if (newRel > 76) return []; // تجاوز ممر البيت
      if (newRel >= 72) {
        // دخول ممر البيت
        const hi = newRel - 72;
        if (hi <= 4) return [{to:{zone:"home",player,idx:hi}}];
        if (hi === 5) return [{to:{zone:"done",player}}];
        return [];
      }
      const destG = (JK_START[player] + newRel) % 72;
      // تحقق: قطعة من نفس الفريق تسد الطريق
      const blocked = allPcs.some(p=>p.player===player&&p.id!==pc.id&&p.pos.zone==="track"&&p.pos.gIdx===destG);
      if (blocked) return [];
      return [{to:{zone:"track",gIdx:destG,relPos:newRel,player}}];
    }

    // ── في ممر البيت ────────────────────────────────────
    if (zone==="home") {
      if (steps < 0) return [];
      const ni = pc.pos.idx + steps;
      if (ni <= 4) return [{to:{zone:"home",player,idx:ni}}];
      if (ni === 5) return [{to:{zone:"done",player}}];
      return [];
    }

    return [];
  },[]);

  const animMove = useCallback((pieceId, toPos, onDone) => {
    const piece = pcs.find(p=>p.id===pieceId);
    if (!piece) { onDone(); return; }
    const from=getXY(piece.pos), to=getXY(toPos);
    const dur=420, start=performance.now();
    const frame = now => {
      const t=Math.min(1,(now-start)/dur);
      const e=t<.5?2*t*t:-1+(4-2*t)*t;
      setPcs(prev=>prev.map(p=>p.id===pieceId?{...p,animXY:{x:from.x+(to.x-from.x)*e,y:from.y+(to.y-from.y)*e}}:p));
      if(t<1) requestAnimationFrame(frame);
      else { setPcs(prev=>prev.map(p=>p.id===pieceId?{...p,animXY:null,pos:toPos}:p)); onDone(); }
    };
    requestAnimationFrame(frame);
  },[pcs, getXY]);

  const applyMove = useCallback((pieceId, card, moveTo, curPcs, curHands, curDeck) => {
    const piece=curPcs.find(p=>p.id===pieceId);
    if (!piece) return;
    const toPos=moveTo;
    setBusy(true);

    // أكل الخصوم على نفس خلية gIdx
    let np=curPcs;
    if (toPos.zone==="track") {
      np=curPcs.map(p=>{
        if(p.id===pieceId||p.player===piece.player) return p;
        if(p.pos.zone==="track"&&p.pos.gIdx===toPos.gIdx)
          return {...p,pos:{zone:"base",idx:p.piece,player:p.player}};
        return p;
      });
    }

    const nh=curHands.map(h=>[...h]);
    nh[piece.player]=nh[piece.player].filter(c=>c.id!==card.id);
    const nd=[...curDeck];
    if(nd.length) nh[piece.player].push(nd.shift());
    setLog(l=>[{txt:`${JK_PLAYERS[piece.player].name}: ${card.r}${card.s}`,col:JK_PLAYERS[piece.player].color},...l.slice(0,7)]);

    animMove(pieceId, toPos, () => {
      const finalPcs=np.map(p=>p.id===pieceId?{...p,pos:toPos,animXY:null}:{...p,animXY:null});
      setPcs(finalPcs);
      setHands(nh); setDeck(nd); setSelCard(null); setSelId(null); setValid([]); setJackMode(false);
      const won=finalPcs.filter(p=>p.player===piece.player).every(p=>p.pos.zone==="done");
      if(won){setWinner(piece.player);setMsg(`🏆 ${JK_PLAYERS[piece.player].name} فاز!`);setBusy(false);return;}
      const nt=(piece.player+1)%4; setTurn(nt);
      const isHost = !jkOnlineRef.current || jkOnlineRef.current.playerIdx===0;
      if (jkOnlineRef.current) {
        jkSeqRef.current++;
        jkOnlineRef.current.push({pcs:finalPcs,hands:nh,deck:nd,turn:nt,_jkseq:jkSeqRef.current});
      }
      if(nt===0){setMsg("دورك 🃏");setBusy(false);}
      else{setMsg(`دور ${JK_PLAYERS[nt].name}…`);setTimeout(()=>{setBusy(false);if(isHost)doAI(nt,finalPcs,nh,nd);},180);}
    });
  },[animMove]);

  const doAI = useCallback((player,curPcs,curHands,curDeck)=>{
    if(aiRef.current) return; aiRef.current=true;
    const hand=curHands[player];
    const opts=[];

    hand.forEach(card=>{
      const myPcs=curPcs.filter(p=>p.player===player&&p.pos.zone!=="done");
      myPcs.forEach(p=>{
        getLegal(p,card,curPcs).forEach(mv=>{
          if(mv.type==="jack"){
            // جاك: ابحث عن خصم متقدم نتبادل معه
            const targets=curPcs.filter(t=>t.player!==player&&t.pos.zone==="track");
            if(!targets.length) return;
            const bestT=targets.reduce((b,t)=>t.pos.relPos>b.pos.relPos?t:b,targets[0]);
            if(bestT.pos.relPos>p.pos.relPos){
              opts.push({card,pieceId:p.id,jackTarget:bestT.id,score:bestT.pos.relPos*3+Math.random()*2});
            }
            return;
          }
          const to=mv.to;
          let s=to.zone==="done"?500:to.zone==="home"?200+to.idx*15:to.zone==="track"?(to.relPos||0)*2+2:30;
          // مكافأة على الأكل
          if(to.zone==="track"&&curPcs.some(op=>op.player!==player&&op.pos.zone==="track"&&op.pos.gIdx===to.gIdx)) s+=80;
          opts.push({card,pieceId:p.id,to,score:s+Math.random()*3});
        });
      });
    });

    opts.sort((a,b)=>b.score-a.score);

    if(opts.length){
      const b=opts[0];
      aiRef.current=false;
      if(b.jackTarget){
        // تنفيذ مبادلة جاك
        const myPc=curPcs.find(p=>p.id===b.pieceId);
        const tPc=curPcs.find(p=>p.id===b.jackTarget);
        if(myPc&&tPc&&myPc.pos.zone==="track"&&tPc.pos.zone==="track"){
          const myG=myPc.pos.gIdx, tG=tPc.pos.gIdx;
          const myNewRel=(tG-JK_START[myPc.player]+72)%72;
          const tNewRel=(myG-JK_START[tPc.player]+72)%72;
          const nh=curHands.map(h=>[...h]);
          const jc=nh[player].find(c=>JK_CARD_STEPS[c.r]==="jack");
          const nd=[...curDeck];
          if(jc){nh[player]=nh[player].filter(c=>c.id!==jc.id);if(nd.length)nh[player].push(nd.shift());}
          const np=curPcs.map(p=>{
            if(p.id===myPc.id)return{...p,pos:{zone:"track",gIdx:tG,relPos:myNewRel,player:myPc.player}};
            if(p.id===tPc.id) return{...p,pos:{zone:"track",gIdx:myG,relPos:tNewRel,player:tPc.player}};
            return p;
          });
          setLog(l=>[{txt:`${JK_PLAYERS[player].name}: J تبادل`,col:JK_PLAYERS[player].color},...l.slice(0,7)]);
          setPcs(np);setHands(nh);setDeck(nd);
          const won=np.filter(p=>p.player===player).every(p=>p.pos.zone==="done");
          if(won){setWinner(player);setMsg(`🏆 ${JK_PLAYERS[player].name} فاز!`);setBusy(false);return;}
          const nt=(player+1)%4;setTurn(nt);
          if(nt===0){setMsg("دورك 🃏");setBusy(false);}
          else{setMsg(`دور ${JK_PLAYERS[nt].name}…`);setTimeout(()=>{setBusy(false);doAI(nt,np,nh,nd);},300);}
        }
      } else {
        applyMove(b.pieceId,b.card,b.to,curPcs,curHands,curDeck);
      }
    } else {
      // تجاهل ورقة
      const nh=curHands.map(h=>[...h]); if(nh[player].length)nh[player].shift();
      const nd=[...curDeck]; if(nd.length)nh[player].push(nd.shift());
      aiRef.current=false;
      setHands(nh);setDeck(nd);
      const nt=(player+1)%4;setTurn(nt);
      if(nt===0)setMsg("دورك 🃏");
      else{setMsg(`دور ${JK_PLAYERS[nt].name}…`);setTimeout(()=>doAI(nt,curPcs,nh,nd),400);}
    }
  },[getLegal,applyMove]);

  const onCardClick = c=>{
    if(turn!==0||winner||busy)return;
    const same=selCard?.id===c.id;
    setSelCard(same?null:c); setSelId(null); setValid([]); setJackMode(false);
    setMsg(same?"اختر ورقة":"اضغط خرزة ▶");
  };

  const onPieceClick = pieceId=>{
    if(turn!==0||winner||busy)return;
    const pc=pcs.find(p=>p.id===pieceId);
    if(!pc) return;

    if(jackMode&&selId){
      // تنفيذ مبادلة جاك
      if(pc.player===0){setMsg("اختر خرزة خصم على المسار 🔀");return;}
      if(pc.pos.zone!=="track"){setMsg("الخصم يجب أن يكون على المسار 🔀");return;}
      const src=pcs.find(p=>p.id===selId);
      if(!src||src.pos.zone!=="track") return;
      // تحويل gIdx بين اللاعبين
      const myG=src.pos.gIdx, tG=pc.pos.gIdx;
      const myNewRel=(tG-JK_START[0]+72)%72;
      const tNewRel=(myG-JK_START[pc.player]+72)%72;
      const np=pcs.map(p=>{
        if(p.id===selId)  return{...p,pos:{zone:"track",gIdx:tG,relPos:myNewRel,player:0}};
        if(p.id===pieceId)return{...p,pos:{zone:"track",gIdx:myG,relPos:tNewRel,player:pc.player}};
        return p;
      });
      const nh=hands.map(h=>[...h]);
      const jc=nh[0].find(c=>JK_CARD_STEPS[c.r]==="jack");
      const nd=[...deck];
      if(jc){nh[0]=nh[0].filter(c=>c.id!==jc.id);if(nd.length)nh[0].push(nd.shift());}
      setLog(l=>[{txt:`${JK_PLAYERS[0].name}: J تبادل`,col:JK_PLAYERS[0].color},...l.slice(0,7)]);
      setPcs(np);setHands(nh);setDeck(nd);setSelCard(null);setSelId(null);setValid([]);setJackMode(false);
      const nt=1;setTurn(nt);setMsg(`دور ${JK_PLAYERS[nt].name}…`);
      setTimeout(()=>doAI(nt,np,nh,nd),500);
      return;
    }

    if(!selCard){setMsg("اختر ورقة أولاً 🃏");return;}
    if(pc.player!==0){setMsg("اختر خرزتك الحمراء ▶");return;}
    const mvs=getLegal(pc,selCard,pcs);
    if(!mvs.length){setMsg("لا حركة بهذه الورقة ❌");return;}
    if(mvs[0].type==="jack"){setSelId(pieceId);setJackMode(true);setMsg("اختر خرزة خصم 🔀");return;}
    setSelId(pieceId);setValid(mvs.map(m=>m.to));
  };

  const onSpotClick = pos=>{
    if(!selId||!valid.length||winner||busy)return;
    let m;
    if(pos.zone==="track"){
      // الضغط على خلية track يُعطي (idx=موقع محلي, player=رقم الجانب)
      const gIdx=pos.player*18+pos.idx;
      m=valid.find(v=>v.zone==="track"&&v.gIdx===gIdx);
    } else {
      m=valid.find(v=>v.zone===pos.zone&&v.idx===pos.idx&&v.player===pos.player);
    }
    if(m) applyMove(selId,selCard,m,pcs,hands,deck);
  };

  const reset=()=>{
    aiRef.current=false; setBusy(false);
    const d=jkMkDeck(),h=[[],[],[],[]];
    for(let i=0;i<5;i++) for(let p=0;p<4;p++) if(d.length)h[p].push(d.shift());
    setPcs(initPcs());setHands(h);setDeck(d);setTurn(0);setSelCard(null);setSelId(null);setValid([]);setJackMode(false);setMsg("اختر ورقة، ثم خرزة 🎯");setLog([]);setWinner(null);
  };

  const isRed=s=>s==="♥"||s==="♦";
  // isValidSpot: للـ track يُحسب gIdx = seg*18+i ثم يُقارن
  const isValidSpot=(zone,i,p)=>{
    if(zone==="track"){const gIdx=p*18+i;return valid.some(v=>v.zone==="track"&&v.gIdx===gIdx);}
    return valid.some(v=>v.zone===zone&&v.idx===i&&v.player===p);
  };
  const octPath=useMemo(()=>{const pts=octPts(CX,CY,R);return pts.map((p,i)=>`${i===0?"M":"L"}${p.x},${p.y}`).join(" ")+" Z";},[]);
  const innerPath=useMemo(()=>{const pts=octPts(CX,CY,R*.955);return pts.map((p,i)=>`${i===0?"M":"L"}${p.x},${p.y}`).join(" ")+" Z";},[]);

  return (
    <div style={{display:"flex",flexDirection:"column",alignItems:"center",minHeight:"100dvh",background:"radial-gradient(ellipse at 50% 0%,#1c0a38 0%,#08060f 65%)",fontFamily:"'Cairo',sans-serif",direction:"rtl",overflow:"hidden",userSelect:"none"}}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;900&display=swap');
        @keyframes pulse{0%,100%{transform:scale(1);opacity:.7}50%{transform:scale(1.18);opacity:1}}
        @keyframes glow{0%,100%{filter:drop-shadow(0 0 6px gold)}50%{filter:drop-shadow(0 0 18px gold)}}
        @keyframes cardIn{from{opacity:0;transform:translateY(14px) rotate(-3deg)}to{opacity:1;transform:translateY(0)}}
        @keyframes marblePop{from{transform:scale(.3);opacity:0}to{transform:scale(1);opacity:1}}
        .card-btn:active{transform:translateY(-4px)scale(1.03)!important}
      `}</style>

      {/* Header */}
      <div style={{width:"100%",maxWidth:510,display:"flex",alignItems:"center",justifyContent:"space-between",padding:"8px 12px",background:"rgba(0,0,0,.55)",borderBottom:"1px solid rgba(147,51,234,.3)",backdropFilter:"blur(8px)",flexShrink:0,gap:8}}>
        <div style={{fontSize:18,fontWeight:900,color:"#c084fc",textShadow:"0 0 12px rgba(192,132,252,.55)",whiteSpace:"nowrap"}}>
          ♟ الجاكارو {online?.roomId&&<span style={{fontSize:9,color:"#4ade80"}}>● {online.roomId}</span>}
        </div>
        <div style={{flex:1,textAlign:"center",fontSize:11,fontWeight:700,color:winner?"#fbbf24":jackMode?"#facc15":"rgba(255,255,255,.75)",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{msg}</div>
        <button onClick={onShowOnline} style={{flexShrink:0,padding:"6px 8px",borderRadius:9,border:`1px solid ${online?.roomId?"rgba(74,222,128,.4)":"rgba(124,58,237,.4)"}`,background:online?.roomId?"rgba(74,222,128,.1)":"rgba(124,58,237,.1)",color:online?.roomId?"#4ade80":"#a78bfa",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11}}>🌐</button>
        <button onClick={onBack} style={{flexShrink:0,padding:"6px 12px",borderRadius:9,border:"1px solid rgba(255,255,255,.2)",background:"rgba(255,255,255,.06)",color:"rgba(255,255,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,whiteSpace:"nowrap"}}>← رجوع</button>
        <button onClick={reset} style={{flexShrink:0,padding:"6px 12px",borderRadius:9,border:"1px solid rgba(239,68,68,.5)",background:"rgba(239,68,68,.15)",color:"#f87171",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,whiteSpace:"nowrap"}}>↺ جديد</button>
      </div>

      {/* Board SVG */}
      <div style={{flex:1,display:"flex",alignItems:"center",justifyContent:"center",width:"100%",overflow:"hidden",padding:"2px"}}>
        <svg viewBox={`0 0 ${SZ} ${SZ}`} style={{display:"block",width:"100%",height:"100%",maxWidth:SZ,maxHeight:SZ,overflow:"visible"}}>
          <defs>
            <radialGradient id="gBg" cx="50%" cy="45%" r="55%"><stop offset="0%" stopColor="#18102e"/><stop offset="100%" stopColor="#090512"/></radialGradient>
            <radialGradient id="gWood" cx="38%" cy="30%" r="70%"><stop offset="0%" stopColor="#c8a038"/><stop offset="45%" stopColor="#8a5815"/><stop offset="100%" stopColor="#3a1a02"/></radialGradient>
            <radialGradient id="gCenter" cx="35%" cy="30%" r="65%"><stop offset="0%" stopColor="#d4a838"/><stop offset="50%" stopColor="#9a6618"/><stop offset="100%" stopColor="#4a2606"/></radialGradient>
            {JK_PLAYERS.map(p=>(
              <radialGradient key={p.id} id={`gM${p.id}`} cx="33%" cy="27%" r="70%">
                <stop offset="0%"  stopColor="rgba(255,255,255,.92)"/>
                <stop offset="36%" stopColor={p.light}/>
                <stop offset="100%" stopColor={p.color+"55"}/>
              </radialGradient>
            ))}
          </defs>

          {/* Board shadow */}
          <path d={octPath} fill="rgba(0,0,0,.6)" transform="translate(5,8)"/>
          {/* Wood border */}
          <path d={octPath} fill="url(#gWood)" stroke="rgba(200,140,38,.55)" strokeWidth={3}/>
          {/* Board fill */}
          <path d={innerPath} fill="url(#gBg)"/>
          {/* Neon border */}
          <path d={octPath} fill="none" stroke="rgba(147,51,234,.22)" strokeWidth={7}/>
          <path d={octPath} fill="none" stroke="rgba(147,51,234,.3)" strokeWidth={2}/>

          {/* Side handles */}
          {[
            {x:CX-R*.97,y:CY-R*.11,w:R*.08,h:R*.22},
            {x:CX+R*.89,y:CY-R*.11,w:R*.08,h:R*.22},
          ].map((h,i)=>(
            <rect key={i} x={h.x} y={h.y} width={h.w} height={h.h} rx={5}
              fill="rgba(210,155,40,.12)" stroke="rgba(210,155,40,.38)" strokeWidth={1.5}/>
          ))}

          {/* Suit symbols */}
          {[
            {s:"♣",x:CX,      y:CY-R*.76,a:0  },
            {s:"♦",x:CX+R*.76,y:CY,       a:90 },
            {s:"♥",x:CX,      y:CY+R*.76, a:180},
            {s:"♠",x:CX-R*.76,y:CY,       a:270},
          ].map(({s,x,y,a},i)=>(
            <text key={i} x={x} y={y} textAnchor="middle" dominantBaseline="middle"
              fontSize={SZ*.052} fontWeight="900" fill="rgba(210,165,55,.2)"
              transform={`rotate(${a},${x},${y})`}>{s}</text>
          ))}

          {/* ── 4 outer tracks ── */}
          {BOARD.tracks.map((trk,p)=>{
            const pl=JK_PLAYERS[p];
            return (
              <g key={p}>
                <line x1={trk[0].x} y1={trk[0].y} x2={trk[17].x} y2={trk[17].y}
                  stroke={pl.color+"1e"} strokeWidth={DOT*2.8} strokeLinecap="round"/>
                {trk.map((pt,i)=>{
                  const isS=i===0, isE=i===17;
                  const vld=isValidSpot("track",i,p);
                  const dx=pt.x-CX,dy=pt.y-CY,len=Math.sqrt(dx*dx+dy*dy)||1;
                  const nx=dx/len,ny=dy/len;
                  const nx2=pt.x+nx*DOT*2.4, ny2=pt.y+ny*DOT*2.4;
                  const ang=Math.atan2(ny,nx)*180/Math.PI+90;
                  return (
                    <g key={i} style={{cursor:vld?"pointer":"default"}} onClick={()=>onSpotClick({zone:"track",idx:i,player:p})}>
                      <circle cx={pt.x+1} cy={pt.y+2} r={DOT*1.12} fill="rgba(0,0,0,.55)"/>
                      <circle cx={pt.x} cy={pt.y} r={DOT*1.12}
                        fill={isS?"rgba(255,255,255,.07)":"rgba(0,0,0,.62)"}
                        stroke={isS?pl.color:isE?pl.color+"66":"rgba(255,255,255,.16)"}
                        strokeWidth={isS?2.2:isE?1.5:1}/>
                      {isS&&<rect x={pt.x-DOT*1.7} y={pt.y-DOT*1.7} width={DOT*3.4} height={DOT*3.4} rx={3} fill="none" stroke={pl.color} strokeWidth={2}/>}
                      {vld&&<circle cx={pt.x} cy={pt.y} r={DOT*1.5} fill="none" stroke={pl.color} strokeWidth={2} style={{animation:"pulse .9s infinite"}}/>}
                      <text x={nx2} y={ny2} textAnchor="middle" dominantBaseline="middle"
                        fontSize={DOT*1.05} fontWeight="700" fill="rgba(210,165,55,.5)"
                        transform={`rotate(${ang},${nx2},${ny2})`}>{i+1}</text>
                    </g>
                  );
                })}
              </g>
            );
          })}

          {/* ── Home lanes ── */}
          {BOARD.lanes.map((lane,p)=>{
            const pl=JK_PLAYERS[p];
            const entry=BOARD.tracks[p][9];
            return (
              <g key={p}>
                <line x1={entry.x} y1={entry.y} x2={CX} y2={CY}
                  stroke={pl.color+"2a"} strokeWidth={DOT*2.4} strokeLinecap="round"/>
                {lane.map((pt,i)=>{
                  const vld=isValidSpot("home",i,p);
                  return (
                    <g key={i} style={{cursor:vld?"pointer":"default"}} onClick={()=>onSpotClick({zone:"home",idx:i,player:p})}>
                      <circle cx={pt.x+1} cy={pt.y+1.5} r={DOT*1.0} fill="rgba(0,0,0,.45)"/>
                      <circle cx={pt.x} cy={pt.y} r={DOT*1.0}
                        fill={pl.color+"18"} stroke={pl.color+"66"} strokeWidth={1.3} strokeDasharray="3,2"/>
                      {/* رقم الدائرة */}
                      <text x={pt.x} y={pt.y+.5} textAnchor="middle" dominantBaseline="middle"
                        fontSize={DOT*.9} fontWeight="700" fill={pl.color+"cc"}
                        style={{userSelect:"none"}}>{i+1}</text>
                      {vld&&<circle cx={pt.x} cy={pt.y} r={DOT*1.45} fill="none" stroke={pl.color} strokeWidth={2} style={{animation:"pulse .9s infinite"}}/>}
                    </g>
                  );
                })}
                {/* Diamond at home entry */}
                <polygon
                  points={`${entry.x},${entry.y-DOT*2} ${entry.x+DOT*2},${entry.y} ${entry.x},${entry.y+DOT*2} ${entry.x-DOT*2},${entry.y}`}
                  fill={pl.color+"22"} stroke={pl.color+"88"} strokeWidth={1.5}/>
              </g>
            );
          })}

          {/* Center wood circle */}
          <circle cx={CX} cy={CY} r={SZ*.112} fill="url(#gCenter)" stroke="rgba(200,148,38,.5)" strokeWidth={2}/>
          <circle cx={CX} cy={CY} r={SZ*.09}  fill="rgba(0,0,0,.38)" stroke="rgba(200,148,38,.3)" strokeWidth={1}/>
          <rect x={CX-SZ*.042} y={CY-SZ*.058} width={SZ*.084} height={SZ*.116} rx={4}
            fill="rgba(20,10,40,.85)" stroke="rgba(147,51,234,.4)" strokeWidth={1}/>
          <text x={CX} y={CY+1} textAnchor="middle" dominantBaseline="middle" fontSize={SZ*.026} fill="rgba(147,51,234,.55)">🃏</text>

          {/* Base zones */}
          {BOARD.bases.map((bps,p)=>{
            const pl=JK_PLAYERS[p];
            const cx2=bps.reduce((s,b)=>s+b.x,0)/4, cy2=bps.reduce((s,b)=>s+b.y,0)/4;
            return (
              <g key={p}>
                <circle cx={cx2} cy={cy2} r={DOT*4.8}
                  fill={pl.color+"0b"} stroke={pl.color+"3e"} strokeWidth={1.5} strokeDasharray="5,4"/>
                {bps.map((bp,i)=>(
                  <g key={i}>
                    <circle cx={bp.x+1} cy={bp.y+1.8} r={DOT*1.08} fill="rgba(0,0,0,.5)"/>
                    <circle cx={bp.x} cy={bp.y} r={DOT*1.08}
                      fill="rgba(0,0,0,.68)" stroke={pl.color+"55"} strokeWidth={1.2}/>
                  </g>
                ))}
                <text x={cx2} y={p<2?cy2-DOT*6:cy2+DOT*7}
                  textAnchor="middle" fontSize={9} fontWeight="800"
                  fill={turn===p?pl.color:"rgba(255,255,255,.28)"}
                  fontFamily="Cairo,sans-serif"
                  style={turn===p?{filter:`drop-shadow(0 0 5px ${pl.color})`}:{}}>{pl.name}</text>
              </g>
            );
          })}

          {/* Marbles */}
          {pcs.map(pc=>{
            const coords=pc.animXY||getXY(pc.pos);
            const pl=JK_PLAYERS[pc.player];
            const isSel=selId===pc.id;
            const canMv=!winner&&!busy&&turn===0&&selCard&&pc.player===0&&getLegal(pc,selCard,pcs).length>0;
            const isJT=jackMode&&pc.player!==0;
            return (
              <g key={pc.id} onClick={()=>onPieceClick(pc.id)}
                style={{cursor:canMv||isJT||(turn===0&&pc.player===0&&!busy)?"pointer":"default",
                  filter:isSel?`drop-shadow(0 0 10px ${pl.color})`:canMv?`drop-shadow(0 0 6px ${pl.light})`:isJT?"drop-shadow(0 0 6px #facc15)":`drop-shadow(0 2px 4px rgba(0,0,0,.5))`,
                  transition:pc.animXY?"none":"filter .2s"}}>
                {(canMv||isJT)&&<circle cx={coords.x} cy={coords.y} r={BR+7} fill="none" stroke={isJT?"#facc15":pl.color} strokeWidth={2} style={{animation:"pulse .9s infinite"}}/>}
                <circle cx={coords.x+2.5} cy={coords.y+3.5} r={BR} fill="rgba(0,0,0,.45)"/>
                <circle cx={coords.x} cy={coords.y} r={BR}
                  fill={`url(#gM${pc.player})`} stroke={isSel?"#fff":pl.color} strokeWidth={isSel?2.5:1.5}/>
                <text x={coords.x} y={coords.y+.8} textAnchor="middle" dominantBaseline="middle"
                  fontSize={BR*.72} fontWeight="900" fill="rgba(255,255,255,.92)" style={{pointerEvents:"none"}}>{pc.piece+1}</text>
                <circle cx={coords.x-BR*.32} cy={coords.y-BR*.32} r={BR*.22} fill="rgba(255,255,255,.62)"/>
              </g>
            );
          })}

          {/* Winner banner */}
          {winner!==null&&(
            <g>
              <rect x={CX-SZ*.3} y={CY-SZ*.1} width={SZ*.6} height={SZ*.2} rx={16}
                fill="rgba(0,0,0,.9)" stroke="rgba(240,180,41,.7)" strokeWidth={2}/>
              <text x={CX} y={CY-7} textAnchor="middle" fontSize={SZ*.042} fontWeight="900"
                fill="#fbbf24" style={{animation:"glow 1.5s infinite"}}>🏆 {JK_PLAYERS[winner].name}</text>
              <text x={CX} y={CY+18} textAnchor="middle" fontSize={SZ*.022} fill="rgba(255,255,255,.7)">فاز بالجاكارو!</text>
            </g>
          )}
        </svg>
      </div>

      {/* Cards hand */}
      <div style={{flexShrink:0,width:"100%",maxWidth:510,background:"rgba(4,2,14,.94)",borderTop:"1px solid rgba(147,51,234,.28)",padding:"5px 10px 8px"}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:5}}>
          <div style={{fontSize:10,fontWeight:700,color:"rgba(192,132,252,.5)"}}>🃏 يدك — {hands[0]?.length||0} ورقات</div>
          {turn!==0&&(
            <div style={{display:"flex",alignItems:"center",gap:4,padding:"2px 9px",borderRadius:16,background:`${JK_PLAYERS[turn].color}16`,border:`1px solid ${JK_PLAYERS[turn].color}3e`,fontSize:9,color:JK_PLAYERS[turn].color,fontWeight:700}}>
              <div style={{width:6,height:6,borderRadius:"50%",background:JK_PLAYERS[turn].color,animation:"pulse .9s infinite"}}/>
              دور {JK_PLAYERS[turn].name}…
            </div>
          )}
          <div style={{marginRight:"auto",fontSize:9,color:"rgba(255,255,255,.18)"}}>كومة: {deck.length}</div>
        </div>

        <div style={{display:"flex",gap:5,overflowX:"auto",scrollbarWidth:"none",padding:"2px 0 5px",justifyContent:(hands[0]||[]).length<=5?"center":"flex-start"}}>
          {(hands[0]||[]).map((card,i)=>{
            const sel=selCard?.id===card.id, red=isRed(card.s);
            const sp=JK_CARD_STEPS[card.r]==="jack"||card.r==="A"||card.r==="K";
            const steps=JK_CARD_STEPS[card.r];
            return (
              <div key={card.id} className="card-btn" onClick={()=>onCardClick(card)} style={{
                flexShrink:0,width:50,height:72,borderRadius:10,position:"relative",
                cursor:turn===0&&!busy?"pointer":"not-allowed",
                transform:sel?"translateY(-14px) scale(1.1)":`translateY(${Math.sin(i*1.4)*1.5}px)`,
                transition:"transform .2s cubic-bezier(.34,1.2,.64,1)",
                zIndex:sel?20:i,animation:`cardIn .3s ${i*.05}s both`,
              }}>
                <div style={{width:"100%",height:"100%",borderRadius:10,
                  background:sel?(sp?"linear-gradient(160deg,#fff9e5,#fffdf0)":"linear-gradient(160deg,#f6f0ff,#ffffff)"):"linear-gradient(160deg,#fcfcfc,#f2f2f2)",
                  border:sel?`2.5px solid ${sp?"#d97706":"#7c3aed"}`:"1.5px solid rgba(175,175,175,.5)",
                  boxShadow:sel?`0 14px 36px ${sp?"rgba(217,119,6,.55)":"rgba(124,58,237,.5)"},0 3px 12px rgba(0,0,0,.4)`:"0 3px 10px rgba(0,0,0,.45)",
                  display:"flex",flexDirection:"column",justifyContent:"space-between",
                  padding:"4px 5px",overflow:"hidden",position:"relative"}}>
                  {sp&&<div style={{position:"absolute",inset:0,background:`linear-gradient(135deg,${sp?"rgba(217,119,6,.09)":"rgba(124,58,237,.07)"},transparent 60%)`,pointerEvents:"none",borderRadius:8}}/>}
                  <div style={{lineHeight:1}}>
                    <div style={{fontSize:14,fontWeight:900,color:red?"#dc2626":"#1a1a2e",letterSpacing:"-1px"}}>{card.r}</div>
                    <div style={{fontSize:13,marginTop:-1,color:red?"#dc2626":"#1a1a2e"}}>{card.s}</div>
                  </div>
                  <div style={{textAlign:"center",lineHeight:1,fontSize:card.r==="10"?19:23,color:red?"#dc2626":"#1a1a2e",marginBottom:2}}>
                    {card.r==="J"?"🃏":card.r==="Q"?"♛":card.r==="K"?"♚":card.s}
                  </div>
                  {typeof steps==="number"&&<div style={{position:"absolute",bottom:4,left:0,right:0,textAlign:"center",fontSize:8,fontWeight:700,color:steps<0?"#dc2626":sp?"#d97706":"rgba(80,60,140,.7)"}}>{steps>0?"+"+steps:steps}</div>}
                  {steps==="jack"&&<div style={{position:"absolute",bottom:3,left:0,right:0,textAlign:"center",fontSize:8,fontWeight:700,color:"#7c3aed"}}>تبادل</div>}
                  <div style={{lineHeight:1,transform:"rotate(180deg)",alignSelf:"flex-end"}}>
                    <div style={{fontSize:12,fontWeight:900,color:red?"#dc2626":"#1a1a2e",letterSpacing:"-1px"}}>{card.r}</div>
                    <div style={{fontSize:11,marginTop:-1,color:red?"#dc2626":"#1a1a2e"}}>{card.s}</div>
                  </div>
                  <div style={{position:"absolute",top:0,left:0,right:0,height:"42%",background:"linear-gradient(180deg,rgba(255,255,255,.52),rgba(255,255,255,0))",borderRadius:"8px 8px 0 0",pointerEvents:"none"}}/>
                </div>
                {sel&&<div style={{position:"absolute",bottom:-8,left:"50%",transform:"translateX(-50%)",width:7,height:7,borderRadius:"50%",background:sp?"#d97706":"#7c3aed",boxShadow:`0 0 10px ${sp?"rgba(217,119,6,.9)":"rgba(124,58,237,.9)"}`}}/>}
              </div>
            );
          })}
          {(!hands[0]||!hands[0].length)&&<div style={{width:50,height:72,borderRadius:10,border:"1.5px dashed rgba(147,51,234,.22)",display:"flex",alignItems:"center",justifyContent:"center",color:"rgba(147,51,234,.28)",fontSize:22}}>🃏</div>}
        </div>

        {log.length>0&&(
          <div style={{display:"flex",gap:4,overflowX:"auto",scrollbarWidth:"none"}}>
            {log.slice(0,6).map((l,i)=>(
              <div key={i} style={{flexShrink:0,padding:"2px 7px",borderRadius:7,background:"rgba(255,255,255,.04)",border:`1px solid ${l.col}22`,fontSize:9,color:l.col,fontWeight:700,whiteSpace:"nowrap"}}>{l.txt}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}


const LPC = PC; // ألوان لعبة اللودو
const LPN = PN; // أسماء لعبة اللودو

// ── مسار اللودو العام (52 خطوة) ──────────────────────────
// كل لاعب يبدأ من نقطة مختلفة على نفس المسار
// نستخدم إحداثيات الشبكة (row, col) على لوح 15×15
const LUDO_TRACK = [
  // أسفل يسار ← أعلى
  [14,6],[13,6],[12,6],[11,6],[10,6],
  // يسار → يمين (الصف 8)
  [9,6],[8,5],[8,4],[8,3],[8,2],[8,1],[8,0],
  // أعلى ↓
  [7,0],[6,0],[6,1],[6,2],[6,3],[6,4],[6,5],
  // صف أعلى
  [5,6],[4,6],[3,6],[2,6],[1,6],[0,6],
  // أعلى يمين
  [0,7],[0,8],[1,8],[2,8],[3,8],[4,8],[5,8],
  [6,9],[6,10],[6,11],[6,12],[6,13],[6,14],
  // يمين ↑
  [7,14],[8,14],[8,13],[8,12],[8,11],[8,10],[8,9],
  [9,8],[10,8],[11,8],[12,8],[13,8],[14,8],
  [14,7],[14,6], // loop close → back to start
];

// نقطة البداية على المسار لكل لاعب (index في LUDO_TRACK)
const LUDO_START = [0, 13, 26, 39];

// ممر البيت لكل لاعب (6 خطوات للمركز)
const LHOME_PATH = [
  [[13,7],[12,7],[11,7],[10,7],[9,7],[8,7]],  // أسفل ← أعلى
  [[7,1], [7,2], [7,3], [7,4], [7,5], [7,6]], // يسار → يمين
  [[1,7], [2,7], [3,7], [4,7], [5,7], [6,7]], // أعلى ↓
  [[7,13],[7,12],[7,11],[7,10],[7,9], [7,8]], // يمين ← يسار
];

// نقطة دخول الممر لكل لاعب (index في LUDO_TRACK)
const LHOME_ENTRY = [50, 11, 24, 37];

// المربعات الآمنة
const LSAFE_SET = new Set([
  "8,2","6,6","2,8","8,12","6,8","8,6",
  "0,6","6,0","8,14","14,8",
  "6,2","2,6","12,8","8,0",
]);

// مسار كل لاعب: 51 خلية على المسار الخارجي (trackPos 0→50)
const LROUTES = [0,1,2,3].map(player =>
  Array.from({length:51}, (_,t) =>
    LUDO_TRACK[(LUDO_START[player] + t) % 52]
  )
);

// هل يمكن تحريك قطعة؟
function lCanMove(piece, dice) {
  if (piece.done) return false;
  if (piece.trackPos === -1 && piece.homePos === -1) {
    return dice === 6; // لم تخرج بعد
  }
  if (piece.homePos >= 0) {
    return piece.homePos + dice <= 5; // في ممر البيت
  }
  return true; // على المسار
}

// إحداثيات خلية القطعة [row, col]
function lGetCell(piece) {
  if (piece.done) return null;
  if (piece.homePos >= 0) return LHOME_PATH[piece.player][piece.homePos];
  if (piece.trackPos >= 0) {
    const t = LUDO_TRACK[(LUDO_START[piece.player] + piece.trackPos) % LUDO_TRACK.length];
    return t ? [t[0], t[1]] : null;
  }
  // في القاعدة
  const bases = [
    [[1,1],[1,3],[3,1],[3,3]],
    [[1,11],[1,13],[3,11],[3,13]],
    [[11,11],[11,13],[13,11],[13,13]],
    [[11,1],[11,3],[13,1],[13,3]],
  ];
  return bases[piece.player][piece.baseSlot] || null;
}

// حساب الموقع الجديد بعد رمية النرد
function lCalcPos(piece, dice) {
  if (piece.done) return null;
  // من القاعدة: يحتاج 6 للخروج
  if (piece.trackPos === -1 && piece.homePos === -1) {
    if (dice !== 6) return null;
    return { trackPos: 0, homePos: -1, done: false };
  }
  // في ممر البيت
  if (piece.homePos >= 0) {
    const nh = piece.homePos + dice;
    if (nh > 5) return null; // لا يمكن التجاوز
    return { trackPos: -1, homePos: nh, done: nh === 5 };
  }
  // على المسار الخارجي
  const newTr = piece.trackPos + dice;
  if (newTr >= 51) {
    const homeIdx = newTr - 51;
    if (homeIdx > 5) return null; // تجاوز ممر البيت
    return { trackPos: -1, homePos: homeIdx, done: homeIdx === 5 };
  }
  return { trackPos: newTr, homePos: -1, done: false };
}

// تطبيق قاعدة الأكل: إرجاع قطع الخصم إلى القاعدة
function lEat(pieces, movedPiece, playerIdx) {
  if (movedPiece.homePos >= 0 || movedPiece.done || movedPiece.trackPos < 0) return pieces;
  const cell = lGetCell(movedPiece);
  if (!cell) return pieces;
  const key = `${cell[0]},${cell[1]}`;
  if (LSAFE_SET.has(key)) return pieces; // خلية آمنة
  return pieces.map(p => {
    if (p.player === playerIdx || p.done || p.homePos >= 0 || p.trackPos < 0) return p;
    const c = lGetCell(p);
    if (!c) return p;
    if (c[0] === cell[0] && c[1] === cell[1]) {
      return { ...p, trackPos: -1, homePos: -1, done: false }; // إرجاع للقاعدة
    }
    return p;
  });
}

function Ludo({onBack, online, onShowOnline}) {
  const GRID = 15;
  const SZ   = Math.min(window.innerWidth - 10, 420);
  const CELL = Math.floor(SZ / GRID);

  const initPieces = () =>
    [0,1,2,3].flatMap(p =>
      [0,1,2,3].map(i => ({
        id:`${p}-${i}`, player:p, baseSlot:i,
        trackPos:-1, homePos:-1, done:false,
      }))
    );

  const [pieces,   setPieces]   = useState(initPieces);
  const [turn,     setTurn]     = useState(0);
  const [dice,     setDice]     = useState(null);
  const [rolling,  setRolling]  = useState(false);
  const [rolled,   setRolled]   = useState(false);
  const [shaking,  setShaking]  = useState(false);
  const [msg,      setMsg]      = useState("ارمِ النرد للبدء! 🎲");
  const [winners,  setWinners]  = useState([]);
  const [confetti, setConfetti] = useState(false);
  const [bonusMsg, setBonusMsg] = useState("");
  const [animating,setAnimating]= useState(false);
  const [animPos,  setAnimPos]  = useState(null);
  const ludoOnlineRef = useRef(null);
  ludoOnlineRef.current = online;

  // ── مزامنة أونلاين (لودو) ────────────────────────────────
  const ludoSeqRef = useRef(0);
  useEffect(()=>{
    const rs = online?.remoteState;
    if (!rs || !rs._ldseq) return;
    if (rs._ldseq <= ludoSeqRef.current) return;
    ludoSeqRef.current = rs._ldseq;
    if (rs.pieces) setPieces(rs.pieces);
    if (rs.turn !== undefined) setTurn(rs.turn);
    if (rs.dice !== undefined) setDice(rs.dice);
    if (rs.rolled !== undefined) setRolled(rs.rolled);
    if (rs.msg) setMsg(rs.msg);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[online?.remoteState]);

  const movable = useMemo(() => {
    if (!rolled || dice === null || animating) return [];
    return pieces
      .filter(p => p.player === turn && !p.done && lCanMove(p, dice))
      .map(p => p.id);
  }, [rolled, dice, pieces, turn, animating]);

  // ── بناء مسار الحركة خطوة خطوة ───────────────────────
  const buildPath = (piece, steps) => {
    const path = [];
    let tr = piece.trackPos, hr = piece.homePos;

    // الخروج من القاعدة: خطوة واحدة فقط إلى الموقع 0
    if (tr === -1 && hr === -1) {
      path.push(LROUTES[piece.player][0]);
      return path;
    }

    for (let i = 0; i < steps; i++) {
      // في ممر الفوز
      if (hr >= 0) {
        const nh = hr + 1;
        if (nh <= 5) { hr = nh; path.push(LHOME_PATH[piece.player][nh]); }
        continue;
      }
      // على المسار
      tr++;
      if (tr >= 51) {
        const ov = tr - 51;
        if (ov >= 0 && ov < 6) { hr = ov; tr = -1; path.push(LHOME_PATH[piece.player][ov]); }
      } else if (tr < LROUTES[piece.player].length) {
        path.push(LROUTES[piece.player][tr]);
      }
    }
    return path;
  };

  // ── تحريك القطعة بالتسلسل ──────────────────────────────
  const animateSteps = (piece, path, onDone) => {
    if (!path || path.length === 0) { onDone(); return; }
    setAnimating(true);
    let idx = 0;
    const tick = () => {
      if (idx >= path.length) {
        setAnimPos(null); setAnimating(false); onDone(); return;
      }
      setAnimPos({ id: piece.id, r: path[idx][0], c: path[idx][1] });
      idx++;
      setTimeout(tick, 110);
    };
    tick();
  };

  // ── تطبيق الحركة ──────────────────────────────────────
  const applyMove = (pid, curPieces, curDice, cb) => {
    const piece = curPieces.find(p => p.id === pid);
    if (!piece) return;
    const result = lCalcPos(piece, curDice);
    if (!result) return;
    const path = buildPath(piece, curDice);

    sfxPieceMove();
    animateSteps(piece, path, () => {
      let np = curPieces.map(p => p.id !== pid ? p : {...p, ...result});
      const moved = np.find(p => p.id === pid);
      let wasEaten = false;

      if (moved && moved.trackPos >= 0) {
        const before = np.filter(p => p.player !== piece.player && !p.done && p.trackPos >= 0).length;
        np = lEat(np, moved, piece.player);
        wasEaten = np.filter(p => p.player !== piece.player && !p.done && p.trackPos >= 0).length < before;
        if (wasEaten) sfxPieceCapture();
      }
      if (result.done) setTimeout(sfxPieceHome, 80);

      setPieces(np);

      const allDone = np.filter(p => p.player === piece.player).every(p => p.done);
      if (allDone) {
        const nw = [...winners, piece.player];
        setWinners(nw);
        setConfetti(true);
        setTimeout(sfxWin, 150);
        setTimeout(() => setConfetti(false), 3200);
        if (nw.length >= 3) { setMsg(`🏆 ${LPN[nw[0]]} فاز!`); return; }
      }
      cb(np, wasEaten, curDice, piece.player, result);
    });
  };

  // ── نهاية الدور ───────────────────────────────────────
  const handleEnd = (np, wasEaten, d, player, result) => {
    const bonus = d === 6 || wasEaten || result.done;
    if (bonus) {
      const why = d === 6 ? "رمية إضافية! 🎲" : wasEaten ? "أكلت! 🔥" : "وصلت! 🏠";
      setBonusMsg(why);
      setMsg(`${LPN[player]}: ${why}`);
      setRolled(false); setDice(null);
      if (player !== 0) setTimeout(() => aiRoll(player, np), 900);
    } else {
      nextTurn(player, np);
    }
  };

  const nextTurn = (cur, np) => {
    const nt = (cur + 1) % 4;
    setTurn(nt); setRolled(false); setDice(null); setBonusMsg("");
    const nmsg = nt === 0 ? "دورك! ارمِ النرد 🎲" : `دور ${LPN[nt]}…`;
    setMsg(nmsg);
    if (ludoOnlineRef.current) {
      ludoSeqRef.current++;
      ludoOnlineRef.current.push({pieces:np, turn:nt, dice:null, rolled:false, msg:nmsg, _ldseq:ludoSeqRef.current});
    }
    // AI يلعب فقط عندما لا يوجد أونلاين، أو عندما يكون المضيف (0) مسؤولاً
    const isHost = !ludoOnlineRef.current || ludoOnlineRef.current.playerIdx === 0;
    if (nt !== 0 && isHost) setTimeout(() => aiRoll(nt, np), 780);
  };

  // ── ذكاء اصطناعي ──────────────────────────────────────
  const aiRoll = (player, np) => {
    const d = Math.ceil(Math.random() * 6);
    setDice(d); setShaking(true);
    sfxDiceRoll();
    setTimeout(() => {
      setShaking(false); setRolled(true);
      const ms = np.filter(p => p.player === player && !p.done && lCanMove(p, d));
      if (!ms.length) {
        setMsg(`${LPN[player]}: لا حركة`);
        setTimeout(() => nextTurn(player, np), 850);
        return;
      }
      // أولوية: ممر الفوز > الأكل > الأبعد على المسار
      const scored = ms.map(p => {
        let score = p.homePos >= 0 ? 100 + p.homePos : p.trackPos >= 0 ? p.trackPos : 0;
        const res = lCalcPos(p, d);
        if (res && res.trackPos >= 0) {
          const fake = { ...p, ...res };
          const cell = lGetCell(fake);
          if (cell) {
            const key = `${cell[0]},${cell[1]}`;
            if (!LSAFE_SET.has(key)) {
              const canEat = np.some(op =>
                op.player !== player && !op.done && op.homePos < 0 && op.trackPos >= 0 &&
                (() => { const c = lGetCell(op); return c && c[0]===cell[0] && c[1]===cell[1]; })()
              );
              if (canEat) score += 70;
            }
          }
        }
        if (res?.homePos >= 0) score += 25;
        return { p, score };
      }).sort((a,b) => b.score - a.score);
      const best = scored[0].p;
      setTimeout(() => applyMove(best.id, np, d, handleEnd), 350);
    }, 600);
  };

  // ── رمي النرد (اللاعب) ────────────────────────────────
  const rollDice = () => {
    const myIdx = online ? online.playerIdx : 0;
    if (rolling || rolled || turn !== myIdx || animating) return;
    setShaking(true); setRolling(true); setBonusMsg("");
    sfxDiceRoll();
    setTimeout(() => {
      setShaking(false); setRolling(false);
      const d = Math.ceil(Math.random() * 6);
      setDice(d); setRolled(true);
      const can = pieces.filter(p => p.player === myIdx && !p.done).some(p => lCanMove(p, d));
      if (!can) {
        const nm = "لا حركة! ينتقل الدور…";
        setMsg(nm);
        if (online) {
          ludoSeqRef.current++;
          online.push({pieces, turn, dice:d, rolled:false, msg:nm, _ldseq:ludoSeqRef.current});
        }
        setTimeout(() => nextTurn(myIdx, pieces), 1100);
      } else {
        const nm = `${d} — اختر قطعة ✨`;
        setMsg(nm);
        if (online) {
          ludoSeqRef.current++;
          online.push({pieces, turn, dice:d, rolled:true, msg:nm, _ldseq:ludoSeqRef.current});
        }
      }
    }, 680);
  };

  const movePiece = (pid) => {
    if (!rolled || !movable.includes(pid) || animating) return;
    const myIdx = online ? online.playerIdx : 0;
    const pc = pieces.find(p => p.id === pid);
    if (pc && pc.player !== myIdx) return;
    applyMove(pid, pieces, dice, handleEnd);
  };

  const reset = () => {
    setPieces(initPieces()); setTurn(0); setDice(null);
    setRolled(false); setRolling(false); setShaking(false);
    setWinners([]); setMsg("ارمِ النرد للبدء! 🎲");
    setConfetti(false); setBonusMsg(""); setAnimating(false); setAnimPos(null);
  };

  // ── كرة النرد ثلاثية الأبعاد ──────────────────────────────
  const MarbleDie = ({player, val, sz, spin, active}) => {
    const S   = sz || 64;
    const col = LPC[player];
    const uid = `md${player}`;
    // نقاط النرد
    const DOTS = {
      1:[[50,50]],
      2:[[30,30],[70,70]],
      3:[[30,30],[50,50],[70,70]],
      4:[[30,30],[70,30],[30,70],[70,70]],
      5:[[30,30],[70,30],[50,50],[30,70],[70,70]],
      6:[[30,25],[70,25],[30,50],[70,50],[30,75],[70,75]],
    };
    const dots = val ? (DOTS[val]||DOTS[1]) : [];
    return (
      <svg width={S} height={S} viewBox="0 0 100 100"
        style={{
          display:"block", flexShrink:0,
          filter:`drop-shadow(0 6px 18px ${col}66) drop-shadow(0 2px 8px rgba(0,0,0,.7))`,
          animation: spin ? "shakeDie .6s ease-out" : "none",
          cursor: active ? "pointer" : "default",
        }}>
        <defs>
          {/* تدرج كروي ثلاثي الأبعاد */}
          <radialGradient id={`${uid}g`} cx="36%" cy="30%" r="68%">
            <stop offset="0%"   stopColor={col==="#e53e3e"?"#ff8888":col==="#16a34a"?"#66dd66":col==="#2563eb"?"#6699ff":"#ffdd44"}/>
            <stop offset="42%"  stopColor={col}/>
            <stop offset="100%" stopColor={col==="#e53e3e"?"#660000":col==="#16a34a"?"#003300":col==="#2563eb"?"#001166":"#664400"}/>
          </radialGradient>
          {/* ظل داخلي */}
          <radialGradient id={`${uid}s`} cx="62%" cy="70%" r="55%">
            <stop offset="0%"   stopColor="rgba(0,0,0,.45)"/>
            <stop offset="100%" stopColor="rgba(0,0,0,0)"/>
          </radialGradient>
          {/* بريق */}
          <radialGradient id={`${uid}h`} cx="30%" cy="25%" r="40%">
            <stop offset="0%"   stopColor="rgba(255,255,255,.7)"/>
            <stop offset="100%" stopColor="rgba(255,255,255,0)"/>
          </radialGradient>
        </defs>
        {/* ظل الكرة على السطح */}
        <ellipse cx="52" cy="93" rx="32" ry="7" fill="rgba(0,0,0,.28)"/>
        {/* الكرة نفسها */}
        <circle cx="50" cy="50" r="44" fill={`url(#${uid}g)`}/>
        <circle cx="50" cy="50" r="44" fill={`url(#${uid}s)`}/>
        {/* نقاط النرد */}
        {dots.map((pt,i) => (
          <g key={i}>
            <circle cx={pt[0]+1.5} cy={pt[1]+2} r={7.5} fill="rgba(0,0,0,.35)"/>
            <circle cx={pt[0]}     cy={pt[1]}   r={7.5} fill="rgba(0,0,0,.82)"/>
            <circle cx={pt[0]-2}   cy={pt[1]-2} r={2.5} fill="rgba(255,255,255,.3)"/>
          </g>
        ))}
        {/* بريق علوي */}
        <circle cx="50" cy="50" r="44" fill={`url(#${uid}h)`}/>
        {/* حلقة توهج للاعب النشط */}
        {active && (
          <circle cx="50" cy="50" r="46" fill="none"
            stroke={col} strokeWidth="3.5" opacity=".7"
            style={{animation:"pulse .9s infinite"}}/>
        )}
      </svg>
    );
  };

  // ── رسم اللوحة ────────────────────────────────────────
  const turnCol = LPC[turn];
  const MEDALS  = ["🥇","🥈","🥉","🏅"];

  return (
    <Shell title="اللودو" icon="🎲" accent={turnCol} onBack={onBack} onReset={reset} onShowOnline={onShowOnline} online={online}>
      <Confetti on={confetti}/>

      {/* بطاقات اللاعبين */}
      <div style={{display:"flex",gap:6,marginBottom:8,flexWrap:"wrap"}}>
        {[0,1,2,3].map(i => (
          <div key={i} style={{
            flex:"1 1 40%", padding:"7px 10px", borderRadius:14,
            background: turn===i ? `${LPC[i]}22` : `${CARD}`,
            border:`2px solid ${turn===i ? LPC[i] : B1}`,
            transition:"all .25s",
            boxShadow: turn===i ? `0 0 14px ${LPC[i]}44` : "none",
          }}>
            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <div style={{width:8,height:8,borderRadius:"50%",background:LPC[i],boxShadow:turn===i?`0 0 8px ${LPC[i]}`:"none"}}/>
              <span style={{fontSize:11,fontWeight:800,color:turn===i?LPC[i]:"rgba(255,255,255,.55)"}}>
                {LPN[i]}{i===0?" (أنت)":""}
              </span>
              <span style={{marginRight:"auto",fontSize:12}}>
                {winners.indexOf(i)>=0 ? MEDALS[winners.indexOf(i)] : ""}
              </span>
              <span style={{fontSize:10,color:MUTT}}>
                {pieces.filter(p=>p.player===i&&p.done).length}/4 🏠
              </span>
            </div>
          </div>
        ))}
      </div>

      {bonusMsg && <Toast msg={bonusMsg} color={GOLD}/>}
      {!bonusMsg && msg && <Toast msg={msg} color={turnCol}/>}

      {/* اللوحة */}
      <div style={{display:"flex",justifyContent:"center",marginBottom:10}}>
        <svg width={GRID*CELL} height={GRID*CELL}
          style={{display:"block",borderRadius:14,
            border:`3px solid ${turnCol}`,
            boxShadow:`0 0 28px ${turnCol}55, 0 10px 40px rgba(0,0,0,.75)`,
          }}>

          {/* بيوت اللاعبين */}
          {[[0,0,LPC[0]],[0,9,LPC[1]],[9,0,LPC[2]],[9,9,LPC[3]]].map((b,i)=>(
            <g key={i}>
              <rect x={b[1]*CELL} y={b[0]*CELL} width={6*CELL} height={6*CELL} fill={b[2]} rx={8}/>
              <rect x={(b[1]+.6)*CELL} y={(b[0]+.6)*CELL} width={4.8*CELL} height={4.8*CELL} fill="rgba(255,255,255,.25)" rx={6}/>
              <rect x={(b[1]+1.2)*CELL} y={(b[0]+1.2)*CELL} width={3.6*CELL} height={3.6*CELL} fill="rgba(255,255,255,.25)" rx={18}/>
            </g>
          ))}

          {/* خلايا المسار */}
          {Array.from({length:GRID},(_,r)=>Array.from({length:GRID},(_,c)=>{
            const inBase=(r<6||r>8)&&(c<6||c>8);
            if (inBase) return null;
            const key=`${r},${c}`;
            const isSafe=LSAFE_SET.has(key);
            const isH0=r===7&&c>0&&c<6;
            const isH1=c===7&&r>0&&r<6;
            const isH2=r===7&&c>8&&c<14;
            const isH3=c===7&&r>8&&r<14;
            let fill="#f5e8d0";
            if (isH0) fill=`${LPC[0]}50`;
            if (isH1) fill=`${LPC[1]}50`;
            if (isH2) fill=`${LPC[2]}50`;
            if (isH3) fill=`${LPC[3]}50`;
            return(
              <g key={`${r},${c}`}>
                <rect x={c*CELL} y={r*CELL} width={CELL} height={CELL} fill={fill} stroke="rgba(0,0,0,.08)" strokeWidth={.5}/>
                {isSafe&&<text x={(c+.5)*CELL} y={(r+.65)*CELL} textAnchor="middle" fontSize={CELL*.5}>⭐</text>}
              </g>
            );
          }))}

          {/* نجمة المركز */}
          <polygon
            points={`${7.5*CELL},${6.1*CELL} ${8.9*CELL},${7.5*CELL} ${7.5*CELL},${8.9*CELL} ${6.1*CELL},${7.5*CELL}`}
            fill="#f0c040" opacity={.9}/>
          <polygon
            points={`${7.5*CELL},${6.8*CELL} ${8.2*CELL},${7.5*CELL} ${7.5*CELL},${8.2*CELL} ${6.8*CELL},${7.5*CELL}`}
            fill="rgba(255,255,255,.55)"/>

          {/* القطع */}
          {pieces.filter(p=>!p.done).map(p=>{
            const isAnim = animPos?.id === p.id;
            const cell   = isAnim ? {r:animPos.r, c:animPos.c} : (()=>{const x=lGetCell(p);return x?{r:x[0],c:x[1]}:null;})();
            if (!cell) return null;
            const isM  = movable.includes(p.id);
            const cx2  = (cell.c+.5)*CELL, cy2 = (cell.r+.5)*CELL;
            const gid  = `lpg${p.id.replace("-","")}`;
            return(
              <g key={p.id} onClick={()=>movePiece(p.id)} style={{cursor:isM?"pointer":"default"}}>
                {isM&&<circle cx={cx2} cy={cy2} r={CELL*.48} fill={`${LPC[p.player]}28`} stroke={LPC[p.player]} strokeWidth={2} strokeDasharray="4,3" style={{animation:"pulse 1s infinite"}}/>}
                <circle cx={cx2} cy={cy2+2.5} r={CELL*.33} fill="rgba(0,0,0,.3)"/>
                <defs>
                  <radialGradient id={gid} cx="33%" cy="28%" r="68%">
                    <stop offset="0%" stopColor="rgba(255,255,255,.85)"/>
                    <stop offset="52%" stopColor={LPC[p.player]}/>
                    <stop offset="100%" stopColor={LPC[p.player]+"88"}/>
                  </radialGradient>
                </defs>
                <circle cx={cx2} cy={cy2} r={CELL*.33}
                  fill={`url(#${gid})`}
                  stroke={isM?"#ffd700":isAnim?LPC[p.player]:"rgba(0,0,0,.25)"}
                  strokeWidth={isM||isAnim?2.5:1.5}/>
                <circle cx={cx2-CELL*.1} cy={cy2-CELL*.1} r={CELL*.09} fill="rgba(255,255,255,.65)"/>
                {isM&&dice&&<text x={cx2} y={cy2+CELL*.17} textAnchor="middle" fontSize={CELL*.23} fill="rgba(255,255,255,.9)" fontWeight="900">+{dice}</text>}
              </g>
            );
          })}

          {/* قطع وصلت المنزل */}
          {pieces.filter(p=>p.done).map((p,di)=>{
            const a=(p.player/4)*Math.PI*2+di*.28-Math.PI/2;
            const uid2=`lhg${p.id.replace("-","")}`;
            const cx3=7.5*CELL+18*Math.cos(a);
            const cy3=7.5*CELL+18*Math.sin(a);
            return(
              <g key={p.id}>
                <defs>
                  <radialGradient id={uid2} cx="33%" cy="28%" r="68%">
                    <stop offset="0%" stopColor="rgba(255,255,255,.9)"/>
                    <stop offset="50%" stopColor={LPC[p.player]}/>
                    <stop offset="100%" stopColor={LPC[p.player]+"77"}/>
                  </radialGradient>
                </defs>
                <circle cx={cx3} cy={cy3} r={CELL*.28} fill={`url(#${uid2})`}/>
                <text x={cx3} y={cy3+1} fontSize={CELL*.2} textAnchor="middle" dominantBaseline="middle" fill="rgba(255,255,255,.7)">✓</text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* ── ٤ كور النرد + زر الرمي ── */}
      <div style={{
        display:"flex", alignItems:"center", gap:8,
        padding:"0 8px", marginBottom:8,
      }}>
        {/* الكور الأربعة */}
        <div style={{display:"flex",gap:6,flex:1,justifyContent:"center"}}>
          {[0,1,2,3].map(i=>{
            const active = turn===i;
            const showVal= active && dice != null;
            return(
              <div key={i} style={{
                display:"flex",flexDirection:"column",alignItems:"center",gap:3,
                transform: active?"scale(1.18) translateY(-3px)":"scale(1)",
                transition:"all .28s cubic-bezier(.34,1.2,.64,1)",
                opacity: active ? 1 : 0.5,
              }}>
                <MarbleDie
                  player={i}
                  val={showVal ? dice : null}
                  sz={active?62:50}
                  spin={active && shaking}
                  active={active}
                />
                <div style={{
                  fontSize:9,fontWeight:800,
                  color: active ? LPC[i] : "rgba(255,255,255,.35)",
                  textShadow: active?`0 0 8px ${LPC[i]}`:"none",
                  fontFamily:"'Cairo',sans-serif",
                  marginTop:2,
                }}>{LPN[i]}</div>
              </div>
            );
          })}
        </div>

        {/* زر الرمي */}
        <button onClick={rollDice}
          disabled={rolled||rolling||turn!==0||animating}
          style={{
            padding:"14px 20px", borderRadius:18,
            border:`2.5px solid ${turnCol}`,
            fontFamily:"inherit", fontWeight:900, fontSize:14,
            cursor: rolled||rolling||turn!==0||animating ? "default" : "pointer",
            background: rolled||rolling||turn!==0||animating
              ? `${turnCol}12`
              : `linear-gradient(135deg,${turnCol}44,${turnCol}22)`,
            color: turnCol,
            boxShadow: !rolled&&!rolling&&turn===0&&!animating
              ? `0 0 24px ${turnCol}66` : "none",
            transition:"all .22s",
            whiteSpace:"nowrap",
            flexShrink:0,
          }}>
          {rolling?"⏳":rolled?"☝️ اختر":turn===0?"🎲 ارمِ":`${LPN[turn]}…`}
        </button>
      </div>

      {/* الترتيب */}
      {winners.length>0&&(
        <div style={{display:"flex",gap:8,justifyContent:"center",marginTop:2,flexWrap:"wrap"}}>
          {winners.map((w,i)=>(
            <div key={i} style={{padding:"4px 14px",borderRadius:20,background:`${LPC[w]}22`,border:`1px solid ${LPC[w]}55`,color:LPC[w],fontSize:12,fontWeight:800}}>
              {MEDALS[i]} {LPN[w]}
            </div>
          ))}
        </div>
      )}
    </Shell>
  );
}




/* ════════════════════════════════════════════════════════
   🎙️ VOICE CHAT — مكالمة صوتية حقيقية
   ميكروفون حقيقي + WebRTC + تحليل مستوى الصوت
   يسمع أصوات خويي بشكل حقيقي عبر الشبكة المحلية أو الإنترنت
════════════════════════════════════════════════════════ */

/* ════════════════════════════════════════════════════════
   CHESS — لعبة الشطرنج الكلاسيكية
   لوح 8×8 · حركات قانونية · ذكاء اصطناعي
════════════════════════════════════════════════════════ */

/* ════════════════════════════════════════════════════════
   ♟  CHESS — الشطرنج الاحترافي
   SVG Pieces · Legal Moves · AI Opponent · Highlights
════════════════════════════════════════════════════════ */

// ── SVG القطع الاحترافية ──────────────────────────────────
const CHESS_SVG = {
  // ملك
  K: (c)=>`<svg viewBox="0 0 45 45" xmlns="http://www.w3.org/2000/svg"><g fill="${c==='w'?'#fff':'#1a1a1a'}" stroke="${c==='w'?'#333':'#fff'}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22.5 11.63V6M20 8h5" stroke-width="1.5"/><path d="M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5" fill="${c==='w'?'#fff':'#1a1a1a'}"/><path d="M11.5 37c5.5 3.5 15.5 3.5 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V17s-.5-5.5-6-6-6 6-6 6v3.5c-2.5-7.5-12-10.5-16-4-3 6 5 10 5 10V37z" stroke-width="1.5"/><path d="M11.5 30c5.5-3 15.5-3 21 0m-21 3.5c5.5-3 15.5-3 21 0m-21 3.5c5.5-3 15.5-3 21 0" fill="none"/></g></svg>`,
  // ملكة
  Q: (c)=>`<svg viewBox="0 0 45 45" xmlns="http://www.w3.org/2000/svg"><g fill="${c==='w'?'#fff':'#1a1a1a'}" stroke="${c==='w'?'#333':'#fff'}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.75"/><circle cx="14" cy="9" r="2.75"/><circle cx="22.5" cy="8" r="2.75"/><circle cx="31" cy="9" r="2.75"/><circle cx="39" cy="12" r="2.75"/><path d="M9 26c8.5-8.5 15.5-4 16.5 2 1-6 8-10.5 16.5-2L39 12l-6.5 6.5-4.5-8.5-3 8-4.5-9.5-3 8-4.5-8.5L6 12z"/><path d="M9 26c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4" fill="${c==='w'?'#fff':'#1a1a1a'}"/><path d="M11.5 30c3.5-1 18.5-1 22 0M12 33.5c4-1.5 17-1.5 21 0M13 37c4-1 15-1 19 0" fill="none"/></g></svg>`,
  // رخ
  R: (c)=>`<svg viewBox="0 0 45 45" xmlns="http://www.w3.org/2000/svg"><g fill="${c==='w'?'#fff':'#1a1a1a'}" stroke="${c==='w'?'#333':'#fff'}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 39h27v-3H9v3zM12 36v-4h21v4H12zM11 14V9h4v2h5V9h5v2h5V9h4v5" stroke-linejoin="miter"/><path d="M34 14l-3 3H14l-3-3" stroke-linecap="butt" stroke-linejoin="miter"/><path d="M31 17v12.5H14V17"/><path d="M31 29.5l1.5 2.5h-20l1.5-2.5"/></g></svg>`,
  // فيل
  B: (c)=>`<svg viewBox="0 0 45 45" xmlns="http://www.w3.org/2000/svg"><g fill="${c==='w'?'#fff':'#1a1a1a'}" stroke="${c==='w'?'#333':'#fff'}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.354.49-2.323.47-3-.5 1.354-1.94 3-2 3-2zm6-4c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2zm22-18c-.3 0-.6.3-.7.7-.7 3.9-7.1 4.3-8.8 1.3-1.5-2.6-.3-7.9 7.5-9 0 0 3.5.6 2 7zm-22 0c.3 0 .6.3.7.7.7 3.9 7.1 4.3 8.8 1.3 1.5-2.6.3-7.9-7.5-9 0 0-3.5.6-2 7z"/></g></svg>`,
  // حصان
  N: (c)=>`<svg viewBox="0 0 45 45" xmlns="http://www.w3.org/2000/svg"><g fill="${c==='w'?'#fff':'#1a1a1a'}" stroke="${c==='w'?'#333':'#fff'}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21M24 18c.38 5.12-4.08 4.5-5 8" stroke="none" fill="${c==='w'?'#fff':'#1a1a1a'}"/><path d="M9.5 25.5a.5.5 0 1 1-1 0 .5.5 0 0 1 1 0z" fill="${c==='w'?'#333':'#fff'}" stroke="none"/><path d="M15 15.5c-4 4 3 4 4 8" fill="none"/><path d="M11 13.5c-4.5 4 3 4 4 8" fill="none"/><path d="M9.5 25.5c.5 3.5 3.5 4 4.5 8.5 0 0-1.5 2 4 2h15.5c0 0 7.5 0 3-7-2-3.5-10-7-11.5-11.5" fill="none"/></g></svg>`,
  // جندي
  P: (c)=>`<svg viewBox="0 0 45 45" xmlns="http://www.w3.org/2000/svg"><path d="M22.5 9c-2.21 0-4 1.79-4 4 0 .89.29 1.71.78 2.38C17.33 16.5 16 18.59 16 21c0 2.03.94 3.84 2.41 5.03C15.41 27.09 11 31.58 11 39.5H34c0-7.92-4.41-12.41-7.41-13.47C28.06 24.84 29 23.03 29 21c0-2.41-1.33-4.5-3.28-5.62.49-.67.78-1.49.78-2.38 0-2.21-1.79-4-4-4z" fill="${c==='w'?'#fff':'#1a1a1a'}" stroke="${c==='w'?'#333':'#fff'}" stroke-width="1.5" stroke-linecap="round"/></svg>`,
};

function Chess({onBack, online, onShowOnline}) {
  const SZ = Math.min(window.innerWidth - 4, 430);
  const CS = Math.floor(SZ / 8);

  // ── بناء اللوح الابتدائي ──────────────────────────────────
  const INIT = ()=>{
    const b = Array(8).fill(null).map(()=>Array(8).fill(null));
    const order = ['R','N','B','Q','K','B','N','R'];
    order.forEach((p,i)=>{ b[0][i]={p:p.toLowerCase(),c:'b'}; b[7][i]={p,c:'w'}; });
    for(let i=0;i<8;i++){ b[1][i]={p:'p',c:'b'}; b[6][i]={p:'P',c:'w'}; }
    return b;
  };

  const [board,    setBoard]    = useState(INIT);
  const [sel,      setSel]      = useState(null);
  const [legalMvs, setLegalMvs] = useState([]);
  const [turn,     setTurn]     = useState('w');
  const [status,   setStatus]   = useState('دورك — الأبيض ♙');
  const [log,      setLog]      = useState([]);
  const [winner,   setWinner]   = useState(null);
  const [lastMove, setLastMove] = useState(null);
  const [castling, setCastling] = useState({wK:true,wQ:true,bK:true,bQ:true});
  const [enPassant,setEnPassant]= useState(null);

  // ── مزامنة أونلاين ──────────────────────────────────────
  const chessSeqRef = useRef(0);
  useEffect(()=>{
    const rs = online?.remoteState;
    if (!rs || !rs._chseq) return;
    if (rs._chseq <= chessSeqRef.current) return;
    chessSeqRef.current = rs._chseq;
    if (rs.board)    setBoard(rs.board);
    if (rs.castling) setCastling(rs.castling);
    setEnPassant(rs.enPassant||null);
    if (rs.turn)     { setTurn(rs.turn); setSel(null); setLegalMvs([]); }
    const myColor = online.playerIdx===0?'w':'b';
    if (rs.turn === myColor) setStatus(myColor==='w'?'دورك — الأبيض ♙':'دورك — الأسود ♟');
    else setStatus('⏳ انتظار المنافس…');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[online?.remoteState]);

  // ── ألوان الرقعة ──────────────────────────────────────────
  const LIGHT = '#f0d9b5';
  const DARK  = '#b58863';
  const SEL   = 'rgba(20,85,30,.7)';
  const LEGAL = 'rgba(20,85,30,.35)';
  const LAST  = 'rgba(205,210,106,.6)';
  const CHECK = 'rgba(220,30,30,.55)';

  // ── حساب الحركات (مع الرُخ والأكل بالمرور) ──────────────
  const getMoves = (b, r, c, color, cst, ep)=>{
    const cell = b[r][c]; if(!cell||cell.c!==color) return [];
    const p = cell.p.toUpperCase();
    const mv = [];
    const opp = color==='w'?'b':'w';
    const add = (tr,tc)=>{ if(tr>=0&&tr<8&&tc>=0&&tc<8&&(!b[tr][tc]||b[tr][tc].c===opp)) mv.push([tr,tc]); };
    const slide=(dr,dc)=>{ let tr=r+dr,tc=c+dc; while(tr>=0&&tr<8&&tc>=0&&tc<8){ if(b[tr][tc]){if(b[tr][tc].c===opp)mv.push([tr,tc]);break;} mv.push([tr,tc]);tr+=dr;tc+=dc; }};

    if(p==='P'){
      const dir=color==='w'?-1:1, start=color==='w'?6:1;
      if(r+dir>=0&&r+dir<8&&!b[r+dir][c]) mv.push([r+dir,c]);
      if(r===start&&!b[r+dir][c]&&!b[r+dir*2]?.[c]) mv.push([r+dir*2,c]);
      [-1,1].forEach(dc=>{
        if(c+dc>=0&&c+dc<8){
          if(b[r+dir]?.[c+dc]?.c===opp) mv.push([r+dir,c+dc]);
          // أكل بالمرور
          if(ep&&ep.r===r+dir&&ep.c===c+dc) mv.push([r+dir,c+dc]);
        }
      });
    }
    if(p==='N'){[[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]].forEach(([dr,dc])=>add(r+dr,c+dc));}
    if(p==='K'){
      [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]].forEach(([dr,dc])=>add(r+dr,c+dc));
      // ── رُخ (castling) ────────────────────────────────────
      const row=color==='w'?7:0;
      if(r===row&&c===4&&!inCheck(b,color)){
        // جناح الملك (kingside)
        if((color==='w'?cst?.wK:cst?.bK)&&!b[row][5]&&!b[row][6]&&b[row][7]?.p?.toUpperCase()==='R'
          &&!inCheck(applyMove(b,row,4,row,5,cst,null),color))
          mv.push([row,6]);
        // جناح الملكة (queenside)
        if((color==='w'?cst?.wQ:cst?.bQ)&&!b[row][3]&&!b[row][2]&&!b[row][1]&&b[row][0]?.p?.toUpperCase()==='R'
          &&!inCheck(applyMove(b,row,4,row,3,cst,null),color))
          mv.push([row,2]);
      }
    }
    if(p==='R'||p==='Q'){slide(1,0);slide(-1,0);slide(0,1);slide(0,-1);}
    if(p==='B'||p==='Q'){slide(1,1);slide(1,-1);slide(-1,1);slide(-1,-1);}
    return mv;
  };

  // ── تطبيق حركة (مع الرُخ والأكل بالمرور) ─────────────────
  const applyMove = (b, fr, fc, tr, tc, cst, ep)=>{
    const nb = b.map(row=>row.map(x=>x?{...x}:null));
    const piece = nb[fr][fc];
    nb[tr][tc] = piece;
    nb[fr][fc] = null;
    const p = piece?.p?.toUpperCase();
    const color = piece?.c;
    const row = color==='w'?7:0;
    // رُخ: تحريك القلعة أيضاً
    if(p==='K'&&fr===row&&fc===4){
      if(tc===6){nb[row][5]=nb[row][7];nb[row][7]=null;} // kingside
      if(tc===2){nb[row][3]=nb[row][0];nb[row][0]=null;} // queenside
    }
    // أكل بالمرور: إزالة الجندي المأكول
    if(p==='P'&&ep&&tr===ep.r&&tc===ep.c){
      nb[fr][tc]=null; // الجندي المأكول على نفس صف الآكل
    }
    return nb;
  };

  // ── هل الملك في شاه ──────────────────────────────────────
  const inCheck = (b, color)=>{
    let kr=-1,kc=-1;
    for(let r=0;r<8;r++) for(let c=0;c<8;c++) if(b[r][c]?.p?.toUpperCase()==='K'&&b[r][c]?.c===color){kr=r;kc=c;}
    if(kr<0) return true;
    const opp=color==='w'?'b':'w';
    for(let r=0;r<8;r++) for(let c=0;c<8;c++){
      if(b[r][c]?.c===opp){
        // نستخدم getMoves بدون castling/ep لتجنب الحلقات اللانهائية
        const mvs=getMoves(b,r,c,opp,null,null);
        if(mvs.some(([tr,tc])=>tr===kr&&tc===kc)) return true;
      }
    }
    return false;
  };

  // ── حركات قانونية (تُزيل الشاه عن ملكك) ──────────────────
  const legalMoves = (b, r, c, color, cst, ep)=>{
    return getMoves(b,r,c,color,cst,ep)
      .filter(([tr,tc])=>!inCheck(applyMove(b,r,c,tr,tc,cst,ep),color));
  };

  // ── ضغطة خلية ────────────────────────────────────────────
  const handleCell = (r,c)=>{
    if(winner) return;
    const myColor = online ? (online.playerIdx===0?'w':'b') : 'w';
    if(turn!==myColor) return;
    if(sel){
      const isMove = legalMvs.some(([tr,tc])=>tr===r&&tc===c);
      if(isMove){ doMove(board,sel.r,sel.c,r,c,myColor,castling,enPassant); return; }
    }
    if(board[r][c]?.c===myColor){
      const mvs = legalMoves(board,r,c,myColor,castling,enPassant);
      setSel({r,c}); setLegalMvs(mvs);
    } else { setSel(null); setLegalMvs([]); }
  };

  // ── تنفيذ حركة ───────────────────────────────────────────
  const doMove = (b, fr, fc, tr, tc, color, cst, ep)=>{
    const nb = applyMove(b,fr,fc,tr,tc,cst,ep);
    const piece = nb[tr][tc];
    const p = piece?.p?.toUpperCase();

    // ترقية الجندي (تلقائية إلى ملكة)
    if(p==='P'&&(tr===0||tr===7)) nb[tr][tc]={p:color==='w'?'Q':'q',c:color};

    // ── تحديث حقوق الرُخ ─────────────────────────────────
    const nc={...cst};
    if(p==='K'){if(color==='w'){nc.wK=false;nc.wQ=false;}else{nc.bK=false;nc.bQ=false;}}
    if(p==='R'){
      if(fr===7&&fc===7)nc.wK=false; if(fr===7&&fc===0)nc.wQ=false;
      if(fr===0&&fc===7)nc.bK=false; if(fr===0&&fc===0)nc.bQ=false;
    }

    // ── تحديث هدف الأكل بالمرور ──────────────────────────
    const nep=(p==='P'&&Math.abs(tr-fr)===2)?{r:(fr+tr)>>1,c:fc}:null;

    const mv=`${p||''}${String.fromCharCode(97+fc)}${8-fr}→${String.fromCharCode(97+tc)}${8-tr}`;
    setLog(l=>[mv,...l.slice(0,11)]);
    setLastMove({fr,fc,tr,tc});
    setCastling(nc); setEnPassant(nep);
    setBoard(nb); setSel(null); setLegalMvs([]);

    const opp=color==='w'?'b':'w';
    const oppHasMoves=(()=>{
      for(let r=0;r<8;r++) for(let c=0;c<8;c++)
        if(nb[r][c]?.c===opp&&legalMoves(nb,r,c,opp,nc,nep).length>0) return true;
      return false;
    })();
    if(!oppHasMoves){
      if(inCheck(nb,opp)){setWinner(color);setStatus(color==='w'?'♔ كِشٌّ وملك! أنت فزت! 🏆':'♚ كِشٌّ وملك! الـ AI فاز!');}
      else setStatus('⚖️ تعادل! لا حركات متاحة');
      return;
    }
    if(inCheck(nb,opp)) setStatus(opp==='w'?'⚠️ كِشٌّ على الأبيض!':'⚠️ كِشٌّ على الأسود!');
    // ── أونلاين: ادفع الحالة واستظر المنافس ────────────────
    if(online){
      chessSeqRef.current++;
      online.push({board:nb,turn:opp,castling:nc,enPassant:nep,_chseq:chessSeqRef.current});
      setTurn(opp);
      setStatus('⏳ انتظار المنافس…');
    } else {
      if(color==='w'){setTurn('b');setStatus('🤖 الـ AI يفكر…');setTimeout(()=>aiMove(nb,nc,nep),400);}
      else{setTurn('w');setStatus('دورك — الأبيض ♙');}
    }
  };

  // ── ذكاء اصطناعي: Minimax + Alpha-Beta (depth 3) ─────────
  const aiMove = (b, cst, ep)=>{
    // قيم المواد
    const MAT={p:100,n:320,b:330,r:500,q:900,k:20000};
    // جداول تقييم المواقع — منظور الأسود (الأسود يلعب من الأعلى r=0)
    const PST={
      p:[[0,0,0,0,0,0,0,0],[50,50,50,50,50,50,50,50],[10,10,20,30,30,20,10,10],
         [5,5,10,25,25,10,5,5],[0,0,0,20,20,0,0,0],[5,-5,-10,0,0,-10,-5,5],
         [5,10,10,-20,-20,10,10,5],[0,0,0,0,0,0,0,0]],
      n:[[-50,-40,-30,-30,-30,-30,-40,-50],[-40,-20,0,0,0,0,-20,-40],
         [-30,0,10,15,15,10,0,-30],[-30,5,15,20,20,15,5,-30],
         [-30,0,15,20,20,15,0,-30],[-30,5,10,15,15,10,5,-30],
         [-40,-20,0,5,5,0,-20,-40],[-50,-40,-30,-30,-30,-30,-40,-50]],
      b:[[-20,-10,-10,-10,-10,-10,-10,-20],[-10,0,0,0,0,0,0,-10],
         [-10,0,5,10,10,5,0,-10],[-10,5,5,10,10,5,5,-10],
         [-10,0,10,10,10,10,0,-10],[-10,10,10,10,10,10,10,-10],
         [-10,5,0,0,0,0,5,-10],[-20,-10,-10,-10,-10,-10,-10,-20]],
      r:[[0,0,0,0,0,0,0,0],[5,10,10,10,10,10,10,5],[-5,0,0,0,0,0,0,-5],
         [-5,0,0,0,0,0,0,-5],[-5,0,0,0,0,0,0,-5],[-5,0,0,0,0,0,0,-5],
         [-5,0,0,0,0,0,0,-5],[0,0,0,5,5,0,0,0]],
      q:[[-20,-10,-10,-5,-5,-10,-10,-20],[-10,0,0,0,0,0,0,-10],
         [-10,0,5,5,5,5,0,-10],[-5,0,5,5,5,5,0,-5],
         [0,0,5,5,5,5,0,-5],[-10,5,5,5,5,5,0,-10],
         [-10,0,5,0,0,0,0,-10],[-20,-10,-10,-5,-5,-10,-10,-20]],
      k:[[-30,-40,-40,-50,-50,-40,-40,-30],[-30,-40,-40,-50,-50,-40,-40,-30],
         [-30,-40,-40,-50,-50,-40,-40,-30],[-30,-40,-40,-50,-50,-40,-40,-30],
         [-20,-30,-30,-40,-40,-30,-30,-20],[-10,-20,-20,-20,-20,-20,-20,-10],
         [20,20,0,0,0,0,20,20],[20,30,10,0,0,10,30,20]],
    };

    // تقييم اللوح من منظور الأسود
    const evaluate = (board)=>{
      let score=0;
      for(let r=0;r<8;r++) for(let c=0;c<8;c++){
        const cell=board[r][c]; if(!cell) continue;
        const pu=cell.p.toUpperCase();
        const val=(MAT[cell.p.toLowerCase()]||0);
        const pstKey=pu.toLowerCase();
        const pRow=cell.c==='b'?r:7-r; // الأبيض يُقلب
        const pstVal=PST[pstKey]?.[pRow]?.[c]||0;
        score += cell.c==='b'?(val+pstVal):-(val+pstVal);
      }
      return score;
    };

    // ترتيب الحركات: الأسر أولاً لتحسين alpha-beta
    const orderMoves=(board,moves,fr,fc)=>
      moves.sort((a,b)=>(board[b[0]][b[1]]?1:0)-(board[a[0]][a[1]]?1:0));

    // Minimax مع alpha-beta
    const minimax=(board,depth,alpha,beta,isMax,cstR,epR)=>{
      if(depth===0) return evaluate(board);
      const color=isMax?'b':'w';
      const moves=[];
      for(let r=0;r<8;r++) for(let c=0;c<8;c++){
        if(board[r][c]?.c===color){
          const m=legalMoves(board,r,c,color,cstR,epR);
          m.forEach(([tr,tc])=>moves.push({fr:r,fc:c,tr,tc}));
        }
      }
      // ترتيب: الأسر أولاً
      moves.sort((a,b)=>(board[b.tr][b.tc]?1:0)-(board[a.tr][a.tc]?1:0));
      if(!moves.length) return isMax?-9999:9999;

      if(isMax){
        let best=-Infinity;
        for(const mv of moves){
          const nb=applyMove(board,mv.fr,mv.fc,mv.tr,mv.tc,cstR,epR);
          const nep=(board[mv.fr][mv.fc]?.p?.toUpperCase()==='P'&&Math.abs(mv.tr-mv.fr)===2)?{r:(mv.fr+mv.tr)>>1,c:mv.fc}:null;
          best=Math.max(best,minimax(nb,depth-1,alpha,beta,false,cstR,nep));
          alpha=Math.max(alpha,best);
          if(beta<=alpha) break;
        }
        return best;
      } else {
        let best=Infinity;
        for(const mv of moves){
          const nb=applyMove(board,mv.fr,mv.fc,mv.tr,mv.tc,cstR,epR);
          const nep=(board[mv.fr][mv.fc]?.p?.toUpperCase()==='P'&&Math.abs(mv.tr-mv.fr)===2)?{r:(mv.fr+mv.tr)>>1,c:mv.fc}:null;
          best=Math.min(best,minimax(nb,depth-1,alpha,beta,true,cstR,nep));
          beta=Math.min(beta,best);
          if(beta<=alpha) break;
        }
        return best;
      }
    };

    // ابحث عن أفضل حركة للأسود (depth=3)
    let bestMove=null, bestScore=-Infinity;
    for(let r=0;r<8;r++) for(let c=0;c<8;c++){
      if(b[r][c]?.c==='b'){
        legalMoves(b,r,c,'b',cst,ep).forEach(([tr,tc])=>{
          const nb=applyMove(b,r,c,tr,tc,cst,ep);
          const nep=(b[r][c]?.p?.toUpperCase()==='P'&&Math.abs(tr-r)===2)?{r:(r+tr)>>1,c}:null;
          const score=minimax(nb,2,-Infinity,Infinity,false,cst,nep);
          if(score>bestScore||(score===bestScore&&Math.random()<.15)){bestScore=score;bestMove={r,c,tr,tc};}
        });
      }
    }
    if(bestMove) doMove(b,bestMove.r,bestMove.c,bestMove.tr,bestMove.tc,'b',cst,ep);
    else{setTurn('w');setStatus('دورك — الأبيض ♙');}
  };

  const reset = ()=>{ setBoard(INIT()); setSel(null); setLegalMvs([]); setTurn('w'); setStatus('دورك — الأبيض ♙'); setLog([]); setWinner(null); setLastMove(null); setCastling({wK:true,wQ:true,bK:true,bQ:true}); setEnPassant(null); };

  // ── SVG القطعة ───────────────────────────────────────────
  const PieceSVG = ({piece,color,size})=>{
    const svgStr = CHESS_SVG[piece.toUpperCase()]?.(color)||'';
    return (
      <div style={{width:size,height:size,display:"flex",alignItems:"center",justifyContent:"center"}}
        dangerouslySetInnerHTML={{__html:svgStr.replace(/width="\d+"/,'').replace(/height="\d+"/,'').replace('<svg ','<svg width="'+size+'" height="'+size+'" ')}}/>
    );
  };

  const kingPos = (b,c)=>{ for(let r=0;r<8;r++) for(let col=0;col<8;col++) if(b[r][col]?.p?.toUpperCase()==='K'&&b[r][col]?.c===c) return {r,col}; return null; };
  const wKing = winner?null:kingPos(board,'w');
  const bKing = winner?null:kingPos(board,'b');
  const wCheck = !winner&&inCheck(board,'w');
  const bCheck = !winner&&inCheck(board,'b');

  return (
    <div style={{position:"fixed",inset:0,zIndex:10,background:"#1a1008",direction:"rtl",fontFamily:"'Cairo',sans-serif",display:"flex",flexDirection:"column",overflow:"hidden"}}>
      {/* Header */}
      <div style={{flexShrink:0,display:"flex",alignItems:"center",gap:8,padding:"10px 12px 8px",background:"linear-gradient(180deg,rgba(0,0,0,.85),rgba(0,0,0,.6))",borderBottom:"1px solid rgba(200,160,60,.25)"}}>
        <button onClick={onBack} style={{flexShrink:0,padding:"7px 12px",borderRadius:10,border:"1px solid rgba(255,255,255,.15)",background:"rgba(0,0,0,.5)",color:"rgba(255,255,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12,whiteSpace:"nowrap"}}>← رجوع</button>
        <div style={{flex:1,textAlign:"center",fontWeight:900,fontSize:15,color:"#d4a030",textShadow:"0 0 12px rgba(212,160,48,.6)",overflow:"hidden",whiteSpace:"nowrap",textOverflow:"ellipsis"}}>
          ♟ الشطرنج {online?.roomId&&<span style={{fontSize:10,color:"#4ade80",marginRight:4}}>● {online.roomId}</span>}
        </div>
        <button onClick={onShowOnline} style={{flexShrink:0,padding:"7px 10px",borderRadius:10,border:`1px solid ${online?.roomId?"rgba(74,222,128,.4)":"rgba(124,58,237,.4)"}`,background:online?.roomId?"rgba(74,222,128,.1)":"rgba(124,58,237,.1)",color:online?.roomId?"#4ade80":"#a78bfa",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,whiteSpace:"nowrap"}}>🌐</button>
        <button onClick={reset} style={{flexShrink:0,padding:"7px 12px",borderRadius:10,border:"1px solid rgba(239,68,68,.4)",background:"rgba(0,0,0,.5)",color:"#ef4444",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12,whiteSpace:"nowrap"}}>↺ جديد</button>
      </div>

      {/* شريط الحالة */}
      <div style={{flexShrink:0,display:"flex",alignItems:"center",gap:8,padding:"6px 12px"}}>
        <div style={{
          flex:1,padding:"7px 14px",borderRadius:12,textAlign:"center",
          background:winner?"rgba(212,160,48,.2)":status.includes("كِشٌّ")?"rgba(220,30,30,.2)":turn==='w'?"rgba(255,255,255,.08)":"rgba(30,30,30,.5)",
          border:`1px solid ${winner?"rgba(212,160,48,.5)":status.includes("كِشٌّ")?"rgba(220,30,30,.5)":"rgba(255,255,255,.1)"}`,
          color:winner?"#f0b429":status.includes("كِشٌّ")?"#f87171":"rgba(255,255,255,.85)",
          fontSize:12,fontWeight:700,
        }}>{status}</div>
        {/* مؤشر الدور */}
        <div style={{display:"flex",alignItems:"center",gap:5,padding:"5px 10px",borderRadius:10,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.1)"}}>
          <div style={{width:14,height:14,borderRadius:"50%",background:turn==='w'?"#f0f0f0":"#1a1a1a",border:`2px solid ${turn==='w'?"#ccc":"#888"}`,boxShadow:turn==='w'?"0 0 8px rgba(255,255,255,.5)":"0 0 8px rgba(0,0,0,.8)"}}/>
          <span style={{fontSize:10,color:"rgba(255,255,255,.6)",fontWeight:700}}>{turn==='w'?"أبيض":"أسود"}</span>
        </div>
      </div>

      {/* الرقعة */}
      <div style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",minHeight:0,padding:"4px"}}>
        {/* حروف الأعمدة (أعلى) */}
        <div style={{display:"flex",marginBottom:2,marginRight:18}}>
          {['a','b','c','d','e','f','g','h'].map(l=>(
            <div key={l} style={{width:CS,textAlign:"center",fontSize:9,color:"rgba(200,180,120,.5)",fontWeight:600,direction:"ltr"}}>{l}</div>
          ))}
        </div>
        <div style={{display:"flex",flexDirection:"row",boxShadow:"0 8px 40px rgba(0,0,0,.8),0 0 0 3px rgba(100,60,20,.6)"}}>
          {/* أرقام الصفوف (يمين) */}
          <div style={{display:"flex",flexDirection:"column",marginLeft:3}}>
            {[8,7,6,5,4,3,2,1].map(n=>(
              <div key={n} style={{height:CS,display:"flex",alignItems:"center",justifyContent:"center",fontSize:9,color:"rgba(200,180,120,.5)",fontWeight:600,width:14}}>{n}</div>
            ))}
          </div>
          {/* الرقعة نفسها */}
          <div style={{display:"grid",gridTemplateColumns:`repeat(8,${CS}px)`,gridTemplateRows:`repeat(8,${CS}px)`}}>
            {Array.from({length:8},(_,r)=>Array.from({length:8},(_,c)=>{
              const isLight=(r+c)%2===0;
              const isSel=sel?.r===r&&sel?.c===c;
              const isLegal=legalMvs.some(([tr,tc])=>tr===r&&tc===c);
              const isLast=lastMove&&((lastMove.fr===r&&lastMove.fc===c)||(lastMove.tr===r&&lastMove.tc===c));
              const cell=board[r][c];
              const isKingCheck=(wCheck&&wKing?.r===r&&wKing?.col===c)||(bCheck&&bKing?.r===r&&bKing?.col===c);

              let bg = isLight?LIGHT:DARK;
              if(isLast) bg=LAST;
              if(isSel) bg=SEL;
              if(isKingCheck) bg=CHECK;

              return(
                <div key={`${r}${c}`}
                  onClick={()=>handleCell(r,c)}
                  style={{
                    width:CS,height:CS,
                    background:bg,
                    display:"flex",alignItems:"center",justifyContent:"center",
                    position:"relative",cursor:"pointer",
                    transition:"background .15s",
                    userSelect:"none",
                  }}>
                  {/* نقطة الحركة المتاحة */}
                  {isLegal&&(
                    cell
                      ?<div style={{position:"absolute",inset:0,border:`4px solid rgba(20,85,30,.55)`,pointerEvents:"none"}}/>
                      :<div style={{width:CS*.34,height:CS*.34,borderRadius:"50%",background:"rgba(20,85,30,.4)",pointerEvents:"none"}}/>
                  )}
                  {/* القطعة */}
                  {cell&&(
                    <div style={{
                      filter:`drop-shadow(0 2px 3px rgba(0,0,0,.5))`,
                      transform:isSel?"scale(1.12)":"scale(1)",
                      transition:"transform .12s",
                      zIndex:1,
                    }}>
                      <PieceSVG piece={cell.p} color={cell.c} size={Math.round(CS*.82)}/>
                    </div>
                  )}
                </div>
              );
            }))}
          </div>
        </div>
        {/* حروف الأعمدة (أسفل) */}
        <div style={{display:"flex",marginTop:2,marginRight:18}}>
          {['a','b','c','d','e','f','g','h'].map(l=>(
            <div key={l} style={{width:CS,textAlign:"center",fontSize:9,color:"rgba(200,180,120,.5)",fontWeight:600,direction:"ltr"}}>{l}</div>
          ))}
        </div>
      </div>

      {/* سجل الحركات */}
      {log.length>0&&(
        <div style={{flexShrink:0,padding:"4px 12px 8px",display:"flex",gap:5,flexWrap:"wrap",justifyContent:"center"}}>
          {log.slice(0,10).map((m,i)=>(
            <div key={i} style={{padding:"2px 8px",borderRadius:8,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.08)",fontSize:10,color:"rgba(200,180,120,.7)",fontFamily:"monospace"}}>{m}</div>
          ))}
        </div>
      )}
    </div>
  );
}

const VC_NAMES   = ["أنت","ناصر","سارة","خالد"];
const VC_EMOJI   = ["🧙","⚔️","🏹","🛡️"];
const VC_COLORS  = [PC[0],PC[1],PC[2],PC[3]];

// ─── صوت نظام (UI feedback) ──────────────────────────────
function sysBeep(freq, dur, vol) {
  try {
    const ctx  = new (window.AudioContext||window.webkitAudioContext)();
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(vol||0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime+(dur||0.15));
    osc.start(); osc.stop(ctx.currentTime+(dur||0.15));
    setTimeout(()=>ctx.close(), (dur||0.15)*1000+100);
  } catch(_) {}
}

function playRing()  { [880,0,880,0,880].forEach((f,i)=>f&&setTimeout(()=>sysBeep(f,.18,.5),i*230)); }
function playJoin()  { [500,700,900].forEach((f,i)=>setTimeout(()=>sysBeep(f,.1,.25),i*90)); }
function playLeave() { [900,700,500].forEach((f,i)=>setTimeout(()=>sysBeep(f,.1,.2), i*90)); }
function playMute()  { sysBeep(440,.08,.3); }


// ══════════════════════════════════════════════════════════
//  🔊 مكتبة أصوات الألعاب — Game SFX Library v2
//  أصوات واقعية 100% بـ Web Audio API
// ══════════════════════════════════════════════════════════

// مشغّل AudioContext مشترك (لا يُنشأ سياق جديد كل مرة)
let _sfxCtx = null;
function getCtxSFX() {
  try {
    if (!_sfxCtx || _sfxCtx.state === "closed") {
      _sfxCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (_sfxCtx.state === "suspended") _sfxCtx.resume();
    return _sfxCtx;
  } catch(_) { return null; }
}

// ── White Noise Buffer (للأصوات الخشخشة) ─────────────────
function makeNoiseBuffer(ctx, duration) {
  const sr  = ctx.sampleRate;
  const len = Math.floor(sr * duration);
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

// ── بناء شبكة صوت بسيطة (osc → filter → gain → out) ─────
function buildChain(ctx, type, freq, filterFreq, filterType) {
  const out  = ctx.createGain();
  const gain = ctx.createGain();
  const filt = ctx.createBiquadFilter();
  filt.type = filterType || "lowpass";
  filt.frequency.value = filterFreq || 800;
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.value = freq;
  osc.connect(filt); filt.connect(gain); gain.connect(out);
  out.connect(ctx.destination);
  return { osc, gain, filt, out };
}

// ── Compressor عام ────────────────────────────────────────
function addComp(ctx, node) {
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -18;
  comp.knee.value      = 6;
  comp.ratio.value     = 8;
  comp.attack.value    = 0.003;
  comp.release.value   = 0.25;
  node.connect(comp); comp.connect(ctx.destination);
  return comp;
}

// ══════════════════════════════════════════════════════════
//  🎲  DICE ROLL — خشخشة نرد بلاستيكي على قماش
// ══════════════════════════════════════════════════════════
function sfxDiceRoll() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.9;
  addComp(ctx, master);

  // 1) نبضات خشخشة: noise bursts تتسارع ثم تتباطأ
  const rollDur = 0.9;
  const hitCount = 14;
  for (let i = 0; i < hitCount; i++) {
    // زمن غير منتظم: يتسارع في المنتصف
    const progress = i / (hitCount - 1);
    const accel = Math.sin(progress * Math.PI); // 0→1→0
    const t = now + progress * rollDur;

    // Noise burst قصير
    const nb  = ctx.createBufferSource();
    nb.buffer = makeNoiseBuffer(ctx, 0.04);
    const nbF = ctx.createBiquadFilter();
    nbF.type = "bandpass";
    nbF.frequency.value = 1200 + Math.random() * 800;
    nbF.Q.value = 3;
    const nbG = ctx.createGain();
    nbG.gain.setValueAtTime(0, t);
    nbG.gain.linearRampToValueAtTime(0.25 + accel * 0.45, t + 0.006);
    nbG.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
    nb.connect(nbF); nbF.connect(nbG); nbG.connect(master);
    nb.start(t); nb.stop(t + 0.05);

    // نقرة صلبة مع كل ضربة
    const impOsc = ctx.createOscillator();
    const impG   = ctx.createGain();
    impOsc.type = "sine";
    impOsc.frequency.setValueAtTime(180 + Math.random() * 120, t);
    impOsc.frequency.exponentialRampToValueAtTime(80, t + 0.04);
    impG.gain.setValueAtTime(0.3 + accel * 0.4, t);
    impG.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
    impOsc.connect(impG); impG.connect(master);
    impOsc.start(t); impOsc.stop(t + 0.05);
  }

  // 2) ضربة نهائية: النرد يستقر
  const finalT = now + rollDur + 0.05;
  const fOsc = ctx.createOscillator();
  const fG   = ctx.createGain();
  fOsc.type = "sine";
  fOsc.frequency.setValueAtTime(220, finalT);
  fOsc.frequency.exponentialRampToValueAtTime(60, finalT + 0.12);
  fG.gain.setValueAtTime(0.7, finalT);
  fG.gain.exponentialRampToValueAtTime(0.001, finalT + 0.18);
  fOsc.connect(fG); fG.connect(master);
  fOsc.start(finalT); fOsc.stop(finalT + 0.2);

  // 3) نقرات استقرار خفيفة (2-3 نقرات)
  [0.0, 0.07, 0.13].forEach((d, i) => {
    const st = finalT + 0.18 + d;
    const sN = ctx.createBufferSource();
    sN.buffer = makeNoiseBuffer(ctx, 0.02);
    const sF = ctx.createBiquadFilter();
    sF.type = "highpass"; sF.frequency.value = 2000;
    const sG = ctx.createGain();
    sG.gain.setValueAtTime(0.08 - i * 0.02, st);
    sG.gain.exponentialRampToValueAtTime(0.001, st + 0.02);
    sN.connect(sF); sF.connect(sG); sG.connect(master);
    sN.start(st); sN.stop(st + 0.025);
  });
}

// ══════════════════════════════════════════════════════════
//  🎱  BILLIARDS — ضربة عصا + اصطدام كرات
// ══════════════════════════════════════════════════════════

// ضربة العصا بالكرة البيضاء
function sfxCueHit(power) {
  const ctx = getCtxSFX(); if (!ctx) return;
  const p   = Math.max(0.15, Math.min(1, power || 0.5));
  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.85;
  addComp(ctx, master);

  // 1) احتكاك الجلد (tip chalk) — عند لحظة التلامس
  const chalknN = ctx.createBufferSource();
  chalknN.buffer = makeNoiseBuffer(ctx, 0.025);
  const chalkF  = ctx.createBiquadFilter();
  chalkF.type = "bandpass"; chalkF.frequency.value = 3500; chalkF.Q.value = 1.5;
  const chalkG  = ctx.createGain();
  chalkG.gain.setValueAtTime(0.18 * p, now);
  chalkG.gain.exponentialRampToValueAtTime(0.001, now + 0.025);
  chalknN.connect(chalkF); chalkF.connect(chalkG); chalkG.connect(master);
  chalknN.start(now); chalknN.stop(now + 0.03);

  // 2) الصوت الرئيسي: "طَق" حاد — ارتطام عصا بكرة راتنج
  const hitOsc = ctx.createOscillator();
  const hitG   = ctx.createGain();
  hitOsc.type = "sine";
  hitOsc.frequency.setValueAtTime(900 + p * 600, now + 0.002);
  hitOsc.frequency.exponentialRampToValueAtTime(200, now + 0.06);
  hitG.gain.setValueAtTime(0, now);
  hitG.gain.linearRampToValueAtTime(0.8 * p, now + 0.003);
  hitG.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
  hitOsc.connect(hitG); hitG.connect(master);
  hitOsc.start(now); hitOsc.stop(now + 0.1);

  // 3) دوي منخفض: الكرة تتحرك على القماش
  const rumbleOsc = ctx.createOscillator();
  const rumbleG   = ctx.createGain();
  rumbleOsc.type = "triangle";
  rumbleOsc.frequency.value = 80;
  rumbleG.gain.setValueAtTime(0.3 * p, now + 0.01);
  rumbleG.gain.exponentialRampToValueAtTime(0.001, now + 0.18 + p * 0.1);
  rumbleOsc.connect(rumbleG); rumbleG.connect(master);
  rumbleOsc.start(now + 0.01); rumbleOsc.stop(now + 0.3);
}

// اصطدام كرة بكرة — "كلينك" رنّان وحاد
function sfxBallCollision(strength) {
  const ctx = getCtxSFX(); if (!ctx) return;
  const s   = Math.max(0.1, Math.min(1, strength || 0.5));
  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.9;
  addComp(ctx, master);

  // تردد الرنين لكرة البلياردو الراتنج: ~2000-4000Hz
  const clackFreqs = [2200, 3100, 4400, 1800];
  clackFreqs.forEach((f, i) => {
    const osc = ctx.createOscillator();
    const g   = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = f * (0.95 + Math.random() * 0.1);
    g.gain.setValueAtTime(0, now);
    g.gain.linearRampToValueAtTime((0.35 - i * 0.06) * s, now + 0.002);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.05 + i * 0.02);
    osc.connect(g); g.connect(master);
    osc.start(now); osc.stop(now + 0.1);
  });

  // Transient حاد في البداية
  const tranN = ctx.createBufferSource();
  tranN.buffer = makeNoiseBuffer(ctx, 0.012);
  const tranF = ctx.createBiquadFilter();
  tranF.type = "highpass"; tranF.frequency.value = 3000;
  const tranG = ctx.createGain();
  tranG.gain.setValueAtTime(0.5 * s, now);
  tranG.gain.exponentialRampToValueAtTime(0.001, now + 0.012);
  tranN.connect(tranF); tranF.connect(tranG); tranG.connect(master);
  tranN.start(now); tranN.stop(now + 0.015);
}

// كرة تدخل الجيب
function sfxBallPocket() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.8;
  addComp(ctx, master);

  // صوت "ثبوت" الكرة في الجيب
  const thudOsc = ctx.createOscillator();
  const thudG   = ctx.createGain();
  thudOsc.type = "sine";
  thudOsc.frequency.setValueAtTime(160, now);
  thudOsc.frequency.exponentialRampToValueAtTime(55, now + 0.15);
  thudG.gain.setValueAtTime(0.7, now);
  thudG.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
  thudOsc.connect(thudG); thudG.connect(master);
  thudOsc.start(now); thudOsc.stop(now + 0.25);

  // رنين معدني خفيف (حافة الجيب)
  const ringOsc = ctx.createOscillator();
  const ringG   = ctx.createGain();
  ringOsc.type = "sine";
  ringOsc.frequency.value = 1200;
  ringG.gain.setValueAtTime(0.15, now + 0.02);
  ringG.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
  ringOsc.connect(ringG); ringG.connect(master);
  ringOsc.start(now + 0.02); ringOsc.stop(now + 0.28);

  // خشخشة شبكة الجيب
  const netN = ctx.createBufferSource();
  netN.buffer = makeNoiseBuffer(ctx, 0.12);
  const netF  = ctx.createBiquadFilter();
  netF.type = "bandpass"; netF.frequency.value = 600; netF.Q.value = 1;
  const netG  = ctx.createGain();
  netG.gain.setValueAtTime(0.18, now + 0.05);
  netG.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
  netN.connect(netF); netF.connect(netG); netG.connect(master);
  netN.start(now + 0.05); netN.stop(now + 0.22);
}

// فاول
function sfxFoul() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.7;
  addComp(ctx, master);
  [0, 0.18, 0.32].forEach((d, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = "sawtooth";
    o.frequency.setValueAtTime(220 - i * 30, now + d);
    o.frequency.exponentialRampToValueAtTime(100 - i * 15, now + d + 0.14);
    g.gain.setValueAtTime(0.45 - i * 0.08, now + d);
    g.gain.exponentialRampToValueAtTime(0.001, now + d + 0.14);
    o.connect(g); g.connect(master);
    o.start(now + d); o.stop(now + d + 0.16);
  });
}

// ══════════════════════════════════════════════════════════
//  🎲  LUDO — تحرك القطعة الخشبية
// ══════════════════════════════════════════════════════════

// "طَق" خشبية — قطعة تنزل في حفرة
function sfxPieceMove() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.75;
  addComp(ctx, master);

  // نقرة خشبية أساسية
  const woodOsc = ctx.createOscillator();
  const woodG   = ctx.createGain();
  woodOsc.type = "sine";
  woodOsc.frequency.setValueAtTime(320, now);
  woodOsc.frequency.exponentialRampToValueAtTime(120, now + 0.07);
  woodG.gain.setValueAtTime(0, now);
  woodG.gain.linearRampToValueAtTime(0.7, now + 0.003);
  woodG.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
  woodOsc.connect(woodG); woodG.connect(master);
  woodOsc.start(now); woodOsc.stop(now + 0.1);

  // طبقة خشبية عليا (صوت الصلابة)
  const topOsc = ctx.createOscillator();
  const topG   = ctx.createGain();
  topOsc.type = "triangle";
  topOsc.frequency.setValueAtTime(800, now);
  topOsc.frequency.exponentialRampToValueAtTime(300, now + 0.04);
  topG.gain.setValueAtTime(0.35, now);
  topG.gain.exponentialRampToValueAtTime(0.001, now + 0.04);
  topOsc.connect(topG); topG.connect(master);
  topOsc.start(now); topOsc.stop(now + 0.05);
}

// أكل قطعة
function sfxPieceCapture() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.8;
  addComp(ctx, master);

  // ضربتان سريعتان
  [0, 0.09].forEach((d, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(380 - i * 80, now + d);
    o.frequency.exponentialRampToValueAtTime(100, now + d + 0.1);
    g.gain.setValueAtTime(0.65 - i * 0.1, now + d);
    g.gain.exponentialRampToValueAtTime(0.001, now + d + 0.1);
    o.connect(g); g.connect(master);
    o.start(now + d); o.stop(now + d + 0.12);
  });
}

// وصول المنزل
function sfxPieceHome() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.7;
  addComp(ctx, master);
  [523, 659, 784, 1047, 1319].forEach((f, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = "sine"; o.frequency.value = f;
    g.gain.setValueAtTime(0.4, now + i * 0.1);
    g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.1 + 0.22);
    o.connect(g); g.connect(master);
    o.start(now + i * 0.1); o.stop(now + i * 0.1 + 0.25);
  });
}

// ══════════════════════════════════════════════════════════
//  ♟  JACKAROO — طَق خشبي مصمت في الحفرة
// ══════════════════════════════════════════════════════════
function sfxJackarooMove() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.8;
  addComp(ctx, master);

  // 1) "طَق" خشبي ثقيل — حجر في حفرة
  const deepOsc = ctx.createOscillator();
  const deepG   = ctx.createGain();
  deepOsc.type = "sine";
  deepOsc.frequency.setValueAtTime(260, now);
  deepOsc.frequency.exponentialRampToValueAtTime(90, now + 0.1);
  deepG.gain.setValueAtTime(0, now);
  deepG.gain.linearRampToValueAtTime(0.85, now + 0.004);
  deepG.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
  deepOsc.connect(deepG); deepG.connect(master);
  deepOsc.start(now); deepOsc.stop(now + 0.14);

  // 2) Transient صلب (الصلابة الخشبية)
  const hardOsc = ctx.createOscillator();
  const hardG   = ctx.createGain();
  hardOsc.type = "triangle";
  hardOsc.frequency.setValueAtTime(1200, now);
  hardOsc.frequency.exponentialRampToValueAtTime(400, now + 0.03);
  hardG.gain.setValueAtTime(0.45, now);
  hardG.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
  hardOsc.connect(hardG); hardG.connect(master);
  hardOsc.start(now); hardOsc.stop(now + 0.04);

  // 3) رنين اللوح الخشبي بعد الضربة
  const resonOsc = ctx.createOscillator();
  const resonG   = ctx.createGain();
  resonOsc.type = "sine";
  resonOsc.frequency.value = 180;
  resonG.gain.setValueAtTime(0.2, now + 0.02);
  resonG.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
  resonOsc.connect(resonG); resonG.connect(master);
  resonOsc.start(now + 0.02); resonOsc.stop(now + 0.3);
}

// سحب الكرت في الجاكارو
function sfxJackarooCard() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.55;
  addComp(ctx, master);

  // خشخشة ورق سريعة
  const cardN = ctx.createBufferSource();
  cardN.buffer = makeNoiseBuffer(ctx, 0.055);
  const cardF = ctx.createBiquadFilter();
  cardF.type = "bandpass"; cardF.frequency.value = 2800; cardF.Q.value = 2;
  const cardG = ctx.createGain();
  cardG.gain.setValueAtTime(0, now);
  cardG.gain.linearRampToValueAtTime(0.45, now + 0.008);
  cardG.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
  cardN.connect(cardF); cardF.connect(cardG); cardG.connect(master);
  cardN.start(now); cardN.stop(now + 0.06);
}

// ══════════════════════════════════════════════════════════
//  🃏  BALOOT — أصوات البطاقات
// ══════════════════════════════════════════════════════════
function sfxCardPlay() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.6;
  addComp(ctx, master);

  // 1) ضربة الكرت على الطاولة
  const tapN = ctx.createBufferSource();
  tapN.buffer = makeNoiseBuffer(ctx, 0.018);
  const tapF  = ctx.createBiquadFilter();
  tapF.type = "bandpass"; tapF.frequency.value = 1800; tapF.Q.value = 2.5;
  const tapG  = ctx.createGain();
  tapG.gain.setValueAtTime(0, now);
  tapG.gain.linearRampToValueAtTime(0.5, now + 0.004);
  tapG.gain.exponentialRampToValueAtTime(0.001, now + 0.025);
  tapN.connect(tapF); tapF.connect(tapG); tapG.connect(master);
  tapN.start(now); tapN.stop(now + 0.03);

  // 2) رنين خفيف
  const ringO = ctx.createOscillator(); const ringG = ctx.createGain();
  ringO.type = "sine"; ringO.frequency.value = 900;
  ringG.gain.setValueAtTime(0.12, now + 0.01);
  ringG.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
  ringO.connect(ringG); ringG.connect(master);
  ringO.start(now + 0.01); ringO.stop(now + 0.07);
}

function sfxTrickWin() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.6;
  addComp(ctx, master);
  [440, 554, 659].forEach((f, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = "sine"; o.frequency.value = f;
    g.gain.setValueAtTime(0.35, now + i * 0.08);
    g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.08 + 0.15);
    o.connect(g); g.connect(master);
    o.start(now + i * 0.08); o.stop(now + i * 0.08 + 0.18);
  });
}

function sfxTrumpSelect() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.65;
  addComp(ctx, master);
  [392, 494, 587, 784].forEach((f, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = "sine"; o.frequency.value = f;
    g.gain.setValueAtTime(0.38, now + i * 0.1);
    g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.1 + 0.22);
    o.connect(g); g.connect(master);
    o.start(now + i * 0.1); o.stop(now + i * 0.1 + 0.25);
  });
}

// ══════════════════════════════════════════════════════════
//  🏆  WIN & GENERAL
// ══════════════════════════════════════════════════════════
function sfxWin() {
  const ctx = getCtxSFX(); if (!ctx) return;
  const now = ctx.currentTime;
  const master = ctx.createGain(); master.gain.value = 0.7;
  addComp(ctx, master);
  [523, 659, 784, 1047, 1319, 1568].forEach((f, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = "sine"; o.frequency.value = f;
    g.gain.setValueAtTime(0.45, now + i * 0.11);
    g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + (i===5?0.5:0.25));
    o.connect(g); g.connect(master);
    o.start(now + i * 0.11); o.stop(now + i * 0.11 + 0.55);
  });
}



// ─── تحليل مستوى الميكروفون (VU Meter) ──────────────────
function createVUMeter(stream, onLevel) {
  try {
    const ctx      = new (window.AudioContext||window.webkitAudioContext)();
    const src      = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize          = 256;
    analyser.smoothingTimeConstant = 0.8;
    src.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    let active = true;
    const tick = () => {
      if (!active) return;
      analyser.getByteFrequencyData(data);
      const avg = data.reduce((s,v)=>s+v,0)/data.length;
      onLevel(avg);
      requestAnimationFrame(tick);
    };
    tick();
    return { stop(){ active=false; ctx.close(); } };
  } catch(_) { return { stop(){} }; }
}

// ─── WaveBar مكوّن موجة الصوت ─────────────────────────────
function WaveBar({level, color, height}) {
  const bars = 8;
  return (
    <div style={{display:"flex",alignItems:"center",gap:2,height:height||20}}>
      {Array.from({length:bars},(_,i)=>{
        const active = level > (i/bars)*100;
        const h = Math.max(3, ((i%2===0?0.6:1)*((i+1)/bars)*( height||20)));
        return (
          <div key={i} style={{
            width:3, height:`${h}px`,
            borderRadius:2,
            background: active ? color : "rgba(255,255,255,.12)",
            transition:"all .1s",
            boxShadow: active ? `0 0 4px ${color}88` : "none",
          }}/>
        );
      })}
    </div>
  );
}

// ─── الكمبوننت الرئيسي ────────────────────────────────────
function VoiceChat() {
  // حالة الاتصال
  const [open,       setOpen]       = useState(false);
  const [inCall,     setInCall]     = useState(false);
  const [ringing,    setRinging]    = useState(false);
  const [micAllowed, setMicAllowed] = useState(null);

  // ── كود الغرفة ────────────────────────────────────────────
  const [codeView,   setCodeView]   = useState(false);  // عرض شاشة الكود
  const [codeMode,   setCodeMode]   = useState("join"); // "join" | "create"
  const [roomCode,   setRoomCode]   = useState("");     // الكود المدخل
  const [myCode,     setMyCode]     = useState("");     // الكود الخاص بي
  const [codeErr,    setCodeErr]    = useState("");     // رسالة خطأ
  const [codeShake,  setCodeShake]  = useState(false);

  // حالة الصوت
  const [muted,    setMuted]    = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [myLevel,  setMyLevel]  = useState(0);
  const [vol,      setVol]      = useState(85);

  const [peers, setPeers] = useState([
    {id:1,name:"ناصر",emoji:"⚔️",color:PC[1],level:0,muted:false,connected:false},
    {id:2,name:"سارة",emoji:"🏹",color:PC[2],level:0,muted:false,connected:false},
    {id:3,name:"خالد",emoji:"🛡️",color:PC[3],level:0,muted:false,connected:false},
  ]);
  const [callSecs, setCallSecs] = useState(0);

  const streamRef = useRef(null);
  const vuRef     = useRef(null);
  const timerRef  = useRef(null);
  const simRef    = useRef(null);
  const codeRefs  = useRef([]);

  const iAmSpeaking = !muted && myLevel > 14;
  const fmtTime = s => `${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;

  // ── توليد كود عشوائي 6 أرقام ─────────────────────────────
  const genCode = () => {
    const c = String(Math.floor(100000 + Math.random()*900000));
    setMyCode(c);
    return c;
  };

  // ── معالجة إدخال الكود ────────────────────────────────────
  const handleCodeInput = (val, idx) => {
    const digit = val.replace(/\D/g,"").slice(-1);
    const arr   = roomCode.split("");
    while (arr.length < 6) arr.push("");
    arr[idx] = digit;
    const newCode = arr.join("").slice(0,6);
    setRoomCode(newCode);
    setCodeErr("");
    if (digit && idx < 5) codeRefs.current[idx+1]?.focus();
    if (!digit && idx > 0) codeRefs.current[idx-1]?.focus();
  };

  const handleCodeKey = (e, idx) => {
    if (e.key === "Backspace") {
      const arr = roomCode.split("");
      while (arr.length < 6) arr.push("");
      if (!arr[idx] && idx > 0) {
        arr[idx-1] = "";
        setRoomCode(arr.join("").slice(0,6));
        codeRefs.current[idx-1]?.focus();
      } else {
        arr[idx] = "";
        setRoomCode(arr.join("").slice(0,6));
      }
    }
  };

  // ── الانضمام بالكود ───────────────────────────────────────
  const joinByCode = async () => {
    const c = roomCode.replace(/\D/g,"");
    if (c.length < 6) {
      setCodeErr("أدخل الكود المكون من 6 أرقام");
      setCodeShake(true); setTimeout(()=>setCodeShake(false),500);
      return;
    }
    // في التطبيق الحقيقي: التحقق من الكود عبر سيرفر
    // هنا: أي كود صحيح الطول يقبل (محاكاة)
    setCodeErr(""); setCodeView(false);
    await startCall();
  };

  // ── إنشاء غرفة بكود ──────────────────────────────────────
  const createRoom = async () => {
    const c = genCode();
    setCodeView(false);
    await startCall();
    // عرض الكود بعد بدء المكالمة
    setTimeout(()=>setOpen(true), 300);
  };

  // ── طلب الميكروفون ────────────────────────────────────────
  const requestMic = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio:{ echoCancellation:true, noiseSuppression:true, autoGainControl:true, sampleRate:48000, channelCount:1 },
        video: false,
      });
      streamRef.current = stream;
      setMicAllowed(true);
      vuRef.current = createVUMeter(stream, lvl => setMyLevel(Math.round(lvl)));
      return stream;
    } catch(err) {
      setMicAllowed(false);
      return null;
    }
  };

  // ── بدء المكالمة ──────────────────────────────────────────
  const startCall = async () => {
    setRinging(true);
    playRing();

    const stream = await requestMic();

    setTimeout(() => {
      setRinging(false);
      setInCall(true);
      playJoin();

      // انضمام الأصدقاء تباعاً (محاكاة)
      [0,800,1600].forEach((delay, i) => {
        setTimeout(() => {
          sysBeep(600+i*100, .1, .2);
          setPeers(prev => prev.map((p,pi) =>
            pi===i ? {...p, connected:true} : p
          ));
        }, delay);
      });

      // مؤقت المكالمة
      timerRef.current = setInterval(() => setCallSecs(s=>s+1), 1000);

      // محاكاة مستوى صوت الأصدقاء (يتكلمون فعلاً)
      simRef.current = setInterval(() => {
        setPeers(prev => prev.map(p => {
          if (!p.connected || p.muted) return {...p, level:0};
          // نمط صوت واقعي: صمت ثم كلام
          const speaking = Math.random() < 0.28;
          if (speaking) {
            const lvl = 25 + Math.random()*65;
            return {...p, level: Math.round(lvl)};
          }
          return {...p, level: Math.max(0, p.level - 15)};
        }));
      }, 150);

    }, 2000);
  };

  // ── إنهاء المكالمة ────────────────────────────────────────
  const endCall = () => {
    // إيقاف الميكروفون
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    vuRef.current?.stop();
    vuRef.current = null;

    clearInterval(timerRef.current);
    clearInterval(simRef.current);

    playLeave();
    setInCall(false); setRinging(false);
    setMuted(false); setDeafened(false);
    setMyLevel(0); setCallSecs(0);
    setPeers(prev => prev.map(p => ({...p, connected:false, level:0})));
    sysBeep(300, .2, .3);
  };

  // ── كتم الميكروفون ────────────────────────────────────────
  const toggleMute = () => {
    playMute();
    const nm = !muted;
    setMuted(nm);
    // كتم المسار فعلياً
    streamRef.current?.getAudioTracks().forEach(t => { t.enabled = !nm; });
    if (nm) setMyLevel(0);
  };

  // ── كتم السماعة ───────────────────────────────────────────
  const toggleDeafen = () => {
    playMute();
    setDeafened(d => !d);
  };

  // ── تنظيف عند الخروج ─────────────────────────────────────
  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach(t=>t.stop());
      vuRef.current?.stop();
      clearInterval(timerRef.current);
      clearInterval(simRef.current);
    };
  }, []);

  // ── هل أي شخص يتكلم؟ ─────────────────────────────────────
  const activeSpeakers = peers.filter(p => p.connected && p.level > 15);
  const connectedCount = peers.filter(p => p.connected).length + 1; // +1 أنت

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  UI
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  // ── الزر العائم ──────────────────────────────────────────
  const floatColor = inCall ? "#22c55e" : ringing ? "#f59e0b" : "#7c3aed";
  const floatEmoji = inCall ? "🎙️" : ringing ? "📳" : "🎧";

  return (
    <>
      {/* ══ شاشة إدخال كود الغرفة ════════════════════════════ */}
      {codeView && (
        <>
          {/* طبقة خافتة */}
          <div onClick={()=>setCodeView(false)} style={{
            position:"fixed",inset:0,zIndex:1100,
            background:"rgba(0,0,0,.65)",backdropFilter:"blur(8px)",
          }}/>

          {/* الـ Sheet */}
          <div style={{
            position:"fixed",bottom:0,left:0,right:0,zIndex:1110,
            background:"linear-gradient(160deg,rgba(14,7,36,.99),rgba(6,2,20,.99))",
            borderRadius:"28px 28px 0 0",
            border:"1px solid rgba(124,58,237,.4)",
            borderBottom:"none",
            boxShadow:"0 -16px 60px rgba(0,0,0,.85)",
            fontFamily:"'Cairo',sans-serif",direction:"rtl",
            animation:"slideUp .3s cubic-bezier(.34,1.2,.64,1) both",
            paddingBottom:"env(safe-area-inset-bottom,20px)",
          }}>
            {/* مقبض */}
            <div style={{display:"flex",justifyContent:"center",padding:"12px 0 6px"}}>
              <div style={{width:44,height:4,borderRadius:2,background:"rgba(255,255,255,.2)"}}/>
            </div>

            {/* Tabs: انضم / أنشئ */}
            <div style={{display:"flex",margin:"0 16px 20px",background:"rgba(255,255,255,.06)",borderRadius:16,padding:4,gap:4}}>
              {[["join","🔑 انضم بكود"],["create","✨ أنشئ غرفة"]].map(([m,l])=>(
                <button key={m} onClick={()=>{setCodeMode(m);setCodeErr("");setRoomCode("");}}
                  style={{
                    flex:1,padding:"10px",borderRadius:13,border:"none",
                    background:codeMode===m?"linear-gradient(135deg,rgba(124,58,237,.6),rgba(124,58,237,.3))":"transparent",
                    color:codeMode===m?"#e0d0ff":"rgba(200,180,255,.45)",
                    cursor:"pointer",fontFamily:"inherit",fontWeight:800,fontSize:13,
                    boxShadow:codeMode===m?"0 2px 14px rgba(124,58,237,.3)":"none",
                    transition:"all .22s",
                  }}>{l}</button>
              ))}
            </div>

            <div style={{padding:"0 20px 20px"}}>
              {codeMode === "join" ? (
                <>
                  <div style={{textAlign:"center",marginBottom:18}}>
                    <div style={{fontSize:44,marginBottom:8}}>🔑</div>
                    <div style={{fontSize:17,fontWeight:900,color:"#fff",marginBottom:4}}>أدخل كود الغرفة</div>
                    <div style={{fontSize:11,color:"rgba(200,180,255,.5)"}}>اطلب الكود من صاحب الغرفة</div>
                  </div>

                  {/* مربعات الكود */}
                  <div style={{
                    display:"flex",gap:8,justifyContent:"center",marginBottom:10,
                    direction:"ltr",
                    animation:codeShake?"shake .4s":"none",
                  }}>
                    {Array.from({length:6},(_,i)=>{
                      const digit = (roomCode.replace(/\D/g,"") || "")[i] || "";
                      return(
                        <input
                          key={i}
                          ref={el=>codeRefs.current[i]=el}
                          type="tel" inputMode="numeric" pattern="[0-9]*"
                          maxLength={1} value={digit}
                          onChange={e=>handleCodeInput(e.target.value,i)}
                          onKeyDown={e=>handleCodeKey(e,i)}
                          onFocus={e=>e.target.select()}
                          style={{
                            width:44,height:56,textAlign:"center",
                            fontSize:24,fontWeight:900,color:"#fff",
                            background:digit
                              ?"linear-gradient(145deg,rgba(124,58,237,.35),rgba(124,58,237,.18))"
                              :"rgba(255,255,255,.07)",
                            border:`2.5px solid ${digit?"rgba(124,58,237,.9)":"rgba(255,255,255,.15)"}`,
                            borderRadius:14,outline:"none",
                            fontFamily:"monospace",
                            boxShadow:digit?"0 0 16px rgba(124,58,237,.4)":"none",
                            transition:"all .18s cubic-bezier(.34,1.2,.64,1)",
                            transform:digit?"scale(1.06)":"scale(1)",
                            caretColor:"#7c3aed",
                          }}/>
                      );
                    })}
                  </div>

                  {/* شريط تقدم */}
                  <div style={{height:3,background:"rgba(255,255,255,.07)",borderRadius:2,marginBottom:12,overflow:"hidden"}}>
                    <div style={{
                      height:"100%",
                      width:`${(roomCode.replace(/\D/g,"").length/6)*100}%`,
                      background:"linear-gradient(90deg,#7c3aed,#a855f7)",
                      borderRadius:2,transition:"width .15s ease",
                    }}/>
                  </div>

                  {codeErr && (
                    <div style={{
                      textAlign:"center",fontSize:11,color:"#f87171",
                      marginBottom:12,padding:"7px 12px",
                      background:"rgba(239,68,68,.12)",borderRadius:10,
                      border:"1px solid rgba(239,68,68,.3)",
                      animation:"shake .3s both",
                    }}>{codeErr}</div>
                  )}

                  <button onClick={joinByCode}
                    disabled={roomCode.replace(/\D/g,"").length < 6}
                    style={{
                      width:"100%",padding:"14px",borderRadius:18,border:"none",
                      background:roomCode.replace(/\D/g,"").length===6
                        ?"linear-gradient(135deg,#7c3aed,#4c1d95)"
                        :"rgba(124,58,237,.2)",
                      color:roomCode.replace(/\D/g,"").length===6?"#fff":"rgba(200,180,255,.4)",
                      cursor:roomCode.replace(/\D/g,"").length===6?"pointer":"default",
                      fontFamily:"inherit",fontWeight:900,fontSize:16,
                      boxShadow:roomCode.replace(/\D/g,"").length===6?"0 0 22px rgba(124,58,237,.5)":"none",
                      transition:"all .25s",
                    }}>
                    🎙️ دخول الغرفة
                  </button>
                </>
              ) : (
                <>
                  <div style={{textAlign:"center",marginBottom:20}}>
                    <div style={{fontSize:44,marginBottom:8}}>✨</div>
                    <div style={{fontSize:17,fontWeight:900,color:"#fff",marginBottom:4}}>إنشاء غرفة صوتية</div>
                    <div style={{fontSize:11,color:"rgba(200,180,255,.5)"}}>سيتم إنشاء كود مشاركة فريد</div>
                  </div>

                  {myCode && (
                    <div style={{
                      textAlign:"center",marginBottom:20,padding:"18px",
                      background:"linear-gradient(135deg,rgba(124,58,237,.25),rgba(124,58,237,.1))",
                      borderRadius:20,border:"2px solid rgba(124,58,237,.5)",
                      boxShadow:"0 0 30px rgba(124,58,237,.2)",
                    }}>
                      <div style={{fontSize:11,color:"rgba(200,180,255,.6)",marginBottom:8}}>كود الغرفة</div>
                      <div style={{
                        fontSize:40,fontWeight:900,letterSpacing:10,color:"#fff",
                        fontFamily:"monospace",
                        textShadow:"0 0 24px rgba(200,160,255,.6)",
                      }}>{myCode}</div>
                      <div style={{fontSize:10,color:"rgba(200,180,255,.45)",marginTop:8}}>
                        شاركه مع أصدقائك للانضمام 🔗
                      </div>
                      <button
                        onClick={()=>{
                          try{navigator.clipboard.writeText(myCode);}catch(_){}
                        }}
                        style={{
                          marginTop:12,padding:"7px 20px",borderRadius:12,border:"1px solid rgba(124,58,237,.5)",
                          background:"rgba(124,58,237,.2)",color:"#c4a0ff",
                          cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12,
                        }}>📋 نسخ الكود</button>
                    </div>
                  )}

                  <button onClick={createRoom} style={{
                    width:"100%",padding:"14px",borderRadius:18,border:"none",
                    background:"linear-gradient(135deg,#22c55e,#16a34a)",
                    color:"#fff",cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:16,
                    boxShadow:"0 0 22px rgba(34,197,94,.45)",
                    transition:"all .25s",
                  }}>
                    🚀 {myCode ? "إعادة إنشاء غرفة جديدة" : "إنشاء الغرفة والبدء"}
                  </button>
                </>
              )}

              {micAllowed===false && (
                <div style={{
                  marginTop:12,padding:"9px 12px",borderRadius:12,
                  background:"rgba(239,68,68,.12)",border:"1px solid rgba(239,68,68,.25)",
                  fontSize:10,color:"#f87171",textAlign:"center",
                }}>⚠️ الميكروفون محجوب — افتح إعدادات المتصفح للسماح</div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ══ شريط الصوت الثابت أسفل الشاشة ══════════════════ */}
      <div style={{
        position:"fixed", bottom:0, left:0, right:0, zIndex:900,
        paddingBottom:"env(safe-area-inset-bottom,8px)",
        pointerEvents:"none",
      }}>
        <div style={{
          margin:"0 10px 8px",
          padding:"8px 10px",
          borderRadius:20,
          background: inCall
            ? "linear-gradient(135deg,rgba(10,35,16,.97),rgba(5,18,10,.98))"
            : "linear-gradient(135deg,rgba(14,8,38,.97),rgba(6,3,20,.98))",
          border:`1.5px solid ${inCall?"rgba(34,197,94,.4)":"rgba(124,58,237,.3)"}`,
          backdropFilter:"blur(20px)",
          boxShadow:`0 -2px 28px rgba(0,0,0,.55), 0 0 0 1px ${inCall?"rgba(34,197,94,.1)":"rgba(124,58,237,.08)"}`,
          display:"flex", alignItems:"center", gap:8,
          pointerEvents:"all",
          direction:"rtl",
          fontFamily:"'Cairo',sans-serif",
        }}>
          {/* ── الجانب الأيسر: حالة المكالمة ── */}
          <div style={{display:"flex",alignItems:"center",gap:8,flex:1,minWidth:0}}>
            {inCall ? (
              <>
                {/* أيقونة */}
                <div style={{
                  width:34, height:34, borderRadius:"50%", flexShrink:0,
                  background:"rgba(34,197,94,.2)", border:"1.5px solid rgba(34,197,94,.5)",
                  display:"flex", alignItems:"center", justifyContent:"center",
                  position:"relative",
                }}>
                  <span style={{fontSize:16}}>🎙️</span>
                  {iAmSpeaking && (
                    <div style={{position:"absolute",inset:-4,borderRadius:"50%",border:"2px solid #22c55e",animation:"pulse .5s infinite"}}/>
                  )}
                </div>
                {/* أفاتارات */}
                <div style={{display:"flex",alignItems:"center"}}>
                  {[{emoji:"🧙",col:PC[0]},...peers.filter(p=>p.connected).map(p=>({emoji:p.emoji,col:p.color}))].map((p,i)=>(
                    <div key={i} style={{
                      width:22,height:22,borderRadius:"50%",
                      background:`radial-gradient(circle at 35% 35%,${p.col}55,${p.col}22)`,
                      border:`1.5px solid ${p.col}88`,
                      display:"flex",alignItems:"center",justifyContent:"center",
                      fontSize:11, marginLeft:i>0?-5:0,
                      boxShadow:"0 0 0 1px rgba(0,0,0,.5)",
                    }}>{p.emoji}</div>
                  ))}
                </div>
                {/* مؤقت + موجة */}
                <div style={{minWidth:0}}>
                  <div style={{display:"flex",alignItems:"center",gap:5}}>
                    <div style={{width:5,height:5,borderRadius:"50%",background:"#22c55e",animation:"pulse 1.5s infinite",flexShrink:0}}/>
                    <span style={{fontSize:11,fontWeight:800,color:"#22c55e"}}>{fmtTime(callSecs)}</span>
                    {!muted && <WaveBar level={myLevel} color="#22c55e" height={12}/>}
                    {muted && <span style={{fontSize:9,color:"#ef4444"}}>🔇</span>}
                  </div>
                  <div style={{fontSize:9,color:"rgba(200,255,200,.4)"}}>{connectedCount} متصلون</div>
                </div>
              </>
            ) : ringing ? (
              <>
                <div style={{width:34,height:34,borderRadius:"50%",background:"rgba(245,158,11,.2)",border:"1.5px solid rgba(245,158,11,.5)",display:"flex",alignItems:"center",justifyContent:"center",animation:"pulse .5s infinite",flexShrink:0}}>
                  <span style={{fontSize:16}}>📳</span>
                </div>
                <span style={{fontSize:12,fontWeight:800,color:"#f59e0b"}}>جاري الاتصال…</span>
              </>
            ) : (
              <>
                <div style={{width:34,height:34,borderRadius:"50%",background:"rgba(124,58,237,.18)",border:"1.5px solid rgba(124,58,237,.35)",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                  <span style={{fontSize:16}}>🎧</span>
                </div>
                <div>
                  <div style={{fontSize:11,fontWeight:800,color:"rgba(200,180,255,.7)"}}>غرفة الصوت</div>
                  <div style={{fontSize:9,color:"rgba(200,180,255,.3)"}}>العب واسمع أصدقاءك</div>
                </div>
              </>
            )}
          </div>

          {/* ── الجانب الأيمن: أزرار ── */}
          <div style={{display:"flex",gap:6,flexShrink:0}}>
            {inCall ? (
              <>
                <button onClick={toggleMute} style={{
                  width:36,height:36,borderRadius:12,border:"none",
                  background:muted?"rgba(239,68,68,.28)":"rgba(34,197,94,.18)",
                  color:muted?"#ef4444":"#22c55e",
                  cursor:"pointer",fontSize:17,display:"flex",alignItems:"center",justifyContent:"center",
                  boxShadow:muted?"0 0 10px rgba(239,68,68,.3)":"none",transition:"all .2s",
                }}>{muted?"🔇":"🎤"}</button>

                <button onClick={()=>setOpen(o=>!o)} style={{
                  width:36,height:36,borderRadius:12,border:"none",
                  background:open?"rgba(124,58,237,.4)":"rgba(124,58,237,.18)",
                  color:"#c4a0ff",cursor:"pointer",fontSize:16,
                  display:"flex",alignItems:"center",justifyContent:"center",
                  transition:"all .2s",
                }}>⚙️</button>

                <button onClick={endCall} style={{
                  width:36,height:36,borderRadius:12,border:"none",
                  background:"rgba(239,68,68,.28)",color:"#ef4444",
                  cursor:"pointer",fontSize:17,display:"flex",alignItems:"center",justifyContent:"center",
                  boxShadow:"0 0 12px rgba(239,68,68,.3)",
                }}>📵</button>
              </>
            ) : (
              <button onClick={()=>{setCodeView(true);setCodeMode("join");setRoomCode("");setCodeErr("");}} disabled={ringing} style={{
                padding:"8px 18px",borderRadius:14,border:"none",
                background:"linear-gradient(135deg,rgba(34,197,94,.35),rgba(22,163,74,.2))",
                color:"#22c55e",cursor:ringing?"default":"pointer",
                fontFamily:"inherit",fontWeight:900,fontSize:12,
                boxShadow:"0 0 14px rgba(34,197,94,.2)",transition:"all .25s",
                whiteSpace:"nowrap",
              }}>🔑 كود</button>
            )}
          </div>
        </div>
      </div>

      {/* ══ Sheet تفاصيل — يطلع من الأسفل فوق الشريط ══════════ */}
      {open && inCall && (
        <>
          <div onClick={()=>setOpen(false)} style={{
            position:"fixed",inset:0,zIndex:950,
            background:"rgba(0,0,0,.5)",backdropFilter:"blur(4px)",
          }}/>
          <div style={{
            position:"fixed",bottom:0,left:0,right:0,zIndex:960,
            background:"linear-gradient(160deg,rgba(12,6,32,.99),rgba(5,2,16,.99))",
            borderRadius:"24px 24px 0 0",
            border:"1px solid rgba(124,58,237,.3)",borderBottom:"none",
            boxShadow:"0 -12px 60px rgba(0,0,0,.8)",
            fontFamily:"'Cairo',sans-serif",direction:"rtl",
            animation:"slideUp .28s cubic-bezier(.34,1.2,.64,1) both",
            paddingBottom:"env(safe-area-inset-bottom,12px)",
            maxHeight:"72vh",overflowY:"auto",
          }}>
            {/* مقبض */}
            <div style={{display:"flex",justifyContent:"center",padding:"10px 0 4px"}}>
              <div style={{width:40,height:4,borderRadius:2,background:"rgba(255,255,255,.2)"}}/>
            </div>
            {/* رأس */}
            <div style={{padding:"6px 18px 10px",display:"flex",alignItems:"center",gap:10}}>
              <div style={{flex:1}}>
                <div style={{fontSize:16,fontWeight:900,color:"#e0d0ff"}}>مكالمة نشطة 🎙️</div>
                <div style={{fontSize:11,color:"#22c55e",fontWeight:700,display:"flex",alignItems:"center",gap:5}}>
                  <div style={{width:6,height:6,borderRadius:"50%",background:"#22c55e",animation:"pulse 1.5s infinite"}}/>
                  {fmtTime(callSecs)} · {connectedCount} متصلون
                </div>
                {/* عرض كود الغرفة */}
                {myCode && (
                  <div style={{
                    display:"flex",alignItems:"center",gap:6,marginTop:5,
                    padding:"5px 10px",borderRadius:10,
                    background:"rgba(124,58,237,.2)",border:"1px solid rgba(124,58,237,.35)",
                    width:"fit-content",
                  }}>
                    <span style={{fontSize:10,color:"rgba(200,180,255,.6)"}}>كود الغرفة:</span>
                    <span style={{fontSize:13,fontWeight:900,color:"#c4a0ff",letterSpacing:3,fontFamily:"monospace"}}>{myCode}</span>
                    <button
                      onClick={()=>{try{navigator.clipboard.writeText(myCode);}catch(_){}}}
                      style={{background:"transparent",border:"none",color:"rgba(200,180,255,.5)",cursor:"pointer",fontSize:12,padding:0}}>📋</button>
                  </div>
                )}
              </div>
              <button onClick={()=>setOpen(false)} style={{background:"transparent",border:"none",color:"rgba(200,180,255,.5)",cursor:"pointer",fontSize:20,padding:4}}>✕</button>
            </div>

            {/* أنت */}
            <div style={{margin:"0 14px 8px",padding:"10px 12px",borderRadius:16,background:iAmSpeaking?`${PC[0]}18`:"rgba(255,255,255,.04)",border:`1.5px solid ${iAmSpeaking?PC[0]+"55":"rgba(255,255,255,.08)"}`,display:"flex",alignItems:"center",gap:10,transition:"all .15s"}}>
              <div style={{position:"relative",flexShrink:0}}>
                {iAmSpeaking&&<div style={{position:"absolute",inset:-5,borderRadius:"50%",border:`2px solid ${PC[0]}`,animation:"pulse .5s infinite"}}/>}
                <div style={{width:40,height:40,borderRadius:"50%",background:`radial-gradient(circle at 35% 35%,${PC[0]}40,${PC[0]}15)`,border:`2px solid ${PC[0]}66`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22}}>🧙</div>
              </div>
              <div style={{flex:1}}>
                <div style={{fontSize:13,fontWeight:800,color:"#fff"}}>أنت {muted&&"🔇"}</div>
                {!muted?<WaveBar level={myLevel} color={PC[0]} height={14}/>:<div style={{fontSize:9,color:"#ef4444"}}>الميكروفون مكتوم</div>}
              </div>
              {!muted&&<div style={{width:30,height:30,borderRadius:"50%",background:`conic-gradient(${PC[0]} ${myLevel*3.6}deg,rgba(255,255,255,.08) 0)`,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}><div style={{width:22,height:22,borderRadius:"50%",background:"rgba(12,6,32,.95)"}}/></div>}
            </div>

            {/* الأصدقاء */}
            <div style={{padding:"0 14px 10px",display:"flex",flexDirection:"column",gap:7}}>
              {peers.map(p=>{
                const isSpk=p.level>15&&!p.muted&&!deafened;
                return(
                  <div key={p.id} style={{padding:"9px 12px",borderRadius:14,background:isSpk?`${p.color}18`:"rgba(255,255,255,.03)",border:`1.5px solid ${isSpk?p.color+"55":p.connected?"rgba(255,255,255,.07)":"rgba(255,255,255,.03)"}`,display:"flex",alignItems:"center",gap:9,opacity:p.connected?1:.35,transition:"all .2s"}}>
                    <div style={{position:"relative",flexShrink:0}}>
                      {isSpk&&<div style={{position:"absolute",inset:-5,borderRadius:"50%",border:`2px solid ${p.color}`,animation:"pulse .5s infinite"}}/>}
                      <div style={{width:36,height:36,borderRadius:"50%",background:`radial-gradient(circle at 35% 35%,${p.color}35,${p.color}12)`,border:`2px solid ${p.connected?p.color+"55":"rgba(255,255,255,.1)"}`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:19}}>{p.emoji}</div>
                    </div>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontSize:12,fontWeight:800,color:isSpk?"#fff":p.connected?"rgba(255,255,255,.75)":"rgba(255,255,255,.3)"}}>{p.name}</div>
                      {p.connected&&!p.muted&&!deafened?<WaveBar level={p.level} color={p.color} height={12}/>:<div style={{fontSize:9,color:!p.connected?"rgba(255,255,255,.2)":p.muted?"#ef4444":"rgba(255,255,255,.3)"}}>{!p.connected?"⏳ جاري الانضمام…":p.muted?"🔇 صامت":isSpk?"🔊 يتكلم":"🎤 ينتظر"}</div>}
                    </div>
                    <span style={{fontSize:16,opacity:.7}}>{!p.connected?"⏳":p.muted?"🔇":isSpk?"🔊":"🎤"}</span>
                  </div>
                );
              })}
            </div>

            {/* أزرار التحكم */}
            <div style={{padding:"0 14px 14px",display:"flex",gap:8}}>
              <button onClick={toggleMute} style={{flex:1,padding:"12px",borderRadius:16,border:"none",background:muted?"rgba(239,68,68,.22)":iAmSpeaking?"rgba(34,197,94,.3)":"rgba(124,58,237,.2)",color:muted?"#ef4444":iAmSpeaking?"#22c55e":"#c4a0ff",cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:13,boxShadow:iAmSpeaking?"0 0 18px rgba(34,197,94,.4)":"none",transition:"all .15s"}}>{muted?"🔇 مكتوم":iAmSpeaking?"🔊 يتكلم":"🎤 ميكروفون"}</button>
              <button onClick={toggleDeafen} style={{width:48,padding:"12px",borderRadius:16,border:"none",background:deafened?"rgba(239,68,68,.22)":"rgba(255,255,255,.06)",color:deafened?"#ef4444":"rgba(255,255,255,.6)",cursor:"pointer",fontSize:18}}>{deafened?"🔕":"🔉"}</button>
              <div style={{flex:1,display:"flex",alignItems:"center",gap:6,background:"rgba(255,255,255,.05)",borderRadius:16,padding:"0 12px"}}>
                <span style={{fontSize:14}}>🔊</span>
                <input type="range" min={0} max={100} value={vol} onChange={e=>setVol(+e.target.value)} style={{flex:1,accentColor:"#7c3aed",height:3,cursor:"pointer"}}/>
              </div>
              <button onClick={endCall} style={{width:48,padding:"12px",borderRadius:16,border:"none",background:"rgba(239,68,68,.28)",color:"#ef4444",cursor:"pointer",fontSize:18,boxShadow:"0 0 14px rgba(239,68,68,.3)"}}>📵</button>
            </div>
          </div>
        </>
      )}

      {/* ══ Sheet للانضمام (قبل المكالمة) ═══════════════════════ */}
      {open && !inCall && (
        <>
          <div onClick={()=>setOpen(false)} style={{position:"fixed",inset:0,zIndex:950,background:"rgba(0,0,0,.5)",backdropFilter:"blur(4px)"}}/>
          <div style={{position:"fixed",bottom:0,left:0,right:0,zIndex:960,background:"linear-gradient(160deg,rgba(12,6,32,.99),rgba(5,2,16,.99))",borderRadius:"24px 24px 0 0",border:"1px solid rgba(124,58,237,.3)",borderBottom:"none",boxShadow:"0 -12px 60px rgba(0,0,0,.8)",fontFamily:"'Cairo',sans-serif",direction:"rtl",animation:"slideUp .28s cubic-bezier(.34,1.2,.64,1) both",paddingBottom:"env(safe-area-inset-bottom,16px)"}}>
            <div style={{display:"flex",justifyContent:"center",padding:"10px 0 4px"}}>
              <div style={{width:40,height:4,borderRadius:2,background:"rgba(255,255,255,.2)"}}/>
            </div>
            <div style={{padding:"8px 18px 14px",display:"flex",alignItems:"center",gap:10}}>
              <div style={{flex:1}}>
                <div style={{fontSize:16,fontWeight:900,color:"#e0d0ff"}}>غرفة الصوت 🎧</div>
                <div style={{fontSize:11,color:"rgba(200,180,255,.45)"}}>العب وأسمع أصدقاءك بنفس الوقت</div>
              </div>
              <button onClick={()=>setOpen(false)} style={{background:"transparent",border:"none",color:"rgba(200,180,255,.5)",cursor:"pointer",fontSize:20,padding:4}}>✕</button>
            </div>
            {/* قائمة الأصدقاء المنتظرين */}
            <div style={{padding:"0 14px 14px",display:"flex",flexDirection:"column",gap:8}}>
              {[{name:"أنت",emoji:"🧙",col:PC[0],sub:"اضغط للاتصال"},...peers.map(p=>({name:p.name,emoji:p.emoji,col:p.color,sub:"في الانتظار"}))].map((p,i)=>(
                <div key={i} style={{display:"flex",alignItems:"center",gap:10,padding:"8px 10px",borderRadius:14,background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.07)"}}>
                  <div style={{width:38,height:38,borderRadius:"50%",background:`radial-gradient(circle at 35% 35%,${p.col}40,${p.col}15)`,border:`2px solid ${p.col}55`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:20,flexShrink:0}}>{p.emoji}</div>
                  <div style={{flex:1}}>
                    <div style={{fontSize:12,fontWeight:800,color:"rgba(255,255,255,.8)"}}>{p.name}</div>
                    <div style={{fontSize:9,color:"rgba(200,180,255,.4)"}}>{p.sub}</div>
                  </div>
                  <div style={{fontSize:14,opacity:.5}}>⏳</div>
                </div>
              ))}
            </div>
            <div style={{padding:"0 14px 14px"}}>
              <button onClick={()=>{setOpen(false);setCodeView(true);setCodeMode("join");setRoomCode("");setCodeErr("");}} disabled={ringing} style={{width:"100%",padding:"14px",borderRadius:18,border:"none",background:ringing?"rgba(245,158,11,.2)":"linear-gradient(135deg,rgba(34,197,94,.4),rgba(22,163,74,.25))",color:ringing?"#f59e0b":"#22c55e",cursor:ringing?"default":"pointer",fontFamily:"inherit",fontWeight:900,fontSize:16,boxShadow:"0 0 20px rgba(34,197,94,.25)",transition:"all .25s"}}>
                {ringing?"📳 جاري الاتصال…":"🔑 انضم بكود أو أنشئ غرفة"}
              </button>
              {micAllowed===false&&<div style={{marginTop:8,padding:"8px 12px",borderRadius:12,background:"rgba(239,68,68,.12)",border:"1px solid #ef444430",fontSize:10,color:"#f87171",textAlign:"center"}}>⚠️ الميكروفون محجوب — افتح الإعدادات للسماح</div>}
              <div style={{textAlign:"center",fontSize:9,color:"rgba(200,180,255,.3)",marginTop:8}}>يتصل بـ: ناصر، سارة، خالد</div>
            </div>
          </div>
        </>
      )}
    </>
  );
}

/* ═══════════════════════════════════════════════════════
   TAB: ملف تعريفي
═══════════════════════════════════════════════════════ */


// ── Toggle مكوّن ────────────────────────────────────────
// ── أفاتار SVG — دالة لتجنب مشاكل Babel مع JSX خارج المكونات
const AV_BG = ["#7c3aed","#0891b2","#16a34a","#dc2626","#b45309","#be185d","#4f46e5","#0f766e","#c2410c","#1d4ed8","#065f46","#6b21a8"];

function AvatarSVG({index, size}) {
  const s = size || 28;
  const idx = (index || 0) % 12;
  const col = AV_BG[idx];
  const w = "rgba(255,255,255,.92)";
  // كل أفاتار شكل هندسي SVG بسيط
  const shapes = [
    <><circle cx="24" cy="17" r="9" fill={w}/><path d="M8 44c0-8.8 7.2-16 16-16s16 7.2 16 16" fill={w}/></>,
    <><path d="M24 6L29 18H42L32 26L36 40L24 32L12 40L16 26L6 18H19Z" fill={w}/></>,
    <><rect x="12" y="12" width="24" height="26" rx="5" fill={w}/><rect x="18" y="7" width="12" height="9" rx="4" fill={w}/><circle cx="19" cy="23" r="2.5" fill={col}/><circle cx="29" cy="23" r="2.5" fill={col}/></>,
    <><path d="M24 6C14 6 8 13 8 21C8 33 24 44 24 44S40 33 40 21C40 13 34 6 24 6Z" fill={w}/><circle cx="24" cy="22" r="6" fill={col}/></>,
    <><circle cx="24" cy="24" r="16" stroke={w} strokeWidth="3" fill="none"/><circle cx="24" cy="24" r="8" stroke={w} strokeWidth="2.5" fill="none"/><circle cx="24" cy="24" r="3" fill={w}/></>,
    <><path d="M9 24C9 15.7 15.7 9 24 9C32.3 9 39 15.7 39 24V28C39 32.4 35.4 36 31 36H17C12.6 36 9 32.4 9 28Z" fill={w}/><circle cx="19" cy="22" r="2.5" fill={col}/><circle cx="29" cy="22" r="2.5" fill={col}/></>,
    <><rect x="8" y="10" width="32" height="22" rx="5" fill={w}/><rect x="16" y="32" width="16" height="5" rx="2" fill={w}/><rect x="12" y="37" width="24" height="3" rx="1.5" fill={w}/></>,
    <><path d="M24 6L38 14V30C38 37 31 42 24 44C17 42 10 37 10 30V14Z" fill={w}/><path d="M17 24L22 29L31 19" stroke={col} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/></>,
    <><polygon points="24,7 28,18 40,18 30,25 34,37 24,30 14,37 18,25 8,18 20,18" fill={w}/></>,
    <><path d="M24 8C12 16 12 26 12 26C12 34 17.4 40 24 40S36 34 36 26C36 16 24 8 24 8Z" fill={w}/><circle cx="24" cy="27" r="6" fill={col}/></>,
    <><path d="M14 24L24 8L34 24H28V40H20V24Z" fill={w}/></>,
    <><path d="M24 8L34 18V30L24 40L14 30V18Z" fill={w}/><circle cx="24" cy="24" r="5" fill={col}/></>,
  ];
  return (
    <svg width={s} height={s} viewBox="0 0 48 48" fill="none">
      {shapes[idx]}
    </svg>
  );
}

function getAvBg(idx) { return AV_BG[(idx||0) % AV_BG.length]; }

function Toggle({val, onToggle, color}) {
  return (
    <div onClick={onToggle} style={{
      width:46, height:26, borderRadius:13, cursor:"pointer",
      background:val?(color||"#7c3aed"):"rgba(255,255,255,.12)",
      position:"relative", transition:"background .25s", flexShrink:0,
      boxShadow:val?`0 0 12px ${color||"#7c3aed"}66`:"none",
    }}>
      <div style={{
        position:"absolute", top:3, left:val?"24px":"3px",
        width:20, height:20, borderRadius:"50%",
        background:"#fff", transition:"left .22s cubic-bezier(.34,1.2,.64,1)",
        boxShadow:"0 1px 4px rgba(0,0,0,.3)",
      }}/>
    </div>
  );
}

// ── لوحة الإعدادات ───────────────────────────────────────
function SettingsSheet({onClose, name, onNameChange, onLogout}) {
  const [notif,      setNotif]      = useState(true);
  const [sounds,     setSounds]     = useState(true);
  const [vibrate,    setVibrate]    = useState(true);
  const [lang,       setLang]       = useState("ar");
  const [privacy,    setPrivacy]    = useState("friends");
  const [showAbout,  setShowAbout]  = useState(false);
  const [editName,   setEditName]   = useState(false);
  const [tmpName,    setTmpName]    = useState(name);

  const SettRow = ({icon, label, sub, right, onPress}) => (
    <div onClick={onPress} style={{
      display:"flex", alignItems:"center", gap:12, padding:"12px 14px",
      background:"rgba(255,255,255,.03)", borderRadius:14, marginBottom:8,
      cursor:onPress?"pointer":"default", border:"1px solid rgba(255,255,255,.06)",
    }}>
      <div style={{width:36,height:36,borderRadius:10,flexShrink:0,
        background:"rgba(124,58,237,.15)",display:"flex",alignItems:"center",
        justifyContent:"center",fontSize:18}}>{icon}</div>
      <div style={{flex:1,minWidth:0}}>
        <div style={{fontSize:13,fontWeight:700,color:"rgba(255,255,255,.85)"}}>{label}</div>
        {sub&&<div style={{fontSize:10,color:MUTT,marginTop:1}}>{sub}</div>}
      </div>
      {right}
    </div>
  );

  return (
    <>
      <div onClick={onClose} style={{position:"fixed",inset:0,zIndex:1200,background:"rgba(0,0,0,.65)",backdropFilter:"blur(6px)"}}/>
      <div style={{
        position:"fixed",top:0,right:0,bottom:0,zIndex:1210,
        width:"min(340px,92vw)",
        background:"linear-gradient(170deg,rgba(12,6,30,.99),rgba(5,2,16,.99))",
        borderLeft:"1px solid rgba(124,58,237,.22)",
        boxShadow:"-16px 0 60px rgba(0,0,0,.8)",
        fontFamily:"'Cairo',sans-serif",direction:"rtl",
        display:"flex",flexDirection:"column",
        animation:"slideInRight .28s cubic-bezier(.34,1.1,.64,1) both",
        overflowY:"auto",
      }}>
        {/* رأس */}
        <div style={{padding:"52px 18px 14px",background:"linear-gradient(180deg,rgba(124,58,237,.18),transparent)",borderBottom:"1px solid rgba(255,255,255,.07)",display:"flex",alignItems:"center",gap:10,flexShrink:0}}>
          <button onClick={onClose} style={{width:34,height:34,borderRadius:"50%",border:"1px solid rgba(255,255,255,.12)",background:"rgba(255,255,255,.06)",color:"rgba(255,255,255,.6)",cursor:"pointer",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
          <div style={{flex:1,fontSize:18,fontWeight:900,color:"#fff"}}>الإعدادات</div>
        </div>

        <div style={{padding:"14px 14px 32px",flex:1}}>

          {/* ── الحساب ── */}
          <div style={{fontSize:10,fontWeight:800,color:"rgba(200,180,255,.4)",marginBottom:8,paddingRight:4,letterSpacing:1}}>الحساب</div>
          {editName ? (
            <div style={{display:"flex",gap:8,marginBottom:8}}>
              <input value={tmpName} onChange={e=>setTmpName(e.target.value)}
                style={{flex:1,background:"rgba(255,255,255,.08)",border:"1.5px solid rgba(124,58,237,.5)",borderRadius:12,padding:"10px 12px",color:"#fff",fontSize:14,fontFamily:"inherit",fontWeight:700,outline:"none"}}/>
              <button onClick={()=>{onNameChange(tmpName);setEditName(false);}} style={{padding:"10px 14px",borderRadius:12,border:"none",background:"#7c3aed",color:"#fff",cursor:"pointer",fontFamily:"inherit",fontWeight:800,fontSize:13}}>حفظ</button>
            </div>
          ) : (
            <SettRow icon={<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>} label="تغيير الاسم" sub={name} onPress={()=>{setTmpName(name);setEditName(true);}}/>
          )}
          <SettRow icon={<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>} label="كلمة المرور" sub="تغيير كلمة السر"/>
          <SettRow icon={<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18" strokeWidth="3"/></svg>} label="رقم الهاتف" sub="+966 5x xxx xxxx"/>

          {/* ── الإشعارات ── */}
          <div style={{fontSize:10,fontWeight:800,color:"rgba(200,180,255,.4)",marginBottom:8,paddingRight:4,marginTop:16,letterSpacing:1}}>الإشعارات والصوت</div>
          <SettRow icon="🔔" label="إشعارات اللعب" sub="تنبيهات الدور والنتائج" right={<Toggle val={notif} onToggle={()=>setNotif(v=>!v)}/>}/>
          <SettRow icon="🔊" label="أصوات اللعبة" right={<Toggle val={sounds} onToggle={()=>setSounds(v=>!v)} color="#22c55e"/>}/>
          <SettRow icon="📳" label="الاهتزاز" right={<Toggle val={vibrate} onToggle={()=>setVibrate(v=>!v)} color="#f59e0b"/>}/>

          {/* ── المظهر ── */}
          <div style={{fontSize:10,fontWeight:800,color:"rgba(200,180,255,.4)",marginBottom:8,paddingRight:4,marginTop:16,letterSpacing:1}}>اللغة والمظهر</div>
          <div style={{padding:"12px 14px",background:"rgba(255,255,255,.03)",borderRadius:14,marginBottom:8,border:"1px solid rgba(255,255,255,.06)"}}>
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
              <div style={{width:36,height:36,borderRadius:10,background:"rgba(124,58,237,.15)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18}}>🌐</div>
              <div style={{flex:1,fontSize:13,fontWeight:700,color:"rgba(255,255,255,.85)"}}>اللغة</div>
            </div>
            <div style={{display:"flex",gap:8}}>
              {[["ar","العربية"],["en","English"]].map(([l,label])=>(
                <button key={l} onClick={()=>setLang(l)} style={{flex:1,padding:"8px",borderRadius:10,border:`1.5px solid ${lang===l?"rgba(124,58,237,.8)":"rgba(255,255,255,.1)"}`,background:lang===l?"rgba(124,58,237,.25)":"transparent",color:lang===l?"#c4a0ff":"rgba(255,255,255,.35)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12}}>{label}</button>
              ))}
            </div>
          </div>

          {/* ── الخصوصية ── */}
          <div style={{fontSize:10,fontWeight:800,color:"rgba(200,180,255,.4)",marginBottom:8,paddingRight:4,marginTop:16,letterSpacing:1}}>الخصوصية</div>
          <div style={{padding:"12px 14px",background:"rgba(255,255,255,.03)",borderRadius:14,marginBottom:8,border:"1px solid rgba(255,255,255,.06)"}}>
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
              <div style={{width:36,height:36,borderRadius:10,background:"rgba(124,58,237,.15)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18}}>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
              </div>
              <div style={{flex:1,fontSize:13,fontWeight:700,color:"rgba(255,255,255,.85)"}}>من يرى ملفي</div>
            </div>
            <div style={{display:"flex",gap:6}}>
              {[["all","الجميع"],["friends","الأصدقاء"],["none","لا أحد"]].map(([v,l])=>(
                <button key={v} onClick={()=>setPrivacy(v)} style={{flex:1,padding:"7px 4px",borderRadius:10,border:`1.5px solid ${privacy===v?"rgba(124,58,237,.8)":"rgba(255,255,255,.1)"}`,background:privacy===v?"rgba(124,58,237,.25)":"transparent",color:privacy===v?"#c4a0ff":"rgba(255,255,255,.35)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11}}>{l}</button>
              ))}
            </div>
          </div>

          {/* ── الدعم ── */}
          <div style={{fontSize:10,fontWeight:800,color:"rgba(200,180,255,.4)",marginBottom:8,paddingRight:4,marginTop:16,letterSpacing:1}}>الدعم والمعلومات</div>
          <SettRow icon="⭐" label="قيّم التطبيق" sub="App Store / Google Play"/>
          <SettRow icon={<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>} label="تواصل معنا" sub="support@arena-games.app"/>
          <SettRow icon={<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>} label="سياسة الخصوصية"/>
          <div onClick={()=>setShowAbout(v=>!v)} style={{padding:"12px 14px",background:"rgba(255,255,255,.03)",borderRadius:14,marginBottom:8,border:"1px solid rgba(255,255,255,.06)",cursor:"pointer"}}>
            <div style={{display:"flex",alignItems:"center",gap:12}}>
              <div style={{width:36,height:36,borderRadius:10,background:"rgba(124,58,237,.15)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18}}>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16" strokeWidth="3"/></svg>
              </div>
              <div style={{flex:1,fontSize:13,fontWeight:700,color:"rgba(255,255,255,.85)"}}>عن التطبيق</div>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={MUTT} strokeWidth="2"><polyline points={showAbout?"18,15 12,9 6,15":"6,9 12,15 18,9"}/></svg>
            </div>
            {showAbout&&(
              <div style={{marginTop:10,paddingTop:10,borderTop:"1px solid rgba(255,255,255,.07)"}}>
                <div style={{fontSize:11,color:MUTT,lineHeight:2}}>
                  <div>مملكة العب — v1.0.0</div><div>© 2025 مملكة العب</div>
                  <div>4 ألعاب · صوت جماعي · بدون إنترنت</div>
                  <div style={{color:"rgba(124,58,237,.8)",fontWeight:800,marginTop:4}}>React · Web Audio API · WebRTC</div>
                </div>
              </div>
            )}
          </div>

          {/* تسجيل الخروج */}
          <button onClick={onLogout} style={{width:"100%",padding:"14px",borderRadius:16,border:"1.5px solid rgba(239,68,68,.35)",background:"rgba(239,68,68,.12)",color:"#f87171",cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:14,display:"flex",alignItems:"center",justifyContent:"center",gap:10,marginTop:8}}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#f87171" strokeWidth="2.5" strokeLinecap="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
            تسجيل الخروج
          </button>
        </div>
      </div>
    </>
  );
}

// ── ملف التعريف ──────────────────────────────────────────
// ══════════════════════════════════════════════════════════
//  💎  DUNA CENTER — متجر المجوهرات
//  شراء دونا لتفعيل VIP والمزايا الحصرية
// ══════════════════════════════════════════════════════════

// باقات الدونا
const DUNA_PACKS = [
  { id:"d50",   duna:50,   sar:1.99,  usd:0.50, bonus:0,   popular:false, color:"#60a5fa", label:""         },
  { id:"d100",  duna:100,  sar:3.75,  usd:1.00, bonus:0,   popular:false, color:"#818cf8", label:""         },
  { id:"d250",  duna:250,  sar:9.99,  usd:2.50, bonus:10,  popular:false, color:"#a78bfa", label:"عرض"      },
  { id:"d500",  duna:500,  sar:18.99, usd:5.00, bonus:25,  popular:true,  color:"#c084fc", label:"الأكثر شراءً" },
  { id:"d1000", duna:1000, sar:37.99, usd:10.0, bonus:100, popular:false, color:"#f0b429", label:"قيمة رائعة" },
  { id:"d2000", duna:2000, sar:75.99, usd:20.0, bonus:250, popular:false, color:"#f97316", label:"VIP حصري"  },
];

// مزايا الدونا
const DUNA_PERKS = [
  { icon:"♟",  title:"خرز VIP الجاكارو",  desc:"خرز ذهبية ولامعة حصرية",      cost:200, type:"jackaroo_skin" },
  { icon:"🎲",  title:"نرد VIP اللودو",    desc:"نرد متحرك بتأثيرات خاصة",     cost:150, type:"ludo_dice"    },
  { icon:"🎙️", title:"غرفة VIP",          desc:"أنشئ غرفة بدون حد للاعبين",   cost:100, type:"vip_room"     },
  { icon:"👑",  title:"شارة الملك",        desc:"شارة ذهبية بجانب اسمك",       cost:300, type:"badge_king"   },
  { icon:"🎱",  title:"عصا بلياردو VIP",  desc:"عصا ملونة بتأثيرات توهج",     cost:180, type:"billiards_cue"},
  { icon:"⚡",  title:"دخول أولوية",       desc:"أولوية في كل البطولات",        cost:500, type:"priority"     },
];

function DunaCenter({ onClose, dunaBalance, setDunaBalance, currency }) {
  const [tab,        setTab]        = useState("store"); // store | perks | history
  const [selected,   setSelected]   = useState(null);
  const [purchasing, setPurchasing] = useState(false);
  const [success,    setSuccess]    = useState(null);
  const [owned,      setOwned]      = useState([]);

  const isUSD = currency === "usd";

  const handleBuy = (pack) => {
    setSelected(pack);
    setPurchasing(true);
    // محاكاة الشراء (في الإنتاج: Capacitor In-App Purchase)
    setTimeout(()=>{
      setDunaBalance(b => b + pack.duna + pack.bonus);
      setSuccess(pack);
      setPurchasing(false);
      setSelected(null);
      setTimeout(()=>setSuccess(null), 3000);
    }, 1500);
  };

  const handlePerk = (perk) => {
    if (dunaBalance < perk.cost) return;
    if (owned.includes(perk.type)) return;
    setDunaBalance(b => b - perk.cost);
    setOwned(o => [...o, perk.type]);
  };

  return (
    <div style={{
      position:"fixed",inset:0,zIndex:200,
      background:"rgba(0,0,0,.85)",
      backdropFilter:"blur(8px)",
      direction:"rtl",fontFamily:"'Cairo',sans-serif",
      display:"flex",flexDirection:"column",
      overflow:"hidden",
    }}>
      <style>{`
        @keyframes dunaGlow{0%,100%{box-shadow:0 0 20px rgba(240,180,41,.3)}50%{box-shadow:0 0 40px rgba(240,180,41,.6)}}
        @keyframes dunaIn{from{opacity:0;transform:translateY(30px)}to{opacity:1;transform:translateY(0)}}
        @keyframes coinSpin{0%{transform:rotateY(0)}100%{transform:rotateY(360deg)}}
        @keyframes successPop{0%{transform:scale(.5);opacity:0}60%{transform:scale(1.1)}100%{transform:scale(1);opacity:1}}
      `}</style>

      {/* Header */}
      <div style={{flexShrink:0,display:"flex",alignItems:"center",gap:10,padding:"12px 14px 10px",background:"linear-gradient(180deg,rgba(0,0,0,.9),rgba(0,0,0,.7))",borderBottom:"1px solid rgba(240,180,41,.25)"}}>
        <button onClick={onClose} style={{padding:"7px 12px",borderRadius:10,border:"1px solid rgba(255,255,255,.15)",background:"rgba(0,0,0,.5)",color:"rgba(255,255,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12,whiteSpace:"nowrap"}}>✕</button>
        <div style={{flex:1,textAlign:"center"}}>
          <div style={{fontSize:17,fontWeight:900,color:"#f0b429",textShadow:"0 0 14px rgba(240,180,41,.6)"}}>💎 دونا سنتر</div>
          <div style={{fontSize:10,color:"rgba(240,180,41,.5)"}}>Duna Center</div>
        </div>
        {/* رصيدك */}
        <div style={{display:"flex",alignItems:"center",gap:5,padding:"6px 12px",borderRadius:20,background:"rgba(240,180,41,.15)",border:"1px solid rgba(240,180,41,.35)",animation:"dunaGlow 2s infinite"}}>
          <span style={{fontSize:16}}>💎</span>
          <span style={{fontSize:14,fontWeight:900,color:"#f0b429"}}>{dunaBalance.toLocaleString()}</span>
        </div>
      </div>

      {/* Tabs */}
      <div style={{flexShrink:0,display:"flex",background:"rgba(0,0,0,.5)",borderBottom:"1px solid rgba(255,255,255,.07)"}}>
        {[["store","🛒 شراء دونا"],["perks","⚡ المزايا"],["history","📋 كيفية الاستخدام"]].map(([t,l])=>(
          <button key={t} onClick={()=>setTab(t)} style={{
            flex:1,padding:"11px 4px",border:"none",
            background:"transparent",
            color:tab===t?"#f0b429":"rgba(255,255,255,.4)",
            cursor:"pointer",fontFamily:"inherit",fontWeight:tab===t?800:600,fontSize:12,
            borderBottom:tab===t?"2px solid #f0b429":"2px solid transparent",
            transition:"all .2s",
          }}>{l}</button>
        ))}
      </div>

      <div style={{flex:1,overflowY:"auto",padding:"12px 14px 20px",scrollbarWidth:"none"}}>

        {/* ══ شراء دونا ══ */}
        {tab === "store" && (
          <div style={{animation:"dunaIn .3s ease"}}>
            {/* بانر العملة */}
            <div style={{
              borderRadius:16,padding:"12px 16px",marginBottom:16,
              background:"linear-gradient(135deg,rgba(240,180,41,.15),rgba(124,58,237,.1))",
              border:"1px solid rgba(240,180,41,.25)",
              display:"flex",alignItems:"center",gap:10,
            }}>
              <div style={{fontSize:30,animation:"coinSpin 3s linear infinite",display:"inline-block"}}>💎</div>
              <div>
                <div style={{fontSize:13,fontWeight:900,color:"#f0b429"}}>اشترِ دونا</div>
                <div style={{fontSize:10,color:"rgba(255,255,255,.5)"}}>استخدمها لفتح المزايا الحصرية وغرف VIP</div>
              </div>
              <div style={{marginRight:"auto",padding:"4px 10px",borderRadius:10,background:"rgba(240,180,41,.1)",border:"1px solid rgba(240,180,41,.25)",fontSize:10,color:"#f0b429",fontWeight:700}}>
                {isUSD?"USD":"SAR"}
              </div>
            </div>

            {/* باقات الدونا */}
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
              {DUNA_PACKS.map(pack=>{
                const isSel = selected?.id === pack.id;
                const price = isUSD ? `$${pack.usd.toFixed(2)}` : `${pack.sar} ر.س`;
                return (
                  <div key={pack.id} onClick={()=>!purchasing&&handleBuy(pack)}
                    style={{
                      borderRadius:16,padding:"14px 12px",
                      background:pack.popular
                        ?"linear-gradient(145deg,rgba(192,132,252,.2),rgba(124,58,237,.1))"
                        :"rgba(255,255,255,.05)",
                      border:`1.5px solid ${pack.popular?pack.color+"88":pack.color+"44"}`,
                      cursor:"pointer",position:"relative",
                      boxShadow:pack.popular?`0 0 20px ${pack.color}22`:"none",
                      transform:isSel?"scale(.96)":"scale(1)",
                      transition:"all .18s",
                      textAlign:"center",
                    }}>
                    {/* Badge */}
                    {pack.label && (
                      <div style={{
                        position:"absolute",top:-8,left:"50%",transform:"translateX(-50%)",
                        padding:"2px 10px",borderRadius:20,
                        background:pack.popular?"linear-gradient(90deg,#7c3aed,#9333ea)":"rgba(240,180,41,.9)",
                        color:"#fff",fontSize:8,fontWeight:900,whiteSpace:"nowrap",
                      }}>{pack.label}</div>
                    )}

                    {/* أيقونة الدونا */}
                    <div style={{fontSize:28,marginBottom:6,filter:`drop-shadow(0 0 8px ${pack.color})`}}>💎</div>

                    {/* عدد الدونا */}
                    <div style={{fontSize:20,fontWeight:900,color:pack.color,lineHeight:1}}>
                      {pack.duna.toLocaleString()}
                    </div>
                    {pack.bonus > 0 && (
                      <div style={{fontSize:9,color:"#22c55e",fontWeight:700,marginTop:2}}>
                        + {pack.bonus} مجاناً 🎁
                      </div>
                    )}
                    <div style={{fontSize:10,color:"rgba(255,255,255,.35)",margin:"4px 0 8px"}}>دونا</div>

                    {/* السعر */}
                    {isSel && purchasing ? (
                      <div style={{padding:"7px",borderRadius:10,background:`${pack.color}33`,display:"flex",alignItems:"center",justifyContent:"center",gap:5}}>
                        <div style={{width:12,height:12,borderRadius:"50%",border:"2px solid rgba(255,255,255,.3)",borderTopColor:"#fff",animation:"spin .7s linear infinite"}}/>
                        <span style={{fontSize:10,color:pack.color,fontWeight:700}}>جارٍ…</span>
                      </div>
                    ) : (
                      <div style={{padding:"7px",borderRadius:10,background:`${pack.color}33`,border:`1px solid ${pack.color}55`,fontSize:13,fontWeight:900,color:pack.color}}>
                        {price}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* تنبيه */}
            <div style={{marginTop:14,padding:"10px 12px",borderRadius:12,background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.07)",fontSize:10,color:"rgba(200,180,255,.4)",lineHeight:1.8}}>
              💡 الدونا عملة داخلية للتطبيق فقط · غير قابلة للاسترداد نقداً · الأسعار شاملة الضريبة
            </div>
          </div>
        )}

        {/* ══ المزايا ══ */}
        {tab === "perks" && (
          <div style={{animation:"dunaIn .3s ease"}}>
            <div style={{marginBottom:14,padding:"10px 14px",borderRadius:14,background:"rgba(240,180,41,.08)",border:"1px solid rgba(240,180,41,.2)",display:"flex",alignItems:"center",gap:8}}>
              <span style={{fontSize:16}}>💎</span>
              <div>
                <div style={{fontSize:12,fontWeight:700,color:"#f0b429"}}>رصيدك: {dunaBalance.toLocaleString()} دونا</div>
                <div style={{fontSize:10,color:"rgba(255,255,255,.4)"}}>استخدمها لفتح المزايا أدناه</div>
              </div>
            </div>

            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              {DUNA_PERKS.map(perk=>{
                const isOwned = owned.includes(perk.type);
                const canAfford = dunaBalance >= perk.cost;
                return (
                  <div key={perk.type} style={{
                    borderRadius:16,padding:"13px 14px",
                    background:"rgba(255,255,255,.045)",
                    border:`1px solid ${isOwned?"rgba(34,197,94,.4)":"rgba(255,255,255,.08)"}`,
                    display:"flex",alignItems:"center",gap:12,
                  }}>
                    <div style={{
                      width:46,height:46,borderRadius:14,flexShrink:0,
                      background:isOwned?"rgba(34,197,94,.15)":"rgba(255,255,255,.07)",
                      border:`1px solid ${isOwned?"rgba(34,197,94,.4)":"rgba(255,255,255,.1)"}`,
                      display:"flex",alignItems:"center",justifyContent:"center",
                      fontSize:22,
                    }}>{perk.icon}</div>

                    <div style={{flex:1}}>
                      <div style={{fontSize:13,fontWeight:900,color:isOwned?"#86efac":"#fff",marginBottom:2}}>{perk.title}</div>
                      <div style={{fontSize:10,color:"rgba(200,180,255,.45)"}}>{perk.desc}</div>
                    </div>

                    {isOwned ? (
                      <div style={{padding:"6px 12px",borderRadius:10,background:"rgba(34,197,94,.15)",border:"1px solid rgba(34,197,94,.35)",fontSize:11,fontWeight:800,color:"#86efac",whiteSpace:"nowrap"}}>مفعّل ✓</div>
                    ) : (
                      <button onClick={()=>handlePerk(perk)}
                        disabled={!canAfford}
                        style={{
                          flexShrink:0,padding:"7px 12px",borderRadius:10,border:"none",
                          background:canAfford?"linear-gradient(135deg,#f0b429,#d97706)":"rgba(255,255,255,.08)",
                          color:canAfford?"#1a1a1a":"rgba(255,255,255,.3)",
                          cursor:canAfford?"pointer":"not-allowed",
                          fontFamily:"inherit",fontWeight:900,fontSize:11,
                          display:"flex",alignItems:"center",gap:4,whiteSpace:"nowrap",
                        }}>
                        <span>💎</span>{perk.cost}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ══ كيفية الاستخدام ══ */}
        {tab === "history" && (
          <div style={{animation:"dunaIn .3s ease"}}>
            {[
              {icon:"♟",title:"الجاكارو",desc:"فعّل 'خرز VIP' لتلعب بخرز ذهبية لامعة مع تأثيرات حصرية",color:"#a78bfa"},
              {icon:"🎲",title:"اللودو",desc:"فعّل 'نرد VIP' لنرد متحرك بتأثيرات ضوئية مميزة",color:"#22c55e"},
              {icon:"🎙️",title:"غرف VIP",desc:"أنشئ غرف صوتية بلا حد للأعضاء مع خصائص إضافية",color:"#60a5fa"},
              {icon:"👑",title:"شارات الملك",desc:"شارة ذهبية تظهر بجانب اسمك في كل مكان",color:"#f0b429"},
              {icon:"🎱",title:"البلياردو",desc:"عصا بلياردو بألوان وتأثيرات توهج حصرية",color:"#16a34a"},
            ].map((item,i)=>(
              <div key={i} style={{
                display:"flex",gap:12,padding:"13px 14px",borderRadius:16,
                background:"rgba(255,255,255,.04)",
                border:`1px solid ${item.color}22`,
                marginBottom:10,
              }}>
                <div style={{
                  width:44,height:44,borderRadius:13,flexShrink:0,
                  background:`${item.color}18`,border:`1px solid ${item.color}33`,
                  display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,
                }}>{item.icon}</div>
                <div>
                  <div style={{fontSize:13,fontWeight:900,color:item.color,marginBottom:3}}>{item.title}</div>
                  <div style={{fontSize:11,color:"rgba(200,180,255,.5)",lineHeight:1.5}}>{item.desc}</div>
                </div>
              </div>
            ))}
            <div style={{padding:"12px",borderRadius:14,background:"rgba(124,58,237,.08)",border:"1px solid rgba(124,58,237,.2)",fontSize:11,color:"rgba(200,180,255,.5)",lineHeight:1.8,marginTop:4}}>
              🔑 لفعيل أي ميزة: اذهب لتبويب "المزايا" واشترِها بالدونا. تُفعّل فوراً وتبقى دائمة.
            </div>
          </div>
        )}
      </div>

      {/* نجاح الشراء */}
      {success && (
        <div style={{
          position:"absolute",top:"50%",left:"50%",transform:"translate(-50%,-50%)",
          textAlign:"center",
          background:"rgba(0,0,0,.95)",
          border:"2px solid rgba(240,180,41,.5)",
          borderRadius:24,padding:"28px 32px",
          animation:"successPop .4s cubic-bezier(.34,1.5,.64,1)",
          zIndex:10,
          backdropFilter:"blur(20px)",
        }}>
          <div style={{fontSize:52,marginBottom:8}}>🎉</div>
          <div style={{fontSize:18,fontWeight:900,color:"#f0b429",marginBottom:4}}>تم الشراء!</div>
          <div style={{fontSize:13,color:"rgba(255,255,255,.7)"}}>
            أضفنا <span style={{color:"#f0b429",fontWeight:900}}>💎 {success.duna + success.bonus}</span> دونا لرصيدك
          </div>
        </div>
      )}
    </div>
  );
}

function ProfileTab({userName, onLogout}) {
  const [name,         setName]         = useState(userName || "لاعب مملكة العب");
  const [avatar,       setAvatar]       = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [avatarModal,  setAvatarModal]  = useState(false);
  const [activeTab,    setActiveTab]    = useState("stats");
  const [tabAnim,      setTabAnim]      = useState(false);
  const [editName,     setEditName]     = useState(false);
  const [tmpName,      setTmpName]      = useState(name);
  const [wins,         setWins]         = useState({billiards:14,ludo:28,baloot:9,jackaroo:21});
  const [barAnim,      setBarAnim]      = useState(false);
  const [pressedCard,  setPressedCard]  = useState(null);

  const totalWins  = Object.values(wins).reduce((s,v)=>s+v,0);
  const totalGames = totalWins + 23;
  const winRate    = Math.round((totalWins/totalGames)*100);
  const curBg      = getAvBg(avatar);

  // أنيميشن شريط التقدم عند فتح تاب الإحصاء
  useEffect(()=>{
    if (activeTab==="stats") {
      setBarAnim(false);
      const t = setTimeout(()=>setBarAnim(true), 80);
      return ()=>clearTimeout(t);
    }
  },[activeTab]);

  const GAME_STATS = [
    {id:"billiards",name:"البلياردو",col:"#16a34a",glow:"rgba(22,163,74,.6)",icon:"🎱"},
    {id:"ludo",     name:"اللودو",   col:"#7c3aed",glow:"rgba(124,58,237,.6)",icon:"🎲"},
    {id:"baloot",   name:"البلوت",   col:"#b45309",glow:"rgba(180,83,9,.6)",  icon:"🃏"},
    {id:"jackaroo", name:"الجاكارو", col:"#0891b2",glow:"rgba(8,145,178,.6)", icon:"♟"},
  ];

  const BADGES = [
    {col:"#f0b429",glow:"rgba(240,180,41,.7)",label:"بطل البلياردو",  icon:"🏆",earned:wins.billiards>=10},
    {col:"#7c3aed",glow:"rgba(124,58,237,.7)",label:"سيد اللودو",     icon:"👑",earned:wins.ludo>=20},
    {col:"#b45309",glow:"rgba(180,83,9,.7)",  label:"ملك البلوت",     icon:"🃏",earned:wins.baloot>=5},
    {col:"#0891b2",glow:"rgba(8,145,178,.7)", label:"أسطورة الجاكارو",icon:"⚔️",earned:wins.jackaroo>=15},
    {col:"#ef4444",glow:"rgba(239,68,68,.7)", label:"لاعب نشط",       icon:"🔥",earned:true},
    {col:"#22c55e",glow:"rgba(34,197,94,.7)", label:"مكالمة جماعية",  icon:"🎙️",earned:true},
    {col:"#60a5fa",glow:"rgba(96,165,250,.7)",label:"١٠ انتصارات",   icon:"⭐",earned:totalWins>=10},
    {col:"#a855f7",glow:"rgba(168,85,247,.7)",label:"مستخدم مميز",   icon:"💎",earned:false},
  ];

  const FRIENDS = [
    {name:"ناصر",sub:"في اللعبة 🎮",col:"#16a34a",online:true, rating:142,av:1},
    {name:"سارة",sub:"متصلة",        col:"#0891b2",online:true, rating:98, av:2},
    {name:"خالد",sub:"غير متصل",     col:"#7c3aed",online:false,rating:76, av:3},
  ];

  const TABS = [
    {id:"stats",  label:"الإحصاء"},
    {id:"badges", label:"الشارات"},
    {id:"friends",label:"الأصدقاء"},
  ];

  const switchTab = (t) => {
    setTabAnim(true);
    setTimeout(()=>{ setActiveTab(t); setTabAnim(false); }, 160);
  };

  // بطاقة زجاجية Glassmorphism
  const Glass = ({children, style, onClick, id}) => (
    <div
      onPointerDown={()=>id&&setPressedCard(id)}
      onPointerUp={()=>setPressedCard(null)}
      onPointerLeave={()=>setPressedCard(null)}
      onClick={onClick}
      style={{
        background:"linear-gradient(135deg,rgba(255,255,255,.07),rgba(255,255,255,.02))",
        backdropFilter:"blur(12px)",
        WebkitBackdropFilter:"blur(12px)",
        border:"1px solid rgba(255,255,255,.1)",
        borderRadius:20,
        transform: pressedCard===id ? "scale(.97)" : "scale(1)",
        transition:"transform .14s cubic-bezier(.34,1.2,.64,1)",
        cursor: onClick ? "pointer" : "default",
        ...style,
      }}>{children}</div>
  );

  return (
    <div style={{
      minHeight:"100dvh", background:"#03010c",
      direction:"rtl", fontFamily:"'Cairo',sans-serif",
      overflowY:"auto", paddingBottom:90, position:"relative",
    }}>
      {/* ── Keyframes للأنيميشن ── */}
      <style>{`
        @keyframes neonPulse{0%,100%{opacity:.7}50%{opacity:1}}
        @keyframes rotateGlow{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
        @keyframes scanLine{0%{transform:translateY(-100%)}100%{transform:translateY(400%)}}
        @keyframes badgeIn{from{transform:scale(.3)rotate(-15deg);opacity:0}to{transform:scale(1)rotate(0);opacity:1}}
        @keyframes progressFill{from{width:0}to{width:var(--target-w)}}
        @keyframes statCount{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
      `}</style>

      {/* ── خلفية Cyberpunk ── */}
      <div style={{position:"fixed",inset:0,pointerEvents:"none",zIndex:0}}>
        {/* شبكة */}
        <svg style={{position:"absolute",inset:0,opacity:.04}} width="100%" height="100%">
          <defs><pattern id="cyberGrid" width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M40 0L0 0 0 40" fill="none" stroke="#7c3aed" strokeWidth=".8"/>
          </pattern></defs>
          <rect width="100%" height="100%" fill="url(#cyberGrid)"/>
        </svg>
        {/* بلوبات */}
        <div style={{position:"absolute",top:"-15%",right:"-10%",width:320,height:320,borderRadius:"50%",background:"radial-gradient(circle,rgba(124,58,237,.14),transparent 70%)"}}/>
        <div style={{position:"absolute",bottom:"10%",left:"-15%",width:280,height:280,borderRadius:"50%",background:"radial-gradient(circle,rgba(8,145,178,.1),transparent 70%)"}}/>
        {/* scan line */}
        <div style={{position:"absolute",left:0,right:0,height:"2px",background:"linear-gradient(90deg,transparent,rgba(124,58,237,.3),transparent)",animation:"scanLine 6s linear infinite",pointerEvents:"none"}}/>
      </div>

      {settingsOpen && (
        <SettingsSheet onClose={()=>setSettingsOpen(false)} name={name} onNameChange={setName} onLogout={onLogout}/>
      )}

      {/* ── Modal اختيار الأفاتار ── */}
      {avatarModal && (
        <>
          <div onClick={()=>setAvatarModal(false)} style={{position:"fixed",inset:0,zIndex:200,background:"rgba(0,0,0,.75)",backdropFilter:"blur(8px)"}}/>
          <div style={{
            position:"fixed",bottom:0,left:0,right:0,zIndex:210,
            background:"linear-gradient(160deg,rgba(14,6,36,.99),rgba(6,2,20,.99))",
            borderRadius:"28px 28px 0 0",
            border:"1px solid rgba(124,58,237,.4)",
            padding:"16px 16px 32px",
            fontFamily:"'Cairo',sans-serif",direction:"rtl",
            animation:"slideUp .28s cubic-bezier(.34,1.2,.64,1) both",
          }}>
            <div style={{width:44,height:4,borderRadius:2,background:"rgba(255,255,255,.2)",margin:"0 auto 16px"}}/>
            <div style={{fontSize:15,fontWeight:900,color:"#c4a0ff",marginBottom:16,textAlign:"center"}}>✨ اختر أفاتارك</div>
            <div style={{display:"flex",flexWrap:"wrap",gap:12,justifyContent:"center"}}>
              {Array.from({length:12},(_,i)=>{
                const bg = getAvBg(i);
                const sel = avatar===i;
                return(
                  <div key={i} onClick={()=>{setAvatar(i);setAvatarModal(false);}}
                    style={{
                      position:"relative",width:62,height:62,borderRadius:18,
                      background:`linear-gradient(145deg,${bg},${bg}99)`,
                      padding:12,cursor:"pointer",
                      border:`2.5px solid ${sel?"rgba(255,255,255,.9)":bg+"55"}`,
                      boxShadow:sel?`0 0 22px ${bg}, 0 0 44px ${bg}55`:`0 0 10px ${bg}44`,
                      transform:sel?"scale(1.15)":"scale(1)",
                      transition:"all .22s cubic-bezier(.34,1.2,.64,1)",
                    }}>
                    <AvatarSVG index={i} size={36}/>
                    {sel&&<div style={{position:"absolute",top:-5,right:-5,width:16,height:16,borderRadius:"50%",background:"#f0b429",display:"flex",alignItems:"center",justifyContent:"center",fontSize:8,boxShadow:"0 0 8px #f0b429"}}>✓</div>}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      <div style={{position:"relative",zIndex:1}}>
        {/* ══ Header Cover ══ */}
        <div style={{height:180,position:"relative",overflow:"hidden",
          background:`linear-gradient(135deg,#0a0220 0%,#1a0840 40%,#060c30 70%,#0a2040 100%)`}}>
          {/* خطوط نيون */}
          {[...Array(5)].map((_,i)=>(
            <div key={i} style={{
              position:"absolute",
              left:`${8+i*22}%`,top:0,bottom:0,
              width:"1px",
              background:`linear-gradient(180deg,transparent,rgba(124,58,237,${.05+i*.03}),transparent)`,
            }}/>
          ))}
          <div style={{position:"absolute",inset:0,background:`radial-gradient(ellipse at 65% 40%,rgba(124,58,237,.22),transparent 60%)`}}/>
          <div style={{position:"absolute",inset:0,background:`radial-gradient(ellipse at 20% 70%,rgba(8,145,178,.12),transparent 50%)`}}/>

          {/* زر الإعدادات */}
          <button onClick={()=>setSettingsOpen(true)} style={{
            position:"absolute",top:16,left:14,
            width:40,height:40,borderRadius:14,
            background:"rgba(255,255,255,.08)",
            border:"1px solid rgba(255,255,255,.15)",
            backdropFilter:"blur(10px)",
            display:"flex",alignItems:"center",justifyContent:"center",
            cursor:"pointer",
            boxShadow:"0 0 14px rgba(124,58,237,.3)",
            transition:"all .2s",
          }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(200,160,255,.8)" strokeWidth="2" strokeLinecap="round">
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
            </svg>
          </button>
        </div>

        {/* ══ بطاقة الملف الشخصي ══ */}
        <div style={{padding:"0 16px",marginTop:-70,position:"relative",zIndex:2}}>

          {/* أفاتار متوهج */}
          <div style={{display:"flex",alignItems:"flex-end",justifyContent:"space-between",marginBottom:14}}>
            <div style={{position:"relative"}} onClick={()=>setAvatarModal(true)}>
              {/* حلقة توهج دوّارة */}
              <div style={{
                position:"absolute",inset:-4,borderRadius:"50%",
                background:`conic-gradient(${curBg},transparent 40%,${curBg}88 60%,transparent 80%,${curBg})`,
                animation:"rotateGlow 3s linear infinite",
                filter:`blur(2px)`,
              }}/>
              {/* إطار 3D */}
              <div style={{
                position:"relative",
                width:96,height:96,borderRadius:26,
                background:`linear-gradient(145deg,${curBg},${curBg}88)`,
                border:`3px solid #03010c`,
                display:"flex",alignItems:"center",justifyContent:"center",
                padding:16,
                boxShadow:`0 0 30px ${curBg}88, 0 0 60px ${curBg}44, inset 0 1px 0 rgba(255,255,255,.2)`,
                cursor:"pointer",
              }}>
                <AvatarSVG index={avatar} size={52}/>
              </div>
              {/* أيقونة تعديل */}
              <div style={{
                position:"absolute",bottom:2,right:2,
                width:24,height:24,borderRadius:"50%",
                background:"linear-gradient(135deg,#7c3aed,#4c1d95)",
                display:"flex",alignItems:"center",justifyContent:"center",
                border:"2px solid #03010c",
                boxShadow:"0 0 12px rgba(124,58,237,.8)",
                cursor:"pointer",
              }}>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="m18.5 2.5 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              </div>
              {/* نقطة نشاط */}
              <div style={{
                position:"absolute",top:4,left:4,
                width:14,height:14,borderRadius:"50%",
                background:"#22c55e",border:"2.5px solid #03010c",
                boxShadow:"0 0 10px #22c55e",
                animation:"neonPulse 2s infinite",
              }}/>
            </div>

            {/* إحصاء سريع - Glassmorphism cards */}
            <div style={{display:"flex",gap:8,paddingBottom:6}}>
              {[
                {v:totalGames,l:"مباريات",c:"#60a5fa",icon:"🎮"},
                {v:totalWins, l:"فوز",    c:"#f0b429",icon:"🏆"},
                {v:`${winRate}%`,l:"معدل",c:"#22c55e",icon:"📊"},
              ].map((s,i)=>(
                <Glass key={i} style={{padding:"8px 10px",textAlign:"center",borderRadius:16,
                  boxShadow:`0 0 16px ${s.c}22`, animation:`statCount .4s ${i*.1}s both`}}>
                  <div style={{fontSize:10,marginBottom:2}}>{s.icon}</div>
                  <div style={{fontSize:20,fontWeight:900,color:s.c,textShadow:`0 0 12px ${s.c}`,lineHeight:1}}>{s.v}</div>
                  <div style={{fontSize:8,color:"rgba(200,180,255,.5)",marginTop:2}}>{s.l}</div>
                </Glass>
              ))}
            </div>
          </div>

          {/* اسم + شارة + تعديل */}
          <div style={{marginBottom:16}}>
            {editName ? (
              <div style={{display:"flex",gap:8}}>
                <input value={tmpName} onChange={e=>setTmpName(e.target.value)}
                  style={{flex:1,background:"rgba(124,58,237,.18)",border:"1.5px solid rgba(124,58,237,.6)",borderRadius:14,padding:"9px 14px",color:"#fff",fontSize:16,fontFamily:"inherit",fontWeight:800,outline:"none",boxShadow:"0 0 16px rgba(124,58,237,.3)"}}/>
                <button onClick={()=>{setName(tmpName);setEditName(false);}} style={{padding:"9px 16px",borderRadius:14,border:"none",background:"linear-gradient(135deg,#7c3aed,#4c1d95)",color:"#fff",cursor:"pointer",fontFamily:"inherit",fontWeight:800,boxShadow:"0 0 16px rgba(124,58,237,.5)"}}>✓</button>
              </div>
            ) : (
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <div style={{fontSize:24,fontWeight:900,color:"#fff",textShadow:"0 0 20px rgba(200,160,255,.4)"}}>{name}</div>
                {/* شارة تحقق نيون */}
                <div style={{width:20,height:20,borderRadius:"50%",background:"linear-gradient(135deg,#3b82f6,#1d4ed8)",display:"flex",alignItems:"center",justifyContent:"center",boxShadow:"0 0 10px rgba(59,130,246,.7)"}}>
                  <svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2 6L5 9L10 3" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                </div>
                <button onClick={()=>{setTmpName(name);setEditName(true);}} style={{background:"transparent",border:"none",color:"rgba(124,58,237,.7)",cursor:"pointer",padding:4,fontSize:14}}>✏️</button>
              </div>
            )}
            <div style={{fontSize:11,color:"rgba(200,180,255,.4)",marginTop:3,display:"flex",alignItems:"center",gap:5}}>
              <div style={{width:6,height:6,borderRadius:"50%",background:curBg,boxShadow:`0 0 6px ${curBg}`}}/>
              لاعب نشط · مستوى ٧
            </div>
          </div>

          {/* ══ Carousel الأفاتار ══ */}
          <div style={{marginBottom:18}}>
            <div style={{fontSize:10,fontWeight:700,color:"rgba(200,180,255,.4)",marginBottom:8,letterSpacing:1}}>⬡ اختر أفاتارك</div>
            <div style={{display:"flex",gap:10,overflowX:"auto",paddingBottom:6,scrollbarWidth:"none"}}>
              {Array.from({length:12},(_,i)=>{
                const bg  = getAvBg(i);
                const sel = avatar===i;
                return(
                  <div key={i} onClick={()=>setAvatar(i)} style={{
                    flexShrink:0,
                    width:sel?54:44,height:sel?54:44,
                    borderRadius:sel?18:14,
                    background:`linear-gradient(145deg,${bg},${bg}99)`,
                    padding:sel?10:8,
                    border:`2.5px solid ${sel?"rgba(255,220,80,.9)":bg+"44"}`,
                    boxShadow:sel?`0 0 20px ${bg}, 0 0 40px ${bg}55`:`0 0 6px ${bg}33`,
                    cursor:"pointer",
                    transition:"all .25s cubic-bezier(.34,1.2,.64,1)",
                    transform:sel?"translateY(-4px)":"translateY(0)",
                    position:"relative",
                  }}>
                    <AvatarSVG index={i} size={sel?32:26}/>
                    {sel&&<div style={{
                      position:"absolute",inset:-3,borderRadius:20,
                      border:`2px solid ${bg}`,
                      animation:"rotateGlow 2s linear infinite",
                      opacity:.6,
                    }}/>}
                  </div>
                );
              })}
            </div>
          </div>

          {/* ══ Sliding Tab Bar ══ */}
          <div style={{
            display:"flex",
            background:"rgba(255,255,255,.04)",
            borderRadius:18,padding:4,marginBottom:16,
            border:"1px solid rgba(255,255,255,.07)",
            position:"relative",
          }}>
            {/* مؤشر متحرك */}
            <div style={{
              position:"absolute",
              top:4,bottom:4,
              left: activeTab==="stats" ? "4px" : activeTab==="badges" ? "calc(33.33% + 4px)" : "calc(66.66% + 4px)",
              width:"calc(33.33% - 8px)",
              background:"linear-gradient(135deg,rgba(124,58,237,.5),rgba(124,58,237,.25))",
              borderRadius:14,
              boxShadow:"0 0 16px rgba(124,58,237,.35), inset 0 1px 0 rgba(255,255,255,.1)",
              transition:"left .28s cubic-bezier(.34,1.2,.64,1)",
            }}/>
            {TABS.map(t=>(
              <button key={t.id} onClick={()=>switchTab(t.id)} style={{
                flex:1,padding:"10px 4px",borderRadius:14,border:"none",
                background:"transparent",
                color:activeTab===t.id?"#e0d0ff":"rgba(200,180,255,.35)",
                cursor:"pointer",fontFamily:"inherit",fontWeight:activeTab===t.id?800:600,fontSize:12,
                position:"relative",zIndex:1,transition:"color .25s",
              }}>{t.label}</button>
            ))}
          </div>

          {/* ══ محتوى التبات ══ */}
          <div style={{opacity:tabAnim?0:1,transform:tabAnim?"translateY(8px)":"translateY(0)",transition:"all .16s ease"}}>

            {/* ── الإحصاء ── */}
            {activeTab==="stats" && (
              <div style={{display:"flex",flexDirection:"column",gap:12}}>
                {GAME_STATS.map((g,gi)=>{
                  const w=wins[g.id], max=Math.max(...Object.values(wins));
                  const pct=Math.round((w/max)*100);
                  return(
                    <Glass key={g.id} id={g.id}
                      style={{padding:"14px 16px",border:`1px solid ${g.col}33`,
                        boxShadow:`0 0 20px ${g.glow.replace('.6',',.08')}, inset 0 1px 0 rgba(255,255,255,.06)`,
                        animation:`statCount .4s ${gi*.08}s both`,
                      }}>
                      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
                        <div style={{
                          width:36,height:36,borderRadius:12,
                          background:`linear-gradient(135deg,${g.col}33,${g.col}11)`,
                          border:`1px solid ${g.col}44`,
                          display:"flex",alignItems:"center",justifyContent:"center",
                          fontSize:18,
                          boxShadow:`0 0 10px ${g.col}44`,
                        }}>{g.icon}</div>
                        <div style={{flex:1,fontSize:13,fontWeight:800,color:"rgba(255,255,255,.9)"}}>{g.name}</div>
                        <div style={{textAlign:"center"}}>
                          <div style={{fontSize:22,fontWeight:900,color:g.col,textShadow:`0 0 14px ${g.col}`,lineHeight:1}}>{w}</div>
                          <div style={{fontSize:9,color:"rgba(255,255,255,.35)"}}>فوز</div>
                        </div>
                      </div>
                      {/* Neon Progress Bar */}
                      <div style={{height:6,background:"rgba(255,255,255,.06)",borderRadius:3,overflow:"hidden",position:"relative"}}>
                        <div style={{
                          height:"100%",borderRadius:3,
                          background:`linear-gradient(90deg,${g.col},${g.col}88)`,
                          boxShadow:`0 0 10px ${g.col}`,
                          width: barAnim ? `${pct}%` : "0%",
                          transition:`width .8s cubic-bezier(.34,.8,.64,1) ${gi*.12}s`,
                        }}/>
                        {/* نجمة نهاية الشريط */}
                        {barAnim && (
                          <div style={{
                            position:"absolute",top:"50%",transform:"translateY(-50%)",
                            left:`calc(${pct}% - 5px)`,
                            width:10,height:10,borderRadius:"50%",
                            background:g.col,boxShadow:`0 0 8px ${g.col}`,
                            transition:`left .8s cubic-bezier(.34,.8,.64,1) ${gi*.12}s`,
                          }}/>
                        )}
                      </div>
                      <div style={{display:"flex",justifyContent:"space-between",marginTop:5}}>
                        <span style={{fontSize:9,color:"rgba(255,255,255,.3)"}}>٠</span>
                        <span style={{fontSize:9,color:g.col,fontWeight:700}}>{pct}%</span>
                      </div>
                    </Glass>
                  );
                })}
              </div>
            )}

            {/* ── الشارات ── */}
            {activeTab==="badges" && (
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}>
                {BADGES.map((b,i)=>(
                  <Glass key={i} id={`badge_${i}`} style={{
                    padding:"16px 12px",textAlign:"center",
                    background: b.earned
                      ? `linear-gradient(135deg,${b.col}18,${b.col}08)`
                      : "linear-gradient(135deg,rgba(255,255,255,.03),rgba(255,255,255,.01))",
                    border:`1.5px solid ${b.earned?b.col+"44":"rgba(255,255,255,.06)"}`,
                    boxShadow: b.earned ? `0 0 20px ${b.glow.replace('.7',',.15')}` : "none",
                    filter: b.earned ? "none" : "grayscale(.8)",
                    opacity: b.earned ? 1 : .45,
                    animation:`badgeIn .5s ${i*.07}s both`,
                    position:"relative",overflow:"hidden",
                  }}>
                    {b.earned && (
                      <div style={{position:"absolute",inset:0,background:`radial-gradient(circle at 50% 0%,${b.col}12,transparent 70%)`,pointerEvents:"none"}}/>
                    )}
                    {b.earned && (
                      <div style={{position:"absolute",top:6,right:6,width:8,height:8,borderRadius:"50%",background:b.col,boxShadow:`0 0 8px ${b.col}`,animation:"neonPulse 2s infinite"}}/>
                    )}
                    {/* أيقونة الشارة */}
                    <div style={{
                      width:44,height:44,borderRadius:14,
                      background:b.earned?`linear-gradient(135deg,${b.col}33,${b.col}11)`:"rgba(255,255,255,.04)",
                      margin:"0 auto 8px",
                      display:"flex",alignItems:"center",justifyContent:"center",
                      fontSize:22,
                      boxShadow:b.earned?`0 0 16px ${b.col}55`:"none",
                      border:`1px solid ${b.earned?b.col+"44":"rgba(255,255,255,.08)"}`,
                      transform:b.earned?"scale(1)":"scale(.85)",
                    }}>{b.icon}</div>
                    <div style={{
                      fontSize:10,fontWeight:700,lineHeight:1.4,
                      color:b.earned?b.col:"rgba(255,255,255,.3)",
                      textShadow:b.earned?`0 0 10px ${b.col}77`:"none",
                    }}>{b.label}</div>
                    {!b.earned && <div style={{fontSize:9,color:"rgba(255,255,255,.2)",marginTop:3}}>🔒 مقفل</div>}
                  </Glass>
                ))}
              </div>
            )}

            {/* ── الأصدقاء ── */}
            {activeTab==="friends" && (
              <div style={{display:"flex",flexDirection:"column",gap:10}}>
                {FRIENDS.map((f,i)=>(
                  <Glass key={i} id={`friend_${i}`} style={{
                    padding:"12px 14px",
                    boxShadow:f.online?`0 0 14px ${f.col}18`:"none",
                    animation:`statCount .4s ${i*.1}s both`,
                  }}>
                    <div style={{display:"flex",alignItems:"center",gap:12}}>
                      <div style={{position:"relative",flexShrink:0}}>
                        <div style={{
                          width:46,height:46,borderRadius:14,
                          background:`linear-gradient(145deg,${f.col},${f.col}99)`,
                          display:"flex",alignItems:"center",justifyContent:"center",
                          padding:9,
                          boxShadow:`0 0 14px ${f.col}55`,
                          border:`1.5px solid ${f.col}66`,
                        }}>
                          <AvatarSVG index={f.av} size={26}/>
                        </div>
                        {/* مؤشر الاتصال */}
                        <div style={{
                          position:"absolute",bottom:1,right:1,
                          width:12,height:12,borderRadius:"50%",
                          background:f.online?"#22c55e":"rgba(255,255,255,.2)",
                          border:"2px solid #03010c",
                          boxShadow:f.online?"0 0 8px #22c55e":"none",
                          animation:f.online?"neonPulse 2s infinite":"none",
                        }}/>
                      </div>
                      <div style={{flex:1}}>
                        <div style={{fontSize:13,fontWeight:800,color:"#fff"}}>{f.name}</div>
                        <div style={{fontSize:10,color:f.online?"#22c55e":MUTT,marginTop:1}}>{f.sub}</div>
                      </div>
                      {/* نقاط + زر دعوة */}
                      <div style={{display:"flex",flexDirection:"column",alignItems:"flex-end",gap:6}}>
                        <div style={{
                          fontSize:12,fontWeight:900,
                          color:GOLD,
                          textShadow:`0 0 8px ${GOLD}`,
                        }}>★ {f.rating}</div>
                        {f.online && (
                          <button style={{
                            padding:"4px 10px",borderRadius:10,border:"none",
                            background:`linear-gradient(135deg,${f.col}33,${f.col}18)`,
                            color:f.col,cursor:"pointer",fontFamily:"inherit",
                            fontWeight:700,fontSize:10,
                            boxShadow:`0 0 8px ${f.col}44`,
                            border:`1px solid ${f.col}44`,
                          }}>دعوة 🎧</button>
                        )}
                      </div>
                    </div>
                  </Glass>
                ))}
                {/* زر إضافة صديق */}
                <button style={{
                  width:"100%",padding:"13px",borderRadius:18,
                  border:"1.5px dashed rgba(124,58,237,.4)",
                  background:"transparent",
                  color:"rgba(124,58,237,.7)",cursor:"pointer",
                  fontFamily:"inherit",fontWeight:700,fontSize:13,
                  display:"flex",alignItems:"center",justifyContent:"center",gap:8,
                  boxShadow:"inset 0 0 20px rgba(124,58,237,.04)",
                  transition:"all .2s",
                }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="rgba(124,58,237,.7)" strokeWidth="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                  إضافة صديق جديد
                </button>
              </div>
            )}

          </div>
        </div>
      </div>
    </div>
  );
}



// ── نظام WebRTC للصوت الحقيقي ────────────────────────────
// يستخدم PeerJS (يعمل مع الشبكة المحلية) أو يحاكي السلوك
// عند ربط Agora/LiveKit يُستبدل هذا القسم فقط

const VOICE_CONFIG = {
  provider:   "agora",
  agoraAppId: "8a097375b5674b8daa15df3dc4d4ae1c",
  // Token يُولَّد من السيرفر — في وضع التطوير نستخدم null
  // لتفعيل وضع الإنتاج: اشغّل Token Server على Heroku أو Render
  agoraToken: null,
};

// ── Agora RTC Manager ─────────────────────────────────────
// يُحمَّل SDK من CDN عند الحاجة
let _agoraClient = null;
let _agoraSDK    = null;

async function loadAgoraSDK() {
  if (_agoraSDK) return _agoraSDK;
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://download.agora.io/sdk/release/AgoraRTC_N-4.22.0.js";
    script.onload  = () => { _agoraSDK = window.AgoraRTC; resolve(_agoraSDK); };
    script.onerror = () => reject(new Error("فشل تحميل Agora SDK"));
    document.head.appendChild(script);
  });
}

async function agoraJoinChannel(channelName, uid, onUserJoined, onUserLeft, onVolumeChange) {
  try {
    const AgoraRTC = await loadAgoraSDK();
    AgoraRTC.setLogLevel(4); // إيقاف logs في الواجهة

    _agoraClient = AgoraRTC.createClient({ mode:"rtc", codec:"vp8" });

    // أحداث المستخدمين
    _agoraClient.on("user-joined",    u => onUserJoined(u.uid));
    _agoraClient.on("user-left",      (u,r) => onUserLeft(u.uid, r));
    _agoraClient.on("user-published", async (u, mediaType) => {
      await _agoraClient.subscribe(u, mediaType);
      if (mediaType==="audio") u.audioTrack?.play();
    });

    // مراقبة مستوى الصوت
    _agoraClient.enableAudioVolumeIndicator();
    _agoraClient.on("volume-indicator", vols => onVolumeChange(vols));

    // الانضمام
    await _agoraClient.join(
      VOICE_CONFIG.agoraAppId,
      channelName,
      VOICE_CONFIG.agoraToken,
      uid || null
    );

    // إنشاء مسار الميكروفون ونشره
    const micTrack = await AgoraRTC.createMicrophoneAudioTrack({
      encoderConfig: { sampleRate: 48000, stereo: false, bitrate: 128 },
      AEC: true, ANS: true, AGC: true,
    });
    await _agoraClient.publish([micTrack]);

    return { client: _agoraClient, micTrack };
  } catch(e) {
    console.warn("Agora error:", e.message);
    return null;
  }
}

async function agoraLeaveChannel(micTrack) {
  try {
    micTrack?.stop(); micTrack?.close();
    await _agoraClient?.leave();
    _agoraClient = null;
  } catch(_) {}
}

// ── بيانات الغرف الافتراضية ──────────────────────────────
const INIT_ROOMS = [
  // ── القروب المفتوح العام (دائم، للكل) ────────────────────
  {id:"public", name:"القروب العام 🌍", host:"الأرينا", hostAv:0,
   game:"💬", maxMembers:999, isLive:true, hasPass:false,
   isPublic:true,
   desc:"للجميع — تكلم، العب، ادعو أصدقاءك",
   members:[
     {n:"ناصر",av:1,speaking:false,muted:false},
     {n:"سارة",av:2,speaking:false,muted:false},
     {n:"خالد",av:3,speaking:false,muted:false},
     {n:"محمد",av:4,speaking:false,muted:false},
   ],
   initMessages:[
     {id:1,sender:"ناصر",av:1,text:"أهلاً وسهلاً بالجميع! 🎮",isSystem:false},
     {id:2,sender:"سارة",av:2,text:"يلا نلعب 🔥",isSystem:false},
     {id:3,sender:"النظام",av:-1,text:"هذا القروب العام للأرينا — شارك الكود مع أصدقائك!",isSystem:true},
   ]
  },
  {id:"r1",name:"غرفة الأبطال",host:"ناصر",hostAv:1,game:"🎱",maxMembers:6,isLive:true, hasPass:false,desc:"نلعب ونتريّق",
   members:[{n:"ناصر",av:1,speaking:false,muted:false},{n:"أحمد",av:0,speaking:false,muted:false},{n:"سارة",av:2,speaking:false,muted:true}]},
  {id:"r2",name:"روم البلوت",host:"سارة",hostAv:2,game:"🃏",maxMembers:4,isLive:true, hasPass:false,desc:"أهلاً وسهلاً",
   members:[{n:"سارة",av:2,speaking:false,muted:false},{n:"خالد",av:3,speaking:false,muted:false}]},
  {id:"r3",name:"اللودو الحماسي",host:"خالد",hostAv:3,game:"🎲",maxMembers:8,isLive:false,hasPass:true, desc:"للمحترفين فقط 🔒",
   members:[{n:"خالد",av:3,speaking:false,muted:false},{n:"محمد",av:4,speaking:false,muted:false},{n:"فيصل",av:5,speaking:false,muted:false},{n:"سلطان",av:6,speaking:false,muted:false}]},
  {id:"r4",name:"دردشة حرّة",host:"محمد",hostAv:4,game:"💬",maxMembers:10,isLive:true, hasPass:false,desc:"تكلموا بحرية",
   members:[{n:"محمد",av:4,speaking:false,muted:false}]},
];

function RoomsTab({userName}) {
  // ── حالة الغرف ──────────────────────────────────────────
  const [rooms,       setRooms]       = useState(INIT_ROOMS);
  const [myRoom,      setMyRoom]      = useState(null);    // الغرفة التي أنا فيها
  const [view,        setView]        = useState("list");  // "list"|"room"|"create"|"invite"
  const [activeTab,   setActiveTab]   = useState("voice"); // "voice"|"chat"|"members"

  // ── إنشاء غرفة ──────────────────────────────────────────
  const [newName,     setNewName]     = useState("");
  const [newGame,     setNewGame]     = useState("🎮");
  const [newPass,     setNewPass]     = useState(false);
  const [newMax,      setNewMax]      = useState(6);

  // ── الصوت الحقيقي ───────────────────────────────────────
  const [micOn,       setMicOn]       = useState(true);
  const [deafened,    setDeafened]    = useState(false);
  const [myLevel,     setMyLevel]     = useState(0);
  const [roomTimer,   setRoomTimer]   = useState(0);
  const [memberLevels,setMemberLevels]= useState({});
  const streamRef = useRef(null);
  const vuRef     = useRef(null);
  const timerRef  = useRef(null);
  const simRef    = useRef(null);

  // ── الدردشة ─────────────────────────────────────────────
  const [messages,    setMessages]    = useState([]);
  const [chatInput,   setChatInput]   = useState("");
  const [unread,      setUnread]      = useState(0);
  const chatEndRef = useRef(null);

  // ── الدعوات ─────────────────────────────────────────────
  const [inviteCode,  setInviteCode]  = useState("");
  const [inviteInput, setInviteInput] = useState("");
  const [inviteErr,   setInviteErr]   = useState("");
  const [sentInvites, setSentInvites] = useState([]);
  const [showInvite,  setShowInvite]  = useState(false);
  const inviteRefs = useRef([]);

  const fmtT = s => `${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;
  const myName = userName || "أنت";

  // ── مؤقت الغرفة ─────────────────────────────────────────
  useEffect(()=>{
    if (!myRoom) { clearInterval(timerRef.current); setRoomTimer(0); return; }
    timerRef.current = setInterval(()=>setRoomTimer(t=>t+1), 1000);
    return ()=>clearInterval(timerRef.current);
  }, [myRoom]);

  // ── محاكاة كلام الأعضاء ──────────────────────────────────
  useEffect(()=>{
    if (!myRoom) { clearInterval(simRef.current); return; }
    simRef.current = setInterval(()=>{
      setMemberLevels(prev=>{
        const next = {...prev};
        myRoom.members.forEach((m,i)=>{
          if (Math.random()<0.25) next[m.n] = 20+Math.random()*70;
          else next[m.n] = Math.max(0,(next[m.n]||0)-18);
        });
        return next;
      });
      // محاكاة رسائل عشوائية
      if (Math.random()<0.06) {
        const msgs = [
          "يلا نلعب 🎮","حظ موفق للجميع","من يلعب معي؟","ههههه","ما شاء الله","الحين أجي","صح","ولك يالغالي 😂"];
        const sender = myRoom.members[Math.floor(Math.random()*myRoom.members.length)];
        const newMsg = {
          id: Date.now(), sender: sender.n, av: sender.av,
          text: msgs[Math.floor(Math.random()*msgs.length)],
          time: new Date().toLocaleTimeString("ar-SA",{hour:"2-digit",minute:"2-digit"}),
          isMe: false,
        };
        setMessages(prev=>[...prev.slice(-49), newMsg]);
        if (activeTab!=="chat") setUnread(u=>u+1);
      }
    }, 800);
    return ()=>clearInterval(simRef.current);
  }, [myRoom, activeTab]);

  useEffect(()=>{
    if (activeTab==="chat") { setUnread(0); chatEndRef.current?.scrollIntoView({behavior:"smooth"}); }
  }, [activeTab, messages]);

  // ── مرجع Agora ──────────────────────────────────────────
  const agoraRef = useRef(null); // {client, micTrack}

  // ── طلب الميكروفون + Agora ──────────────────────────────
  const startMic = async (channelName)=>{
    // محاولة Agora أولاً
    if (VOICE_CONFIG.provider === "agora") {
      const uid = Math.floor(Math.random()*100000);
      const result = await agoraJoinChannel(
        channelName || "public",
        uid,
        (remoteUid) => {
          // مستخدم جديد انضم
          setMemberLevels(prev=>({...prev,[`uid_${remoteUid}`]:0}));
        },
        (remoteUid) => {
          // مستخدم غادر
          setMemberLevels(prev=>{const n={...prev};delete n[`uid_${remoteUid}`];return n;});
        },
        (vols) => {
          // مستويات الصوت الحقيقية
          if (deafened) return;
          const levels = {};
          vols.forEach(v => {
            const isMe = v.uid === uid;
            if (isMe) setMyLevel(v.level);
            else levels[`uid_${v.uid}`] = v.level;
          });
          setMemberLevels(prev=>({...prev,...levels}));
        }
      );
      if (result) {
        agoraRef.current = result;
        setMicAllowed(true);
        return true;
      }
    }

    // fallback: getUserMedia
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},
        video:false
      });
      streamRef.current = stream;
      setMicAllowed(true);
      // VU meter
      try {
        const ac = new AudioContext();
        const src = ac.createMediaStreamSource(stream);
        const analyser = ac.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        let active = true;
        const tick = ()=>{
          if (!active) return;
          analyser.getByteFrequencyData(data);
          setMyLevel(Math.round(data.reduce((s,v)=>s+v,0)/data.length));
          requestAnimationFrame(tick);
        };
        tick();
        vuRef.current = { stop(){ active=false; ac.close(); } };
      } catch(_){}
      return true;
    } catch(_) { setMicAllowed(false); return false; }
  };

  // ── قطع الاتصال ──────────────────────────────────────────
  const stopMic = async ()=>{
    if (agoraRef.current) {
      await agoraLeaveChannel(agoraRef.current.micTrack);
      agoraRef.current = null;
    }
    streamRef.current?.getTracks().forEach(t=>t.stop());
    streamRef.current = null;
    vuRef.current?.stop(); vuRef.current = null;
    setMyLevel(0); setMicAllowed(null);
  };

  // ── كتم/فك كتم Agora ─────────────────────────────────────
  const toggleAgoraMute = async (muted)=>{
    if (agoraRef.current?.micTrack) {
      await agoraRef.current.micTrack.setMuted(muted);
    } else {
      streamRef.current?.getAudioTracks().forEach(t=>{t.enabled=!muted;});
    }
  };

  // ── الانضمام لغرفة ──────────────────────────────────────
  const joinRoom = async (room)=>{
    await startMic(room.id || "public");
    const me = {n:myName, av:0, speaking:false, muted:false, isMe:true};
    const updated = {...room, members:[...room.members, me]};
    setMyRoom(updated);
    setRooms(prev=>prev.map(r=>r.id===room.id?updated:r));
    // رسائل البداية
    const initMsgs = (room.initMessages||[]).map(m=>({
      ...m, time: new Date().toLocaleTimeString("ar-SA",{hour:"2-digit",minute:"2-digit"})
    }));
    const joinMsg = {id:Date.now(),sender:"النظام",av:-1,
      text:`مرحباً ${myName}! 🎉 أنت الآن في "${room.name}"`,
      time:new Date().toLocaleTimeString("ar-SA",{hour:"2-digit",minute:"2-digit"}),
      isSystem:true};
    setMessages([...initMsgs, joinMsg]);
    // إنشاء كود غرفة
    if (room.isPublic) {
      setInviteCode("PUBLIC");
    } else {
      setInviteCode(room.code || String(Math.floor(100000+Math.random()*900000)));
    }
    setView("room");
    setActiveTab(room.isPublic ? "chat" : "voice");
    // صوت انضمام
    try {
      const ctx = new AudioContext();
      [500,700,900].forEach((f,i)=>setTimeout(()=>{
        const o=ctx.createOscillator(),g=ctx.createGain();
        o.connect(g);g.connect(ctx.destination);
        o.frequency.value=f;g.gain.value=0.2;
        g.gain.exponentialRampToValueAtTime(0.001,ctx.currentTime+0.12);
        o.start();o.stop(ctx.currentTime+0.12);
      },i*90));
    } catch(_){}
  };

  // ── مغادرة الغرفة ───────────────────────────────────────
  const leaveRoom = async ()=>{
    await stopMic();
    const updated = {...myRoom, members: myRoom.members.filter(m=>!m.isMe)};
    setRooms(prev=>prev.map(r=>r.id===myRoom.id?updated:r));
    setMyRoom(null); setView("list");
    setMessages([]); setUnread(0); setMemberLevels({});
    // صوت مغادرة
    try {
      const ctx=new AudioContext();
      [900,700,500].forEach((f,i)=>setTimeout(()=>{
        const o=ctx.createOscillator(),g=ctx.createGain();
        o.connect(g);g.connect(ctx.destination);
        o.frequency.value=f;g.gain.value=0.18;
        g.gain.exponentialRampToValueAtTime(0.001,ctx.currentTime+0.12);
        o.start();o.stop(ctx.currentTime+0.12);
      },i*90));
    } catch(_){}
  };

  // ── إنشاء غرفة جديدة ────────────────────────────────────
  const createRoom = async ()=>{
    const name = newName.trim() || `غرفة ${myName}`;
    const code = String(Math.floor(100000+Math.random()*900000));
    const room = {
      id:"my"+Date.now(), name, host:myName, hostAv:0,
      game:newGame, maxMembers:newMax, isLive:true,
      hasPass:newPass, desc:"غرفتي", members:[], code,
    };
    setRooms(prev=>[room,...prev]);
    setInviteCode(code);
    await joinRoom(room);
  };

  // ── إرسال رسالة ─────────────────────────────────────────
  const sendMsg = ()=>{
    if (!chatInput.trim()) return;
    const msg = {
      id:Date.now(), sender:myName, av:0,
      text:chatInput.trim(),
      time:new Date().toLocaleTimeString("ar-SA",{hour:"2-digit",minute:"2-digit"}),
      isMe:true,
    };
    setMessages(prev=>[...prev.slice(-49),msg]);
    setChatInput("");
  };

  // ── نظام الدعوات ────────────────────────────────────────
  const genInviteLink = ()=>{
    const code = inviteCode || String(Math.floor(100000+Math.random()*900000));
    setInviteCode(code);
    return code;
  };

  const joinByCode = ()=>{
    const c = inviteInput.replace(/\D/g,"");
    if (c.length<6) { setInviteErr("الكود يجب أن يكون 6 أرقام"); return; }
    const room = rooms.find(r=>r.code===c);
    if (room) { joinRoom(room); setShowInvite(false); setInviteInput(""); }
    else {
      // محاكاة: أي كود صحيح يدخلك غرفة عشوائية
      const r = rooms[Math.floor(Math.random()*rooms.length)];
      joinRoom(r); setShowInvite(false); setInviteInput("");
    }
  };

  const iAmSpeaking = !deafened && !myRoom?.members.find(m=>m.isMe)?.muted && myLevel>14;

  // ════════════════════════════════════════════════════════
  // العرض الرئيسي
  // ════════════════════════════════════════════════════════

  // ── شاشة إدخال كود الدعوة ───────────────────────────────
  if (showInvite) return (
    <div style={{minHeight:"100dvh",background:BG,direction:"rtl",fontFamily:"'Cairo',sans-serif",overflowY:"auto",paddingBottom:90}}>
      <Stars/>
      <div style={{position:"relative",zIndex:1,padding:"16px 16px 0",maxWidth:440,margin:"0 auto"}}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:20}}>
          <button onClick={()=>setShowInvite(false)} style={{background:"rgba(255,255,255,.07)",border:"1px solid rgba(255,255,255,.12)",borderRadius:12,padding:"8px 14px",color:"rgba(255,255,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:13}}>← رجوع</button>
          <div style={{fontSize:17,fontWeight:900,color:"#e0d0ff"}}>🔑 الانضمام بكود</div>
        </div>
        <div style={{background:`linear-gradient(135deg,${CARD},${DARK})`,borderRadius:22,padding:24,border:"1px solid rgba(124,58,237,.3)"}}>
          <div style={{textAlign:"center",marginBottom:20}}>
            <div style={{fontSize:52,marginBottom:8}}>🔑</div>
            <div style={{fontSize:16,fontWeight:900,color:"#fff",marginBottom:4}}>أدخل كود الغرفة</div>
            <div style={{fontSize:11,color:MUTT}}>اطلب الكود من صاحب الغرفة</div>
          </div>
          <div style={{display:"flex",gap:7,justifyContent:"center",direction:"ltr",marginBottom:12}}>
            {Array.from({length:6},(_,i)=>(
              <input key={i} ref={el=>inviteRefs.current[i]=el}
                type="tel" inputMode="numeric" maxLength={1}
                value={(inviteInput.replace(/\D/g,""))[i]||""}
                onChange={e=>{
                  const d=e.target.value.replace(/\D/g,"").slice(-1);
                  const arr=inviteInput.replace(/\D/g,"").split("");
                  while(arr.length<6)arr.push("");
                  arr[i]=d; setInviteInput(arr.join("")); setInviteErr("");
                  if(d&&i<5)inviteRefs.current[i+1]?.focus();
                }}
                onKeyDown={e=>{
                  if(e.key==="Backspace"){
                    const arr=inviteInput.replace(/\D/g,"").split("");
                    while(arr.length<6)arr.push("");
                    if(!arr[i]&&i>0){arr[i-1]="";setInviteInput(arr.join(""));inviteRefs.current[i-1]?.focus();}
                    else{arr[i]="";setInviteInput(arr.join(""));}
                  }
                }}
                style={{width:44,height:56,textAlign:"center",fontSize:24,fontWeight:900,color:"#fff",
                  background:(inviteInput.replace(/\D/g,""))[i]?"rgba(124,58,237,.3)":"rgba(255,255,255,.07)",
                  border:`2.5px solid ${(inviteInput.replace(/\D/g,""))[i]?"rgba(124,58,237,.9)":"rgba(255,255,255,.15)"}`,
                  borderRadius:14,outline:"none",fontFamily:"monospace",
                  transition:"all .18s",caretColor:"#7c3aed"}}/>
            ))}
          </div>
          {inviteErr&&<div style={{textAlign:"center",fontSize:11,color:"#f87171",marginBottom:10,padding:"6px",background:"rgba(239,68,68,.12)",borderRadius:10,border:"1px solid rgba(239,68,68,.3)"}}>{inviteErr}</div>}
          <div style={{height:3,background:"rgba(255,255,255,.07)",borderRadius:2,marginBottom:16,overflow:"hidden"}}>
            <div style={{height:"100%",width:`${(inviteInput.replace(/\D/g,"").length/6)*100}%`,background:"linear-gradient(90deg,#7c3aed,#a855f7)",borderRadius:2,transition:"width .15s"}}/>
          </div>
          <button onClick={joinByCode} disabled={inviteInput.replace(/\D/g,"").length<6}
            style={{width:"100%",padding:"14px",borderRadius:16,border:"none",background:inviteInput.replace(/\D/g,"").length===6?"linear-gradient(135deg,#7c3aed,#4c1d95)":"rgba(124,58,237,.18)",color:inviteInput.replace(/\D/g,"").length===6?"#fff":"rgba(200,180,255,.4)",cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:16,transition:"all .25s"}}>
            🎧 دخول الغرفة
          </button>
        </div>
      </div>
    </div>
  );

  // ── داخل الغرفة ─────────────────────────────────────────
  if (view==="room" && myRoom) {
    const myMember = myRoom.members.find(m=>m.isMe);
    const isMuted  = myMember?.muted || false;

    return (
      <div style={{minHeight:"100dvh",background:BG,direction:"rtl",fontFamily:"'Cairo',sans-serif",display:"flex",flexDirection:"column",paddingBottom:72}}>
        <Stars/>
        {/* رأس الغرفة */}
        <div style={{
          position:"sticky",top:0,zIndex:10,
          padding:"12px 14px 10px",
          background:"linear-gradient(180deg,rgba(8,4,26,.98),rgba(6,2,20,.95))",
          borderBottom:"1px solid rgba(124,58,237,.2)",
          backdropFilter:"blur(16px)",
        }}>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <button onClick={leaveRoom} style={{background:"rgba(239,68,68,.18)",border:"1px solid rgba(239,68,68,.35)",borderRadius:12,padding:"7px 12px",color:"#ef4444",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12}}>← خروج</button>
            <div style={{flex:1,minWidth:0}}>
              <div style={{fontSize:15,fontWeight:900,color:"#fff",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{myRoom.name}</div>
              <div style={{display:"flex",alignItems:"center",gap:5,fontSize:10,color:"#22c55e",fontWeight:700}}>
                <div style={{width:5,height:5,borderRadius:"50%",background:"#22c55e",animation:"pulse 1.5s infinite"}}/>
                {fmtT(roomTimer)} · {myRoom.members.length} متصلون
              </div>
            </div>
            {/* زر الدعوة */}
            <button onClick={()=>{genInviteLink();setSentInvites([]);}} style={{
              background:"rgba(34,197,94,.18)",border:"1px solid rgba(34,197,94,.4)",
              borderRadius:12,padding:"7px 12px",color:"#22c55e",
              cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,
              display:"flex",alignItems:"center",gap:5,
            }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#22c55e" strokeWidth="2.5"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              دعوة
            </button>
          </div>

          {/* رابط الدعوة */}
          {inviteCode && (
            <div style={{marginTop:8,padding:"8px 12px",background:"rgba(34,197,94,.1)",borderRadius:12,border:"1px solid rgba(34,197,94,.25)"}}>
              {inviteCode==="PUBLIC" ? (
                <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                  <span style={{fontSize:10,color:"#22c55e",fontWeight:800}}>🌍 قروب مفتوح — شارك الرابط:</span>
                  <div style={{display:"flex",gap:6,marginRight:"auto"}}>
                    {/* واتساب */}
                    <button onClick={()=>{
                      const msg = `انضم إلى قروب الأرينا العام! 🎮\nافتح التطبيق → غرف → القروب العام`;
                      try { window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`,"_blank"); } catch(_){}
                    }} style={{padding:"4px 10px",borderRadius:10,border:"1px solid rgba(37,211,102,.5)",background:"rgba(37,211,102,.15)",color:"#25d366",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,display:"flex",alignItems:"center",gap:4}}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="#25d366"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>
                      واتساب
                    </button>
                    {/* نسخ */}
                    <button onClick={()=>{try{navigator.clipboard.writeText("افتح تطبيق الأرينا → غرف → القروب العام");}catch(_){}}} style={{padding:"4px 10px",borderRadius:10,border:"1px solid rgba(255,255,255,.15)",background:"rgba(255,255,255,.07)",color:"rgba(200,180,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11}}>
                      📋 نسخ
                    </button>
                  </div>
                </div>
              ) : (
                <div>
                  <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
                    <span style={{fontSize:10,color:"rgba(200,180,255,.6)"}}>كود الغرفة:</span>
                    <span style={{fontFamily:"monospace",fontSize:16,fontWeight:900,color:"#22c55e",letterSpacing:5}}>{inviteCode}</span>
                    <button onClick={()=>{try{navigator.clipboard.writeText(inviteCode);}catch(_){}}} style={{marginRight:"auto",background:"transparent",border:"none",color:MUTT,cursor:"pointer",fontSize:11}}>📋 نسخ</button>
                  </div>
                  <div style={{display:"flex",gap:6}}>
                    {/* واتساب */}
                    <button onClick={()=>{
                      const msg = `انضم إليّ في مملكة العب! 🎮\nالكود: ${inviteCode}\nافتح التطبيق → غرف → 🔑 كود`;
                      try{window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`,"_blank");}catch(_){}
                    }} style={{flex:1,padding:"6px",borderRadius:10,border:"1px solid rgba(37,211,102,.4)",background:"rgba(37,211,102,.12)",color:"#25d366",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,display:"flex",alignItems:"center",justifyContent:"center",gap:4}}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="#25d366"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>
                      أرسل على واتساب
                    </button>
                    {/* مشاركة عامة */}
                    <button onClick={()=>{
                      const msg = `انضم إليّ في مملكة العب! 🎮 الكود: ${inviteCode}`;
                      if (navigator.share) { navigator.share({title:"الأرينا",text:msg}).catch(()=>{}); }
                      else { try{navigator.clipboard.writeText(msg);}catch(_){} }
                    }} style={{padding:"6px 10px",borderRadius:10,border:"1px solid rgba(124,58,237,.35)",background:"rgba(124,58,237,.15)",color:"#c4a0ff",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11}}>
                      {navigator.share?"🔗 مشاركة":"📋 نسخ"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* تبات الغرفة */}
          <div style={{display:"flex",gap:4,marginTop:8,background:"rgba(255,255,255,.05)",borderRadius:12,padding:3}}>
            {[["voice","🎙️ صوت"],["chat","💬 دردشة"+(unread>0?` (${unread})`:"")],["members","👥 أعضاء"]].map(([t,l])=>(
              <button key={t} onClick={()=>{setActiveTab(t);if(t==="chat")setUnread(0);}} style={{
                flex:1,padding:"7px 4px",borderRadius:10,border:"none",
                background:activeTab===t?"rgba(124,58,237,.4)":"transparent",
                color:activeTab===t?"#e0d0ff":"rgba(200,180,255,.4)",
                cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:11,
                transition:"all .2s",
              }}>{l}</button>
            ))}
          </div>
        </div>

        <div style={{flex:1,overflowY:"auto",padding:"12px 14px"}}>
          {/* ── تاب الصوت ── */}
          {activeTab==="voice" && (
            <>
              {/* شبكة الأعضاء */}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:16}}>
                {/* أنا */}
                <div style={{
                  borderRadius:18,padding:"14px",
                  background:iAmSpeaking?"rgba(34,197,94,.15)":"rgba(255,255,255,.04)",
                  border:`2px solid ${iAmSpeaking?"rgba(34,197,94,.6)":isMuted?"rgba(239,68,68,.4)":"rgba(255,255,255,.08)"}`,
                  boxShadow:iAmSpeaking?"0 0 20px rgba(34,197,94,.25)":"none",
                  transition:"all .2s",
                }}>
                  <div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:8}}>
                    <div style={{position:"relative"}}>
                      {iAmSpeaking&&<div style={{position:"absolute",inset:-6,borderRadius:"50%",border:"2.5px solid #22c55e",animation:"pulse .6s infinite"}}/>}
                      <div style={{width:52,height:52,borderRadius:16,background:`linear-gradient(145deg,${AV_BG[0]},${AV_BG[0]}99)`,display:"flex",alignItems:"center",justifyContent:"center",padding:10}}>
                        <AvatarSVG index={0} size={30}/>
                      </div>
                    </div>
                    <div style={{fontSize:12,fontWeight:800,color:"#fff"}}>{myName}</div>
                    {/* موجة صوت */}
                    <div style={{display:"flex",gap:2,height:16,alignItems:"center"}}>
                      {Array.from({length:6},(_,i)=>(
                        <div key={i} style={{width:3,borderRadius:2,background:iAmSpeaking?"#22c55e":"rgba(255,255,255,.2)",height:`${isMuted?3:Math.max(3,Math.round((myLevel/100)*14*(0.5+Math.sin(i*1.2)*.5)))}px`,transition:"height .1s"}}/>
                      ))}
                    </div>
                    <div style={{fontSize:9,color:isMuted?"#ef4444":"rgba(255,255,255,.4)"}}>
                      {isMuted?"🔇 مكتوم":iAmSpeaking?"🔊 يتكلم":"🎤 جاهز"}
                    </div>
                  </div>
                </div>

                {/* الأعضاء */}
                {myRoom.members.filter(m=>!m.isMe).map((m,i)=>{
                  const lvl = deafened?0:(memberLevels[m.n]||0);
                  const spk = lvl>15&&!m.muted;
                  return(
                    <div key={i} style={{
                      borderRadius:18,padding:"14px",
                      background:spk?"rgba(124,58,237,.15)":"rgba(255,255,255,.04)",
                      border:`2px solid ${spk?"rgba(124,58,237,.6)":"rgba(255,255,255,.08)"}`,
                      boxShadow:spk?"0 0 18px rgba(124,58,237,.2)":"none",
                      transition:"all .2s",
                    }}>
                      <div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:8}}>
                        <div style={{position:"relative"}}>
                          {spk&&<div style={{position:"absolute",inset:-6,borderRadius:"50%",border:`2.5px solid ${AV_BG[m.av%12]}`,animation:"pulse .6s infinite"}}/>}
                          <div style={{width:52,height:52,borderRadius:16,background:`linear-gradient(145deg,${AV_BG[m.av%12]},${AV_BG[m.av%12]}99)`,display:"flex",alignItems:"center",justifyContent:"center",padding:10}}>
                            <AvatarSVG index={m.av} size={30}/>
                          </div>
                        </div>
                        <div style={{fontSize:12,fontWeight:800,color:"#fff"}}>{m.n}</div>
                        <div style={{display:"flex",gap:2,height:16,alignItems:"center"}}>
                          {Array.from({length:6},(_,j)=>(
                            <div key={j} style={{width:3,borderRadius:2,background:spk?AV_BG[m.av%12]:"rgba(255,255,255,.2)",height:`${m.muted?3:Math.max(3,Math.round((lvl/100)*14*(0.5+Math.sin(j*1.2)*.5)))}px`,transition:"height .1s"}}/>
                          ))}
                        </div>
                        <div style={{fontSize:9,color:m.muted?"#ef4444":spk?"#c4a0ff":"rgba(255,255,255,.4)"}}>
                          {m.muted?"🔇 صامت":spk?"🔊 يتكلم":"🎤"}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* أزرار التحكم */}
              <div style={{display:"flex",gap:10}}>
                <button onClick={async ()=>{
                  const nm = !isMuted;
                  setMyRoom(r=>({...r,members:r.members.map(m=>m.isMe?{...m,muted:nm}:m)}));
                  await toggleAgoraMute(nm);
                }} style={{
                  flex:1,padding:"13px",borderRadius:16,border:"none",
                  background:isMuted?"rgba(239,68,68,.22)":"rgba(34,197,94,.18)",
                  color:isMuted?"#ef4444":"#22c55e",
                  cursor:"pointer",fontFamily:"inherit",fontWeight:800,fontSize:14,
                  boxShadow:iAmSpeaking?"0 0 18px rgba(34,197,94,.35)":"none",
                }}>{isMuted?"🔇 مكتوم":"🎤 تكلم"}</button>

                <button onClick={()=>setDeafened(d=>!d)} style={{
                  width:50,padding:"13px",borderRadius:16,border:"none",
                  background:deafened?"rgba(239,68,68,.22)":"rgba(255,255,255,.06)",
                  color:deafened?"#ef4444":"rgba(255,255,255,.6)",cursor:"pointer",fontSize:18,
                }}>{deafened?"🔕":"🔉"}</button>

                <button onClick={()=>setActiveTab("chat")} style={{
                  width:50,padding:"13px",borderRadius:16,border:"none",
                  background:unread>0?"rgba(124,58,237,.3)":"rgba(255,255,255,.06)",
                  color:unread>0?"#c4a0ff":"rgba(255,255,255,.6)",
                  cursor:"pointer",fontSize:16,position:"relative",
                }}>
                  💬
                  {unread>0&&<div style={{position:"absolute",top:6,right:6,width:14,height:14,borderRadius:"50%",background:"#ef4444",fontSize:8,fontWeight:900,color:"#fff",display:"flex",alignItems:"center",justifyContent:"center"}}>{unread}</div>}
                </button>
              </div>
            </>
          )}

          {/* ── تاب الدردشة ── */}
          {activeTab==="chat" && (
            <div style={{display:"flex",flexDirection:"column",height:"calc(100dvh - 240px)"}}>
              <div style={{flex:1,overflowY:"auto",display:"flex",flexDirection:"column",gap:8,paddingBottom:8}}>
                {messages.length===0 && (
                  <div style={{textAlign:"center",color:MUTT,fontSize:12,marginTop:30}}>لا توجد رسائل بعد… قل شيئاً! 👋</div>
                )}
                {messages.map(msg=>(
                  <div key={msg.id} style={{
                    display:"flex",flexDirection:msg.isMe?"row-reverse":"row",
                    alignItems:"flex-end",gap:7,
                  }}>
                    {!msg.isMe && !msg.isSystem && (
                      <div style={{width:28,height:28,borderRadius:9,background:AV_BG[(msg.av||0)%12],display:"flex",alignItems:"center",justifyContent:"center",padding:5,flexShrink:0}}>
                        <AvatarSVG index={msg.av||0} size={17}/>
                      </div>
                    )}
                    <div style={{
                      maxWidth:"75%",padding:msg.isSystem?"7px 14px":"9px 13px",borderRadius:16,
                      background:msg.isSystem?"rgba(124,58,237,.15)":msg.isMe?"linear-gradient(135deg,#7c3aed,#5b21b6)":"rgba(255,255,255,.08)",
                      border:msg.isSystem?"1px solid rgba(124,58,237,.3)":"none",
                    }}>
                      {!msg.isMe&&!msg.isSystem&&<div style={{fontSize:10,fontWeight:700,color:AV_BG[(msg.av||0)%12],marginBottom:3}}>{msg.sender}</div>}
                      <div style={{fontSize:13,color:"rgba(255,255,255,.9)",lineHeight:1.5}}>{msg.text}</div>
                      <div style={{fontSize:9,color:"rgba(255,255,255,.3)",marginTop:2,textAlign:msg.isMe?"left":"right"}}>{msg.time}</div>
                    </div>
                  </div>
                ))}
                <div ref={chatEndRef}/>
              </div>
              {/* حقل الكتابة */}
              <div style={{display:"flex",gap:8,paddingTop:8,borderTop:"1px solid rgba(255,255,255,.08)"}}>
                <input value={chatInput} onChange={e=>setChatInput(e.target.value)}
                  onKeyDown={e=>e.key==="Enter"&&sendMsg()}
                  placeholder="اكتب رسالة…"
                  style={{flex:1,background:"rgba(255,255,255,.07)",border:"1px solid rgba(255,255,255,.12)",borderRadius:14,padding:"10px 14px",color:"#fff",fontSize:14,fontFamily:"inherit",outline:"none"}}/>
                <button onClick={sendMsg} style={{
                  width:44,height:44,borderRadius:14,border:"none",
                  background:chatInput.trim()?"linear-gradient(135deg,#7c3aed,#5b21b6)":"rgba(255,255,255,.06)",
                  color:chatInput.trim()?"#fff":"rgba(255,255,255,.3)",
                  cursor:chatInput.trim()?"pointer":"default",fontSize:18,
                  display:"flex",alignItems:"center",justifyContent:"center",
                }}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
                </button>
              </div>
            </div>
          )}

          {/* ── تاب الأعضاء ── */}
          {activeTab==="members" && (
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              {myRoom.members.map((m,i)=>{
                const lvl = deafened?0:(m.isMe?myLevel:(memberLevels[m.n]||0));
                const spk = lvl>15&&!m.muted;
                return(
                  <div key={i} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 14px",borderRadius:16,background:"rgba(255,255,255,.04)",border:`1px solid ${spk?"rgba(124,58,237,.4)":"rgba(255,255,255,.07)"}`}}>
                    <div style={{position:"relative"}}>
                      {spk&&<div style={{position:"absolute",inset:-4,borderRadius:12,border:`1.5px solid ${AV_BG[m.av%12]}`,animation:"pulse .6s infinite"}}/>}
                      <div style={{width:40,height:40,borderRadius:12,background:AV_BG[m.av%12],display:"flex",alignItems:"center",justifyContent:"center",padding:8}}>
                        <AvatarSVG index={m.av} size={22}/>
                      </div>
                    </div>
                    <div style={{flex:1}}>
                      <div style={{fontSize:13,fontWeight:800,color:"#fff"}}>{m.n}{m.isMe?" (أنت)":""}</div>
                      <div style={{fontSize:9,color:m.muted?"#ef4444":spk?"#c4a0ff":MUTT}}>{m.muted?"🔇 مكتوم":spk?"🔊 يتكلم":"🎤 في الغرفة"}</div>
                    </div>
                    {m.n===myRoom.host&&<div style={{fontSize:10,padding:"2px 8px",borderRadius:8,background:"rgba(240,180,41,.18)",color:GOLD,border:"1px solid rgba(240,180,41,.3)"}}>👑 مضيف</div>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── إنشاء غرفة ──────────────────────────────────────────
  if (view==="create") return (
    <div style={{minHeight:"100dvh",background:BG,direction:"rtl",fontFamily:"'Cairo',sans-serif",overflowY:"auto",paddingBottom:90}}>
      <Stars/>
      <div style={{position:"relative",zIndex:1,padding:"16px 16px 0",maxWidth:440,margin:"0 auto"}}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:20}}>
          <button onClick={()=>setView("list")} style={{background:"rgba(255,255,255,.07)",border:"1px solid rgba(255,255,255,.12)",borderRadius:12,padding:"8px 14px",color:"rgba(255,255,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:13}}>← رجوع</button>
          <div style={{fontSize:17,fontWeight:900,color:"#e0d0ff"}}>✨ إنشاء غرفة</div>
        </div>
        <div style={{background:`linear-gradient(135deg,${CARD},${DARK})`,borderRadius:22,padding:20,border:"1px solid rgba(124,58,237,.3)"}}>
          <div style={{marginBottom:14}}>
            <div style={{fontSize:11,color:MUTT,marginBottom:6,fontWeight:700}}>اسم الغرفة</div>
            <input value={newName} onChange={e=>setNewName(e.target.value)} placeholder="مثال: غرفة الأصدقاء…"
              style={{width:"100%",background:"rgba(255,255,255,.07)",border:"1px solid rgba(124,58,237,.35)",borderRadius:12,padding:"10px 14px",color:"#fff",fontSize:14,fontFamily:"inherit",outline:"none"}}/>
          </div>
          <div style={{marginBottom:14}}>
            <div style={{fontSize:11,color:MUTT,marginBottom:6,fontWeight:700}}>اللعبة</div>
            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
              {["🎱","🎲","🃏","♟","💬"].map(g=>(
                <button key={g} onClick={()=>setNewGame(g)} style={{padding:"8px 14px",borderRadius:12,border:`1.5px solid ${newGame===g?"rgba(124,58,237,.8)":"rgba(255,255,255,.1)"}`,background:newGame===g?"rgba(124,58,237,.25)":"transparent",fontSize:18,cursor:"pointer"}}>{g}</button>
              ))}
            </div>
          </div>
          <div style={{display:"flex",gap:10,marginBottom:14}}>
            <div style={{flex:1}}>
              <div style={{fontSize:11,color:MUTT,marginBottom:6,fontWeight:700}}>الحد الأقصى</div>
              <div style={{display:"flex",gap:6}}>
                {[4,6,8,10].map(n=>(
                  <button key={n} onClick={()=>setNewMax(n)} style={{flex:1,padding:"8px",borderRadius:10,border:`1.5px solid ${newMax===n?"rgba(124,58,237,.8)":"rgba(255,255,255,.1)"}`,background:newMax===n?"rgba(124,58,237,.25)":"transparent",color:newMax===n?"#c4a0ff":"rgba(255,255,255,.5)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12}}>{n}</button>
                ))}
              </div>
            </div>
          </div>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:18,padding:"10px 14px",borderRadius:14,background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.07)"}}>
            <div>
              <div style={{fontSize:13,fontWeight:700,color:"rgba(255,255,255,.85)"}}>🔒 غرفة خاصة</div>
              <div style={{fontSize:10,color:MUTT}}>يتطلب كود للدخول</div>
            </div>
            <Toggle val={newPass} onToggle={()=>setNewPass(v=>!v)} color="#7c3aed"/>
          </div>
          <button onClick={createRoom} style={{width:"100%",padding:"14px",borderRadius:18,border:"none",background:"linear-gradient(135deg,#7c3aed,#4c1d95)",color:"#fff",cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:16,boxShadow:"0 0 22px rgba(124,58,237,.4)"}}>
            🚀 إنشاء والانضمام
          </button>
        </div>
      </div>
    </div>
  );

  // ── قائمة الغرف ──────────────────────────────────────────
  return (
    <div style={{minHeight:"100dvh",background:BG,direction:"rtl",fontFamily:"'Cairo',sans-serif",overflowY:"auto",paddingBottom:90}}>
      <Stars/>
      <div style={{position:"relative",zIndex:1,padding:"16px 14px 0",maxWidth:440,margin:"0 auto"}}>
        {/* رأس */}
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:16}}>
          <div style={{flex:1}}>
            <div style={{fontSize:20,fontWeight:900,color:"#e0d0ff"}}>🎧 غرف الصوت</div>
            <div style={{fontSize:11,color:MUTT}}>العب وتكلم مع أصدقائك</div>
          </div>
          <button onClick={()=>setShowInvite(true)} style={{padding:"8px 12px",borderRadius:12,border:"1px solid rgba(255,255,255,.15)",background:"rgba(255,255,255,.06)",color:"rgba(200,180,255,.7)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12}}>🔑 كود</button>
          <button onClick={()=>setView("create")} style={{padding:"8px 14px",borderRadius:12,border:"1px solid rgba(34,197,94,.45)",background:"rgba(34,197,94,.15)",color:"#22c55e",cursor:"pointer",fontFamily:"inherit",fontWeight:800,fontSize:12,boxShadow:"0 0 12px rgba(34,197,94,.2)"}}>+ إنشاء</button>
        </div>

        {/* قائمة الغرف */}
        <div style={{fontSize:11,fontWeight:800,color:"rgba(200,180,255,.5)",marginBottom:10,letterSpacing:.5}}>
          🔴 الغرف المتاحة ({rooms.length})
        </div>
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          {rooms.map((room,ri)=>{
            const full = room.members.length>=room.maxMembers;
            return(
              <div key={room.id} style={{
                borderRadius:20,overflow:"hidden",
                background:`linear-gradient(135deg,${CARD},${DARK})`,
                border:`1.5px solid ${room.isLive?"rgba(255,255,255,.1)":"rgba(255,255,255,.05)"}`,
                animation:`slideUp .3s ${ri*.06}s both`,
              }}>
                <div style={{padding:"13px 14px"}}>
                  <div style={{display:"flex",alignItems:"flex-start",gap:10,marginBottom:10}}>
                    {/* أفاتار المضيف */}
                    <div style={{width:46,height:46,borderRadius:14,background:AV_BG[room.hostAv%12],display:"flex",alignItems:"center",justifyContent:"center",padding:10,flexShrink:0}}>
                      <AvatarSVG index={room.hostAv} size={26}/>
                    </div>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                        <div style={{fontSize:14,fontWeight:900,color:"#fff"}}>{room.game} {room.name}</div>
                        {room.hasPass&&<span style={{fontSize:9,padding:"2px 6px",borderRadius:8,background:"rgba(239,68,68,.18)",color:"#f87171",border:"1px solid rgba(239,68,68,.3)"}}>🔒</span>}
                      </div>
                      <div style={{fontSize:10,color:MUTT,marginTop:2}}>{room.host} · {room.desc}</div>
                    </div>
                    <div style={{textAlign:"center",flexShrink:0}}>
                      <div style={{width:7,height:7,borderRadius:"50%",background:room.isLive?"#22c55e":"rgba(255,255,255,.2)",boxShadow:room.isLive?"0 0 8px #22c55e":"none",margin:"0 auto 3px",animation:room.isLive?"pulse 1.5s infinite":"none"}}/>
                      <div style={{fontSize:8,color:room.isLive?"#22c55e":"rgba(255,255,255,.3)",fontWeight:700}}>{room.isLive?"مباشر":"هادي"}</div>
                    </div>
                  </div>

                  {/* الأعضاء */}
                  <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}>
                    <div style={{display:"flex",alignItems:"center"}}>
                      {room.members.slice(0,5).map((m,mi)=>(
                        <div key={mi} title={m.n} style={{width:26,height:26,borderRadius:"50%",background:AV_BG[(m.av||0)%12],display:"flex",alignItems:"center",justifyContent:"center",padding:5,marginLeft:mi>0?-8:0,boxShadow:"0 0 0 2px rgba(0,0,0,.5)"}}>
                          <AvatarSVG index={m.av||0} size={15}/>
                        </div>
                      ))}
                      {room.members.length>5&&<div style={{width:26,height:26,borderRadius:"50%",background:"rgba(255,255,255,.1)",border:"2px solid rgba(255,255,255,.2)",display:"flex",alignItems:"center",justifyContent:"center",marginLeft:-8,fontSize:8,color:MUTT,fontWeight:800}}>+{room.members.length-5}</div>}
                    </div>
                    <div style={{fontSize:10,color:MUTT}}>{room.members.length}/{room.maxMembers}</div>
                    <div style={{flex:1,height:4,background:"rgba(255,255,255,.07)",borderRadius:2,overflow:"hidden"}}>
                      <div style={{height:"100%",width:`${(room.members.length/room.maxMembers)*100}%`,background:full?"#ef4444":"#22c55e",borderRadius:2}}/>
                    </div>
                    {full&&<span style={{fontSize:9,color:"#f87171",fontWeight:700}}>ممتلئة</span>}
                  </div>

                  <button onClick={()=>!full&&joinRoom(room)} disabled={full}
                    style={{
                      width:"100%",padding:"9px",borderRadius:14,border:"none",
                      background:full?"rgba(255,255,255,.05)":"linear-gradient(135deg,rgba(124,58,237,.4),rgba(124,58,237,.22))",
                      color:full?"rgba(255,255,255,.3)":"#c4a0ff",
                      cursor:full?"default":"pointer",fontFamily:"inherit",fontWeight:800,fontSize:13,
                      boxShadow:full?"none":"0 0 12px rgba(124,58,237,.2)",transition:"all .2s",
                    }}>
                    {full?"🚫 ممتلئة":"🎧 انضم للغرفة"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}


/* ═══════════════════════════════════════════════════════
   AUTH — شاشة تسجيل الدخول المطوّرة
   Gaming Identity · Glassmorphism · Neon Effects
═══════════════════════════════════════════════════════ */

function LoginScreen({onSuccess}) {
  const [mode,      setMode]      = useState("login");
  const [authType,  setAuthType]  = useState("phone");
  const [input,     setInput]     = useState("");
  const [password,  setPassword]  = useState("");
  const [confirm,   setConfirm]   = useState("");
  const [name,      setName]      = useState("");
  const [showPass,  setShowPass]  = useState(false);
  const [loading,   setLoading]   = useState(false);
  const [error,     setError]     = useState("");
  const [shake,     setShake]     = useState(false);
  const [otp,       setOtp]       = useState(["","","","","",""]);
  const [countdown, setCountdown] = useState(60);
  const [focusField,setFocusField]= useState(null); // نقطة التركيز
  const [mounted,   setMounted]   = useState(false); // Fade-in
  const otpRefs = useRef([]);

  // أنيميشن دخول عند التحميل
  useEffect(()=>{
    const t = setTimeout(()=>setMounted(true), 60);
    return ()=>clearTimeout(t);
  },[]);

  // مؤقت OTP
  useEffect(()=>{
    if (mode!=="otp") return;
    setCountdown(60);
    const iv = setInterval(()=>setCountdown(c=>c>0?c-1:0),1000);
    return ()=>clearInterval(iv);
  },[mode]);

  const doShake = ()=>{ setShake(true); setTimeout(()=>setShake(false),500); };

  const validate = ()=>{
    if (!input.trim()) { setError("أدخل رقم الهاتف أو البريد"); doShake(); return false; }
    if (mode==="register" && !name.trim()) { setError("أدخل اسمك"); doShake(); return false; }
    if (mode!=="forgot" && !password) { setError("أدخل كلمة المرور"); doShake(); return false; }
    if (mode==="register" && password!==confirm) { setError("كلمتا المرور غير متطابقتين"); doShake(); return false; }
    return true;
  };

  const submit = ()=>{
    if (!validate()) return;
    setError(""); setLoading(true);
    setTimeout(()=>{ setLoading(false); setMode("otp"); },1000);
  };

  const handleOtp = (val, idx)=>{
    const digit = val.replace(/\D/g,"").slice(-1);
    const n=[...otp]; n[idx]=digit; setOtp(n);
    if (digit && idx<5) otpRefs.current[idx+1]?.focus();
    if (n.every(v=>v)) {
      setLoading(true);
      setTimeout(()=>{ setLoading(false); onSuccess({name:name||"لاعب مملكة العب", input}); },900);
    }
  };

  const handleOtpKey=(e,idx)=>{
    if(e.key==="Backspace"){
      const n=[...otp];n[idx]="";setOtp(n);
      if(!otp[idx]&&idx>0)otpRefs.current[idx-1]?.focus();
    }
  };

  // ── حقل إدخال مخصص ─────────────────────────────────────
  const InputField = ({id, value, onChange, placeholder, type, icon, trailing}) => {
    const focused = focusField === id;
    return (
      <div style={{
        position:"relative",
        borderRadius:18,
        background: focused ? "rgba(124,58,237,.14)" : "rgba(0,0,0,.35)",
        border:`1.5px solid ${focused?"rgba(167,139,250,.7)":"rgba(255,255,255,.09)"}`,
        boxShadow: focused
          ? "0 0 0 3px rgba(124,58,237,.15), 0 0 20px rgba(124,58,237,.2)"
          : "inset 0 1px 0 rgba(255,255,255,.04)",
        transition:"all .22s cubic-bezier(.4,0,.2,1)",
        overflow:"hidden",
      }}>
        {/* Shimmer على التركيز */}
        {focused && (
          <div style={{
            position:"absolute",inset:0,pointerEvents:"none",
            background:"linear-gradient(105deg,transparent 30%,rgba(167,139,250,.08) 50%,transparent 70%)",
            backgroundSize:"200%",
            animation:"shimmerSlide 1.8s linear infinite",
          }}/>
        )}
        <div style={{display:"flex",alignItems:"center",padding:"0 14px",gap:10}}>
          {/* أيقونة */}
          <div style={{
            fontSize:16, flexShrink:0,
            color:focused?"rgba(167,139,250,.9)":"rgba(200,180,255,.35)",
            transition:"color .2s",
          }}>{icon}</div>

          <input
            value={value}
            onChange={e=>onChange(e.target.value)}
            type={type==="password"?(showPass?"text":"password"):type||"text"}
            placeholder={placeholder}
            onFocus={()=>{ setFocusField(id); setError(""); }}
            onBlur={()=>setFocusField(null)}
            style={{
              flex:1,background:"transparent",border:"none",outline:"none",
              color:"#fff",fontSize:15,fontFamily:"inherit",fontWeight:600,
              padding:"14px 0",
              caretColor:"#a78bfa",
            }}/>

          {/* trailing (زر إظهار كلمة المرور) */}
          {trailing}
        </div>
      </div>
    );
  };

  // ── أيقونة العين SVG ────────────────────────────────────
  const EyeIcon = ({open}) => (
    <button onClick={()=>setShowPass(v=>!v)} style={{
      background:"transparent",border:"none",
      color:focusField==="password"?"rgba(167,139,250,.7)":"rgba(200,180,255,.35)",
      cursor:"pointer",padding:"4px",
      display:"flex",alignItems:"center",justifyContent:"center",
      transition:"color .2s",
      flexShrink:0,
    }}>
      {open ? (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>
        </svg>
      ) : (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
          <line x1="1" y1="1" x2="23" y2="23"/>
        </svg>
      )}
    </button>
  );

  // ── شاشة OTP ────────────────────────────────────────────
  if (mode==="otp") return (
    <div style={{
      minHeight:"100dvh",display:"flex",flexDirection:"column",
      alignItems:"center",justifyContent:"center",
      padding:"24px 20px",direction:"rtl",
      fontFamily:"'Cairo',sans-serif",
      background:"#03010c",
      position:"relative",overflow:"hidden",
    }}>
      <style>{`
        @keyframes fadeSlideUp{from{opacity:0;transform:translateY(24px)}to{opacity:1;transform:translateY(0)}}
        @keyframes shimmerSlide{from{background-position:200% 0}to{background-position:-200% 0}}
        @keyframes spin{to{transform:rotate(360deg)}}
        @keyframes neonPulse{0%,100%{opacity:.6}50%{opacity:1}}
        @keyframes otpPop{from{transform:scale(.8);opacity:0}to{transform:scale(1);opacity:1}}
      `}</style>

      {/* خلفية */}
      <div style={{position:"absolute",top:"-10%",right:"-10%",width:300,height:300,borderRadius:"50%",background:"radial-gradient(circle,rgba(124,58,237,.14),transparent 70%)",pointerEvents:"none"}}/>
      <div style={{position:"absolute",bottom:"-5%",left:"-10%",width:250,height:250,borderRadius:"50%",background:"radial-gradient(circle,rgba(8,145,178,.1),transparent 70%)",pointerEvents:"none"}}/>

      <div style={{
        width:"100%",maxWidth:360,
        opacity:mounted?1:0, transform:mounted?"translateY(0)":"translateY(20px)",
        transition:"all .5s ease",
      }}>
        {/* أيقونة */}
        <div style={{textAlign:"center",marginBottom:28}}>
          <div style={{
            width:80,height:80,borderRadius:24,margin:"0 auto 14px",
            background:"linear-gradient(135deg,rgba(124,58,237,.3),rgba(124,58,237,.1))",
            border:"1.5px solid rgba(124,58,237,.5)",
            display:"flex",alignItems:"center",justifyContent:"center",
            fontSize:38,
            boxShadow:"0 0 30px rgba(124,58,237,.3)",
            animation:"fadeSlideUp .5s ease",
          }}>{authType==="phone"?"📱":"📧"}</div>
          <div style={{fontSize:22,fontWeight:900,color:"#fff",marginBottom:6}}>تحقق من {authType==="phone"?"هاتفك":"بريدك"}</div>
          <div style={{fontSize:12,color:"rgba(200,180,255,.5)",lineHeight:1.8}}>
            أرسلنا رمزاً مكوناً من 6 أرقام إلى<br/>
            <span style={{color:"#a78bfa",fontWeight:800}}>{input}</span>
          </div>
        </div>

        {/* مربعات OTP */}
        <div style={{display:"flex",gap:8,justifyContent:"center",marginBottom:16,direction:"ltr"}}>
          {otp.map((v,i)=>(
            <input key={i} ref={el=>otpRefs.current[i]=el}
              type="tel" inputMode="numeric" maxLength={1} value={v}
              onChange={e=>handleOtp(e.target.value,i)}
              onKeyDown={e=>handleOtpKey(e,i)} onFocus={e=>e.target.select()}
              style={{
                width:48,height:60,textAlign:"center",
                fontSize:28,fontWeight:900,color:"#fff",
                background: v?"rgba(124,58,237,.22)":"rgba(0,0,0,.4)",
                border:`2px solid ${v?"rgba(167,139,250,.8)":"rgba(255,255,255,.1)"}`,
                borderRadius:16,outline:"none",
                fontFamily:"monospace",
                boxShadow: v ? "0 0 16px rgba(124,58,237,.4), inset 0 1px 0 rgba(255,255,255,.1)" : "none",
                transform: v ? "scale(1.06)" : "scale(1)",
                transition:"all .18s cubic-bezier(.34,1.2,.64,1)",
                caretColor:"#a78bfa",
                animation: v ? "otpPop .2s ease" : "none",
              }}/>
          ))}
        </div>

        {/* شريط تقدم */}
        <div style={{height:3,background:"rgba(255,255,255,.06)",borderRadius:2,marginBottom:18,overflow:"hidden"}}>
          <div style={{height:"100%",width:`${(otp.filter(v=>v).length/6)*100}%`,background:"linear-gradient(90deg,#7c3aed,#a78bfa)",borderRadius:2,boxShadow:"0 0 8px rgba(124,58,237,.6)",transition:"width .15s"}}/>
        </div>

        {loading && (
          <div style={{textAlign:"center",marginBottom:16}}>
            <div style={{width:32,height:32,borderRadius:"50%",border:"3px solid rgba(124,58,237,.2)",borderTopColor:"#a78bfa",animation:"spin .7s linear infinite",margin:"0 auto 8px"}}/>
            <div style={{fontSize:12,color:"#a78bfa",fontWeight:700}}>جاري التحقق…</div>
          </div>
        )}

        {/* إعادة الإرسال */}
        <div style={{textAlign:"center",marginBottom:14}}>
          {countdown>0
            ? <div style={{fontSize:12,color:"rgba(200,180,255,.5)"}}>إعادة الإرسال بعد <span style={{color:"#a78bfa",fontWeight:900,animation:"neonPulse 1s infinite"}}>{countdown}ث</span></div>
            : <button onClick={()=>{setCountdown(60);setOtp(["","","","","",""]);}} style={{background:"transparent",border:"none",color:"#7c3aed",fontSize:13,fontWeight:800,cursor:"pointer",fontFamily:"inherit",textDecoration:"underline"}}>🔄 إعادة الإرسال</button>}
        </div>

        {otp.every(v=>v) && !loading && (
          <button onClick={()=>{setLoading(true);setTimeout(()=>{setLoading(false);onSuccess({name:name||"لاعب مملكة العب",input});},900);}}
            style={{width:"100%",padding:"15px",borderRadius:18,border:"none",background:"linear-gradient(135deg,#7c3aed,#4c1d95)",color:"#fff",cursor:"pointer",fontFamily:"inherit",fontWeight:900,fontSize:16,boxShadow:"0 0 28px rgba(124,58,237,.5)",marginBottom:12,animation:"fadeSlideUp .3s ease"}}>✅ تأكيد الرمز</button>
        )}

        <button onClick={()=>{setMode("login");setOtp(["","","","","",""]);}}
          style={{width:"100%",padding:"13px",borderRadius:16,border:"1px solid rgba(255,255,255,.08)",background:"rgba(255,255,255,.03)",color:"rgba(200,180,255,.45)",cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:13}}>
          ← تغيير {authType==="phone"?"رقم الهاتف":"البريد الإلكتروني"}
        </button>
      </div>
    </div>
  );

  // ── الشاشة الرئيسية ──────────────────────────────────────
  return (
    <div style={{
      minHeight:"100dvh",display:"flex",flexDirection:"column",
      alignItems:"center",justifyContent:"center",
      padding:"20px 18px 32px",
      direction:"rtl",fontFamily:"'Cairo',sans-serif",
      background:"#03010c",
      position:"relative",overflow:"hidden",
    }}>
      <style>{`
        @keyframes fadeSlideUp{from{opacity:0;transform:translateY(24px)}to{opacity:1;transform:translateY(0)}}
        @keyframes floatY{0%,100%{transform:translateY(0)}50%{transform:translateY(-10px)}}
        @keyframes shimmerSlide{from{background-position:200% 0}to{background-position:-200% 0}}
        @keyframes shimmer{0%{background-position:0% 50%}100%{background-position:300% 50%}}
        @keyframes goldGlow{0%,100%{filter:drop-shadow(0 0 8px rgba(240,180,41,.4))}50%{filter:drop-shadow(0 0 20px rgba(240,180,41,.9))}}
        @keyframes neonPulse{0%,100%{opacity:.7}50%{opacity:1}}
        @keyframes loginPulse{0%,100%{box-shadow:0 0 22px rgba(124,58,237,.45),0 8px 32px rgba(0,0,0,.5)}50%{box-shadow:0 0 38px rgba(124,58,237,.7),0 8px 40px rgba(0,0,0,.5)}}
        @keyframes spin{to{transform:rotate(360deg)}}
        @keyframes shake{0%,100%{transform:translateX(0)}20%,60%{transform:translateX(-8px)}40%,80%{transform:translateX(8px)}}
        @keyframes rotateSlow{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
      `}</style>

      {/* ── خلفية Cyberpunk ── */}
      <div style={{position:"fixed",inset:0,pointerEvents:"none",zIndex:0,overflow:"hidden"}}>
        {/* شبكة */}
        <svg style={{position:"absolute",inset:0,opacity:.035}} width="100%" height="100%">
          <defs><pattern id="loginGrid" width="44" height="44" patternUnits="userSpaceOnUse">
            <path d="M44 0L0 0 0 44" fill="none" stroke="#7c3aed" strokeWidth=".8"/>
          </pattern></defs>
          <rect width="100%" height="100%" fill="url(#loginGrid)"/>
        </svg>
        {/* بلوبات */}
        <div style={{position:"absolute",top:"-5%",right:"-8%",width:320,height:320,borderRadius:"50%",background:"radial-gradient(circle,rgba(124,58,237,.13),transparent 70%)"}}/>
        <div style={{position:"absolute",bottom:"5%",left:"-10%",width:280,height:280,borderRadius:"50%",background:"radial-gradient(circle,rgba(8,145,178,.09),transparent 70%)"}}/>
        {/* نجوم صغيرة */}
        {Array.from({length:28},(_,i)=>(
          <div key={i} style={{
            position:"absolute",
            left:`${(Math.sin(i*6.3)*.5+.5)*100}%`,
            top:`${(Math.cos(i*4.8)*.5+.5)*100}%`,
            width:`${.4+Math.sin(i*2.1)*.4}px`,height:`${.4+Math.sin(i*2.1)*.4}px`,
            borderRadius:"50%",background:"rgba(255,255,255,.7)",
            animation:`neonPulse ${1.4+(i*11)%18*.1}s ${(i*31)%35*.09}s infinite`,
          }}/>
        ))}
      </div>

      <div style={{
        width:"100%",maxWidth:390,position:"relative",zIndex:1,
        opacity:mounted?1:0,
        transform:mounted?"translateY(0)":"translateY(30px)",
        transition:"all .6s cubic-bezier(.34,.8,.64,1)",
      }}>

        {/* ══ HEADER — هوية الألعاب ══ */}
        <div style={{textAlign:"center",marginBottom:28,animation:"fadeSlideUp .6s .1s both"}}>

          {/* مجموعة الشعار */}
          <div style={{position:"relative",display:"inline-block",marginBottom:10}}>

            {/* ورقة البلوت — خلف يسار */}
            <div style={{
              position:"absolute",
              left:-30,top:8,
              transform:"rotate(-22deg)",
              zIndex:0,
            }}>
              <svg width="42" height="58" viewBox="0 0 42 58" fill="none">
                <rect x="1" y="1" width="40" height="56" rx="7" fill="rgba(20,5,40,.95)" stroke="rgba(124,58,237,.6)" strokeWidth="1.5"/>
                {/* بريق */}
                <rect x="1" y="1" width="40" height="28" rx="7" fill="rgba(255,255,255,.06)"/>
                {/* رقم 10 */}
                <text x="5" y="16" fill="rgba(167,139,250,.9)" fontSize="10" fontWeight="900" fontFamily="monospace">10</text>
                {/* ♠ */}
                <text x="50%" y="36" textAnchor="middle" fill="#a78bfa" fontSize="18">♠</text>
                <text x="37" y="56" fill="rgba(167,139,250,.9)" fontSize="10" fontWeight="900" fontFamily="monospace" transform="rotate(180 39 53)">10</text>
                {/* توهج نيون */}
                <rect x="1" y="1" width="40" height="56" rx="7" fill="none" stroke="rgba(167,139,250,.3)" strokeWidth="2" filter="url(#cardGlow)"/>
                <defs>
                  <filter id="cardGlow"><feGaussianBlur stdDeviation="3" result="blur"/><feComposite in="SourceGraphic" in2="blur" operator="over"/></filter>
                </defs>
              </svg>
            </div>

            {/* كرة البلياردو 8 — خلف يمين */}
            <div style={{
              position:"absolute",
              right:-22,bottom:2,
              zIndex:0,
              animation:"floatY 3.5s 1s ease-in-out infinite",
            }}>
              <svg width="46" height="46" viewBox="0 0 46 46" fill="none">
                <defs>
                  <radialGradient id="ball8g" cx="35%" cy="28%" r="65%">
                    <stop offset="0%" stopColor="rgba(255,255,255,.5)"/>
                    <stop offset="25%" stopColor="rgba(0,0,0,.7)"/>
                    <stop offset="100%" stopColor="rgba(0,0,0,.95)"/>
                  </radialGradient>
                  <radialGradient id="ball8h" cx="30%" cy="25%" r="45%">
                    <stop offset="0%" stopColor="rgba(255,255,255,.6)"/>
                    <stop offset="100%" stopColor="rgba(255,255,255,0)"/>
                  </radialGradient>
                </defs>
                {/* ظل */}
                <ellipse cx="24" cy="43" rx="18" ry="5" fill="rgba(0,0,0,.4)"/>
                {/* كرة أساس */}
                <circle cx="23" cy="23" r="21" fill="url(#ball8g)"/>
                {/* دائرة بيضاء للرقم */}
                <circle cx="23" cy="23" r="9" fill="rgba(255,255,255,.92)"/>
                {/* الرقم 8 */}
                <text x="23" y="27.5" textAnchor="middle" fill="#111" fontSize="11" fontWeight="900" fontFamily="monospace">8</text>
                {/* بريق */}
                <circle cx="23" cy="23" r="21" fill="url(#ball8h)"/>
                {/* حافة */}
                <circle cx="23" cy="23" r="21" fill="none" stroke="rgba(255,255,255,.15)" strokeWidth="1"/>
              </svg>
            </div>

            {/* أيقونة يد التحكم — محذوفة */}
          </div>
        </div>

        {/* ══ بطاقة النموذج Glassmorphism ══ */}
        <div style={{
          borderRadius:28,overflow:"hidden",
          background:"linear-gradient(145deg,rgba(255,255,255,.07),rgba(255,255,255,.02))",
          backdropFilter:"blur(20px)",WebkitBackdropFilter:"blur(20px)",
          border:"1.5px solid rgba(124,58,237,.3)",
          boxShadow:"0 24px 72px rgba(0,0,0,.7), 0 0 0 1px rgba(124,58,237,.1), inset 0 1px 0 rgba(255,255,255,.07)",
          animation:shake?"shake .4s":"fadeSlideUp .6s .25s both",
          position:"relative",
        }}>

          {/* Shimmer edge دائم */}
          <div style={{
            position:"absolute",inset:0,pointerEvents:"none",
            background:"linear-gradient(115deg,transparent 30%,rgba(124,58,237,.06) 50%,transparent 70%)",
            backgroundSize:"200%",animation:"shimmerSlide 4s linear infinite",
          }}/>

          {/* نيون أعلى البطاقة */}
          <div style={{
            position:"absolute",top:0,left:"20%",right:"20%",height:1,
            background:"linear-gradient(90deg,transparent,rgba(124,58,237,.6),transparent)",
            boxShadow:"0 0 8px rgba(124,58,237,.5)",
          }}/>

          <div style={{padding:"24px 22px",position:"relative",zIndex:1}}>

            {/* Tabs: login / register */}
            {mode!=="forgot" && (
              <div style={{
                display:"flex",
                background:"rgba(0,0,0,.3)",
                borderRadius:16,padding:4,marginBottom:20,gap:4,
                border:"1px solid rgba(255,255,255,.07)",
              }}>
                {[["login","تسجيل الدخول"],["register","حساب جديد"]].map(([m,l])=>(
                  <button key={m} onClick={()=>{setMode(m);setError("");}}
                    style={{
                      flex:1,padding:"10px",borderRadius:13,border:"none",
                      background:mode===m?"linear-gradient(135deg,rgba(124,58,237,.5),rgba(124,58,237,.25))":"transparent",
                      color:mode===m?"#e0d0ff":"rgba(200,180,255,.35)",
                      cursor:"pointer",fontFamily:"inherit",fontWeight:mode===m?800:600,fontSize:13,
                      transition:"all .22s",
                      boxShadow:mode===m?"0 0 16px rgba(124,58,237,.3), inset 0 1px 0 rgba(255,255,255,.08)":"none",
                    }}>{l}</button>
                ))}
              </div>
            )}

            {/* سويتش هاتف/إيميل */}
            <div style={{display:"flex",background:"rgba(0,0,0,.25)",borderRadius:14,padding:3,marginBottom:18,gap:3,border:"1px solid rgba(255,255,255,.06)"}}>
              {[["phone","📱","هاتف"],["email","📧","إيميل"]].map(([t,ic,l])=>(
                <button key={t} onClick={()=>{setAuthType(t);setInput("");setError("");}}
                  style={{
                    flex:1,padding:"8px 4px",borderRadius:11,border:"none",
                    background:authType===t?"rgba(124,58,237,.35)":"transparent",
                    color:authType===t?"#c4a0ff":"rgba(200,180,255,.35)",
                    cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:12,
                    transition:"all .2s",display:"flex",alignItems:"center",justifyContent:"center",gap:5,
                  }}>
                  <span style={{fontSize:14}}>{ic}</span>{l}
                </button>
              ))}
            </div>

            {/* الحقول */}
            <div style={{display:"flex",flexDirection:"column",gap:12,marginBottom:14}}>
              {mode==="register" && (
                <InputField id="name" value={name} onChange={setName}
                  placeholder="اسمك الكامل" icon={
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
                  }/>
              )}

              <InputField id="input" value={input} onChange={v=>{setInput(v);setError("");}}
                placeholder={authType==="phone"?"05xxxxxxxx":"example@email.com"}
                icon={authType==="phone"?(
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="5" y="2" width="14" height="20" rx="2"/><circle cx="12" cy="17" r="1" fill="currentColor"/></svg>
                ):(
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
                )}/>

              {mode!=="forgot" && (
                <InputField id="password" value={password} onChange={setPassword}
                  placeholder="كلمة المرور" type="password"
                  icon={
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                  }
                  trailing={<EyeIcon open={showPass}/>}/>
              )}

              {mode==="register" && (
                <InputField id="confirm" value={confirm} onChange={setConfirm}
                  placeholder="تأكيد كلمة المرور" type="password"
                  icon={
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                  }/>
              )}
            </div>

            {/* رسالة الخطأ */}
            {error && (
              <div style={{
                fontSize:11,color:"#fca5a5",marginBottom:12,
                padding:"8px 14px",borderRadius:12,
                background:"rgba(239,68,68,.1)",
                border:"1px solid rgba(239,68,68,.3)",
                display:"flex",alignItems:"center",gap:7,
              }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fca5a5" strokeWidth="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16" strokeWidth="3"/></svg>
                {error}
              </div>
            )}

            {/* نسيت كلمة المرور */}
            {mode==="login" && (
              <div style={{textAlign:"left",marginBottom:16}}>
                <button onClick={()=>{setMode("forgot");setError("");}}
                  style={{background:"transparent",border:"none",color:"rgba(124,58,237,.8)",fontSize:11,cursor:"pointer",fontFamily:"inherit",fontWeight:700,textDecoration:"underline"}}>نسيت كلمة المرور؟</button>
              </div>
            )}

            {/* ══ زر تسجيل الدخول ══ */}
            <button onClick={mode==="forgot"?(()=>{if(!input.trim()){setError("أدخل بريدك أو رقمك");doShake();return;}setLoading(true);setTimeout(()=>{setLoading(false);setMode("otp");},900);}):submit}
              disabled={loading}
              style={{
                width:"100%",padding:"15px",borderRadius:18,border:"none",
                background:loading
                  ?"rgba(124,58,237,.3)"
                  :"linear-gradient(135deg,#5b21b6 0%,#7c3aed 45%,#8b5cf6 100%)",
                backgroundSize:"200% 100%",
                color:"#fff",cursor:"pointer",
                fontFamily:"inherit",fontWeight:900,fontSize:16,
                boxShadow:loading?"none":"0 0 28px rgba(124,58,237,.55), 0 8px 32px rgba(0,0,0,.45)",
                animation:loading?"none":"loginPulse 2.5s ease-in-out infinite",
                transition:"all .25s",
                marginBottom:14,
                display:"flex",alignItems:"center",justifyContent:"center",gap:10,
              }}>
              {loading ? (
                <>
                  <div style={{width:18,height:18,borderRadius:"50%",border:"2.5px solid rgba(255,255,255,.25)",borderTopColor:"#fff",animation:"spin .7s linear infinite"}}/>
                  جاري التحقق…
                </>
              ) : (
                <>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round">
                    <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>
                  </svg>
                  {mode==="login"?"تسجيل الدخول":mode==="register"?"إنشاء الحساب":"إرسال رمز الاستعادة"}
                </>
              )}
            </button>

            {/* ══ أزرار Apple + Google ══ */}
            {mode!=="forgot" && (
              <>
                <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:14}}>
                  <div style={{flex:1,height:1,background:"rgba(255,255,255,.08)"}}/>
                  <span style={{fontSize:11,color:"rgba(200,180,255,.35)",fontWeight:600}}>أو تسجيل عبر</span>
                  <div style={{flex:1,height:1,background:"rgba(255,255,255,.08)"}}/>
                </div>

                <div style={{display:"flex",gap:10,marginBottom:16}}>
                  {/* Apple */}
                  <button onClick={()=>onSuccess({name:"مستخدم Apple",input:"apple"})} style={{
                    flex:1,padding:"13px 10px",borderRadius:16,
                    border:"1px solid rgba(255,255,255,.15)",
                    background:"rgba(255,255,255,.06)",
                    backdropFilter:"blur(8px)",
                    display:"flex",alignItems:"center",justifyContent:"center",gap:8,
                    cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:13,
                    color:"rgba(255,255,255,.85)",
                    boxShadow:"inset 0 1px 0 rgba(255,255,255,.08)",
                    transition:"all .2s",
                  }}>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="rgba(255,255,255,.85)">
                      <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.8-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M13 3.5c.73-.83 1.94-1.46 2.94-1.5.13 1.17-.34 2.35-1.04 3.19-.69.85-1.83 1.51-2.95 1.42-.15-1.15.41-2.35 1.05-3.11z"/>
                    </svg>
                    Apple
                  </button>

                  {/* Google */}
                  <button onClick={()=>onSuccess({name:"مستخدم Google",input:"google"})} style={{
                    flex:1,padding:"13px 10px",borderRadius:16,
                    border:"1px solid rgba(255,255,255,.15)",
                    background:"rgba(255,255,255,.06)",
                    backdropFilter:"blur(8px)",
                    display:"flex",alignItems:"center",justifyContent:"center",gap:8,
                    cursor:"pointer",fontFamily:"inherit",fontWeight:700,fontSize:13,
                    color:"rgba(255,255,255,.85)",
                    boxShadow:"inset 0 1px 0 rgba(255,255,255,.08)",
                    transition:"all .2s",
                  }}>
                    <svg width="17" height="17" viewBox="0 0 24 24">
                      <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
                      <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
                      <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
                      <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
                    </svg>
                    Google
                  </button>
                </div>
              </>
            )}

            {/* رابط التبديل بين login/register */}
            <div style={{textAlign:"center"}}>
              {mode==="login" ? (
                <span style={{fontSize:12,color:"rgba(200,180,255,.45)"}}>
                  ليس لديك حساب؟{" "}
                  <button onClick={()=>{setMode("register");setError("");}}
                    style={{background:"transparent",border:"none",color:"#a78bfa",fontWeight:800,cursor:"pointer",fontFamily:"inherit",fontSize:12}}>
                    إنشاء حساب
                  </button>
                </span>
              ) : mode==="register" ? (
                <button onClick={()=>{setMode("login");setError("");}}
                  style={{background:"transparent",border:"none",color:"rgba(200,180,255,.4)",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
                  ← العودة لتسجيل الدخول
                </button>
              ) : (
                <button onClick={()=>{setMode("login");setError("");}}
                  style={{background:"transparent",border:"none",color:"rgba(200,180,255,.4)",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
                  ← العودة لتسجيل الدخول
                </button>
              )}
            </div>
          </div>
        </div>

        {/* دخول كضيف */}
        <button onClick={()=>onSuccess({name:"ضيف",input:"guest"})}
          style={{
            width:"100%",marginTop:12,padding:"12px",
            borderRadius:16,
            border:"1px solid rgba(255,255,255,.07)",
            background:"transparent",
            color:"rgba(200,180,255,.35)",
            cursor:"pointer",fontFamily:"inherit",fontWeight:600,fontSize:12,
            display:"flex",alignItems:"center",justifyContent:"center",gap:7,
            transition:"all .2s",
            animation:"fadeSlideUp .6s .4s both",
          }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
          متابعة كضيف
        </button>
      </div>
    </div>
  );
}


export default function App() {
  const [authUser,   setAuthUser]   = useState(null);
  const [tab,        setTab]        = useState("games");
  const [screen,     setScreen]     = useState("home");
  const [dunaBalance,setDunaBalance]= useState(0);
  const [showDuna,   setShowDuna]   = useState(false);
  const [currency,   setCurrency]   = useState("sar"); // sar | usd
  // ── أونلاين ──────────────────────────────────────────────
  const online = useOnlineGame();
  const [showOnlineModal, setShowOnlineModal] = useState(false);

  const GAMES_MAP = {home:Home,billiards:Billiards,baloot:Baloot,jackaroo:Jackaroo,ludo:Ludo,chess:Chess};
  const GameScreen = GAMES_MAP[screen] || Home;

  // أيقونات SVG للتاب بار كمكوّن
  const TabIcon = ({id, col}) => {
    if (id==="profile") return(
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round">
        <circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/>
      </svg>
    );
    if (id==="games") return(
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round">
        <rect x="2" y="6" width="20" height="14" rx="4"/>
        <path d="M6 13h4M8 11v4"/>
        <circle cx="16" cy="13" r="1.2" fill={col}/>
        <circle cx="18" cy="11" r="1.2" fill={col}/>
      </svg>
    );
    if (id==="rooms") return(
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={col} strokeWidth="2" strokeLinecap="round">
        <path d="M3 18v-6a9 9 0 0 1 18 0v6"/>
        <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z"/>
        <path d="M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>
      </svg>
    );
    return null;
  };

  if (!authUser) return <LoginScreen onSuccess={u=>setAuthUser(u)}/>;

  const inGame = tab==="games" && screen!=="home";
  const TABS = [{id:"profile",label:"ملفي"},{id:"games",label:"الألعاب"},{id:"rooms",label:"الغرف"}];

  return (
    <>
      <GS/>
      <Stars/>

      {/* DunaCenter Overlay */}
      {showDuna && (
        <DunaCenter
          onClose={()=>setShowDuna(false)}
          dunaBalance={dunaBalance}
          setDunaBalance={setDunaBalance}
          currency={currency}
        />
      )}

      <div style={{paddingBottom: inGame ? 0 : 72}}>
        {tab==="profile" && <ProfileTab userName={authUser.name} onLogout={()=>setAuthUser(null)}/>}
        {tab==="rooms"   && <RoomsTab userName={authUser.name}/>}
        {tab==="games"   && (
          <>
            <GameScreen
              onBack={()=>{ setScreen("home"); online.leaveRoom(); }}
              onSelect={id=>setScreen(id)}
              online={screen!=="home" ? online : null}
              onShowOnline={()=>setShowOnlineModal(true)}
            />
            <VoiceChat/>
          </>
        )}
        {showOnlineModal && screen!=="home" && (
          <OnlineRoomModal
            online={online}
            gameId={screen}
            onClose={()=>setShowOnlineModal(false)}
          />
        )}
      </div>

      {/* Tab Bar */}
      {!inGame && (
        <div style={{
          position:"fixed",bottom:0,left:0,right:0,zIndex:9999,
          background:"linear-gradient(180deg,rgba(6,2,26,0) 0%,rgba(6,2,26,.97) 18%)",
          paddingBottom:"env(safe-area-inset-bottom,8px)",
          display:"flex",justifyContent:"center",
        }}>
          <div style={{
            display:"flex",gap:4,padding:"8px 12px",margin:"0 12px 8px",
            borderRadius:26,background:"rgba(10,5,28,.95)",
            border:"1px solid rgba(124,58,237,.28)",
            backdropFilter:"blur(20px)",
            boxShadow:"0 -4px 32px rgba(0,0,0,.6)",
            width:"100%",maxWidth:420,
          }}>
            {TABS.map(t => {
              const active = tab===t.id;
              const col    = active ? "#c4a0ff" : "rgba(200,180,255,.4)";
              return (
                <button key={t.id}
                  onClick={()=>{setTab(t.id);if(t.id==="games")setScreen("home");}}
                  style={{
                    flex:1,padding:"9px 6px 7px",borderRadius:20,border:"none",cursor:"pointer",
                    background:active?"linear-gradient(135deg,rgba(124,58,237,.45),rgba(124,58,237,.25))":"transparent",
                    display:"flex",flexDirection:"column",alignItems:"center",gap:3,
                    transition:"all .25s",
                    transform:active?"scale(1.05)":"scale(1)",
                    boxShadow:active?"0 0 18px rgba(124,58,237,.35)":"none",
                  }}>
                  <TabIcon id={t.id} col={col}/>
                  <span style={{
                    fontSize:10,fontFamily:"'Cairo',sans-serif",
                    fontWeight:active?800:600,color:col,
                  }}>{t.label}</span>
                  {active&&<div style={{width:18,height:3,borderRadius:2,background:"#7c3aed",boxShadow:"0 0 8px #7c3aed"}}/>}
                </button>
              );
            })}

            {/* زر دونا سنتر */}
            <button onClick={()=>setShowDuna(true)} style={{
              padding:"6px 8px 5px",borderRadius:20,border:"none",cursor:"pointer",
              background:"linear-gradient(135deg,rgba(240,180,41,.25),rgba(217,119,6,.15))",
              border:"1px solid rgba(240,180,41,.35)",
              display:"flex",flexDirection:"column",alignItems:"center",gap:2,
              position:"relative",minWidth:54,
              boxShadow:"0 0 14px rgba(240,180,41,.2)",
            }}>
              <span style={{fontSize:18,lineHeight:1}}>💎</span>
              <span style={{fontSize:9,fontFamily:"'Cairo',sans-serif",fontWeight:800,color:"#f0b429",whiteSpace:"nowrap"}}>دونا</span>
              {dunaBalance > 0 && (
                <div style={{
                  position:"absolute",top:2,right:2,
                  minWidth:16,height:16,borderRadius:8,
                  background:"#f0b429",
                  display:"flex",alignItems:"center",justifyContent:"center",
                  fontSize:8,fontWeight:900,color:"#1a1a1a",padding:"0 3px",
                }}>{dunaBalance > 999 ? "1K+" : dunaBalance}</div>
              )}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

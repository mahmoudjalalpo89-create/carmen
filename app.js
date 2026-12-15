const $ = id => document.getElementById(id);
$("year").textContent = new Date().getFullYear();

const socket = io();
let localStream = null, pc = null, partnerReady = false, isInitiator = false, queuedCandidates = [];
let config = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

fetch("/api/config").then(r => r.json()).then(c => {
  config = { iceServers: c.iceServers || config.iceServers };
  if (!c.imageSharingEnabled) $("status").textContent = "مشاركة الصور متوقفة مؤقتاً حتى يتم ربط خدمة فحص المحتوى.";
}).catch(()=>{});

function status(text) { $("status").textContent = text; }
function chatStatus(text) { $("chatStatus").textContent = text; }
function addMessage(content, mine = false, isImage = false) {
  document.querySelector(".empty")?.remove();
  const div = document.createElement("div");
  div.className = "bubble" + (mine ? " mine" : "");
  if (isImage) {
    const img = document.createElement("img");
    img.src = content; img.alt = "صورة مرسلة"; div.append(img);
  } else div.textContent = content;
  $("messages").append(div); $("messages").scrollTop = $("messages").scrollHeight;
}
async function startMedia() {
  if (localStream) return localStream;
  localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  $("localVideo").srcObject = localStream;
  $("localVideo").style.display = "block";
  $("localVideo").parentElement.style.display = "block";
  $("micBtn").disabled = $("camBtn").disabled = false;
  return localStream;
}
function closePeer() {
  if (pc) { pc.ontrack = pc.onicecandidate = null; pc.close(); pc = null; }
  $("remoteVideo").srcObject = null; $("remoteVideo").style.display = "none";
  $("remotePlaceholder").classList.remove("hidden"); partnerReady = false; queuedCandidates = [];
}
async function makePeer() {
  closePeer();
  pc = new RTCPeerConnection(config);
  localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  pc.ontrack = e => {
    $("remoteVideo").srcObject = e.streams[0];
    $("remoteVideo").style.display = "block";
    $("remotePlaceholder").classList.add("hidden");
  };
  pc.onicecandidate = e => { if (e.candidate) socket.emit("webrtc-ice", e.candidate); };
  pc.onconnectionstatechange = () => {
    if (pc && ["failed","disconnected"].includes(pc.connectionState)) status("انقطع الاتصال. جرّب التالي.");
  };
}
async function search() {
  try {
    await startMedia();
    $("startBtn").disabled = true; $("nextBtn").disabled = false; $("stopBtn").disabled = false;
    status("نبحث عن شخص متاح...");
    chatStatus("جارٍ البحث"); socket.emit("find-partner");
  } catch (e) { status("لم نتمكن من تشغيل الكاميرا أو المايك. اسمح بالوصول واستخدم HTTPS."); }
}
$("startBtn").onclick = search;
$("nextBtn").onclick = () => { closePeer(); $("messages").innerHTML = '<div class="empty">بدأت محادثة جديدة.</div>'; chatStatus("جارٍ البحث"); status("نبحث عن شخص جديد..."); socket.emit("next"); };
$("stopBtn").onclick = stopAll;
function stopAll() {
  socket.emit("stop"); closePeer();
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  localStream = null; $("localVideo").srcObject = null; $("localVideo").style.display = "none"; $("localVideo").parentElement.style.display = "none";
  $("startBtn").disabled = false; $("nextBtn").disabled = true; $("stopBtn").disabled = true;
  $("micBtn").disabled = $("camBtn").disabled = true; chatStatus("بانتظار الاتصال"); status("تم إنهاء المحادثة.");
}
$("micBtn").onclick = () => {
  const track = localStream?.getAudioTracks()[0]; if (!track) return;
  track.enabled = !track.enabled; $("micBtn").textContent = track.enabled ? "🎙️ كتم المايك" : "🎙️ تشغيل المايك";
};
$("camBtn").onclick = () => {
  const track = localStream?.getVideoTracks()[0]; if (!track) return;
  track.enabled = !track.enabled; $("camBtn").textContent = track.enabled ? "📷 إيقاف الكاميرا" : "📷 تشغيل الكاميرا";
};
$("chatForm").onsubmit = e => {
  e.preventDefault(); const text = $("message").value.trim(); if (!text) return;
  socket.emit("chat-message", text); $("message").value = "";
};
$("imageFile").onchange = async e => {
  const file = e.target.files[0]; if (!file) return;
  if (file.size > 2 * 1024 * 1024) { status("الصورة يجب أن تكون أقل من 2MB."); return; }
  if (!["image/jpeg","image/png","image/webp"].includes(file.type)) { status("صيغة الصورة غير مدعومة."); return; }
  const reader = new FileReader();
  reader.onload = () => socket.emit("image-message", reader.result);
  reader.readAsDataURL(file); e.target.value = "";
};
$("reportBtn").onclick = () => {
  const category = prompt("نوع البلاغ: nudity / harassment / spam / other", "nudity");
  if (!category) return;
  const description = prompt("اكتب وصفاً مختصراً للمخالفة (لا تضع معلومات شخصية):", "") || "";
  socket.emit("report", { category, description });
};
socket.on("welcome", () => {});
socket.on("searching", () => { status("أنت في قائمة الانتظار. نبحث عن شخص..."); chatStatus("جارٍ البحث"); });
socket.on("matched", async data => {
  try {
    isInitiator = !!data.initiator; partnerReady = true;
    await makePeer();
    $("nextBtn").disabled = false; $("reportBtn").disabled = false;
    status("تم العثور على شخص! يمكنكما بدء الحديث."); chatStatus("متصل بشخص عشوائي");
    if (isInitiator) { const offer = await pc.createOffer(); await pc.setLocalDescription(offer); socket.emit("webrtc-offer", offer); }
  } catch (e) { status("تعذر إنشاء مكالمة الفيديو. جرّب التالي."); }
});
socket.on("webrtc-offer", async offer => {
  if (!pc) await makePeer();
  await pc.setRemoteDescription(offer);
  for (const c of queuedCandidates) await pc.addIceCandidate(c);
  queuedCandidates = [];
  const answer = await pc.createAnswer(); await pc.setLocalDescription(answer); socket.emit("webrtc-answer", answer);
});
socket.on("webrtc-answer", async answer => { if (pc) { await pc.setRemoteDescription(answer); for (const c of queuedCandidates) await pc.addIceCandidate(c); queuedCandidates = []; } });
socket.on("webrtc-ice", async candidate => {
  if (pc?.remoteDescription) await pc.addIceCandidate(candidate); else queuedCandidates.push(candidate);
});
socket.on("chat-message", m => addMessage(m.text, m.from === socket.id));
socket.on("image-message", m => addMessage(m.dataUrl, m.from === socket.id, true));
socket.on("content-blocked", m => status(m.message));
socket.on("peer-left", () => { closePeer(); chatStatus("انتهت المحادثة"); status("انتهى اتصال الطرف الآخر. اضغط التالي للبحث مجدداً."); });
socket.on("report-received", () => status("تم إرسال البلاغ للمراجعة. شكراً لمساعدتك."));
socket.on("moderated", m => { alert(m.message); stopAll(); });

// Admin area
$("adminBtn").onclick = () => { $("app").classList.add("hidden"); $("admin").classList.remove("hidden"); };
$("loginForm").onsubmit = async e => {
  e.preventDefault();
  const response = await fetch("/api/admin/login", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({password:$("adminPassword").value}) });
  if (!response.ok) { $("loginError").textContent = "كلمة المرور غير صحيحة."; return; }
  $("loginBox").classList.add("hidden"); $("dashboard").classList.remove("hidden"); $("logoutBtn").classList.remove("hidden");
  await loadAdmin();
};
async function adminFetch(url, options={}) {
  const r = await fetch(url, { ...options, headers: { "content-type":"application/json", ...(options.headers||{}) } });
  if (r.status === 401) { $("dashboard").classList.add("hidden"); $("loginBox").classList.remove("hidden"); throw new Error("Unauthorized"); }
  return r.json();
}
async function loadAdmin() {
  try {
    const [stats, reports] = await Promise.all([adminFetch("/api/admin/stats"), adminFetch("/api/admin/reports")]);
    renderStats(stats); renderReports(reports);
  } catch {}
}
function renderStats(s) { $("online").textContent=s.online; $("active").textContent=s.activeChats; $("reportCount").textContent=s.reports; }
function renderReports(items) {
  $("reportCount").textContent=items.filter(x=>x.status==="pending").length;
  $("reportList").innerHTML = "";
  if (!items.length) { $("reportList").textContent="لا توجد بلاغات حالياً."; return; }
  items.forEach(item => {
    const div=document.createElement("div"); div.className="report";
    const title=document.createElement("b"); title.textContent=`${item.category} — ${item.status}`;
    const meta=document.createElement("small"); meta.textContent=`${new Date(item.createdAt).toLocaleString()} · ${item.description || "بدون وصف"}`;
    div.append(title, document.createElement("br"), meta);
    if(item.status==="pending"){
      const done=document.createElement("button"); done.textContent="تمت المراجعة"; done.onclick=async()=>{await adminFetch(`/api/admin/reports/${item.id}/resolve`,{method:"POST"});loadAdmin();};
      const ban=document.createElement("button"); ban.textContent="حظر المستخدم"; ban.onclick=async()=>{if(confirm("تأكيد حظر المستخدم؟")){await adminFetch(`/api/admin/reports/${item.id}/ban`,{method:"POST"});loadAdmin();}};
      div.append(done,ban);
    }
    $("reportList").append(div);
  });
}
$("logoutBtn").onclick = async () => { await adminFetch("/api/admin/logout",{method:"POST"}); $("dashboard").classList.add("hidden"); $("loginBox").classList.remove("hidden"); $("logoutBtn").classList.add("hidden"); };

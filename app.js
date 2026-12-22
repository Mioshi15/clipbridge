/* ClipBridge — Live Peer-to-Peer Shared Clipboard (iPhone <-> Samsung Tablet) */
(() => {
  const ROOM_STORAGE_KEY = 'clipbridge_room_v1';
  const PEER_PREFIX = 'clipbridge-p2p-v1-';
  const MAX_SLOTS = 3; // Supports iPhone + Samsung Tablet (+ optional laptop)
  const CHUNK_SIZE = 64 * 1024; // 64 KB chunks keep Safari & Android WebRTC buffers stable
  const MAX_BUFFER_BYTES = 1024 * 1024; // 1 MB SCTP backpressure threshold

  const els = {
    statusDot: document.getElementById('statusDot'),
    statusText: document.getElementById('statusText'),
    roomCodeDisplay: document.getElementById('roomCodeDisplay'),
    modalRoomCode: document.getElementById('modalRoomCode'),
    pairBtn: document.getElementById('pairBtn'),
    openPairEmptyBtn: document.getElementById('openPairEmptyBtn'),
    pairModal: document.getElementById('pairModal'),
    closePairBtn: document.getElementById('closePairBtn'),
    qrContainer: document.getElementById('qrContainer'),
    copyLinkBtn: document.getElementById('copyLinkBtn'),
    joinRoomForm: document.getElementById('joinRoomForm'),
    joinRoomInput: document.getElementById('joinRoomInput'),
    inlineJoinForm: document.getElementById('inlineJoinForm'),
    inlineJoinInput: document.getElementById('inlineJoinInput'),
    newRoomBtn: document.getElementById('newRoomBtn'),
    pasteSendBtn: document.getElementById('pasteSendBtn'),
    photoInput: document.getElementById('photoInput'),
    textForm: document.getElementById('textForm'),
    textInput: document.getElementById('textInput'),
    clipList: document.getElementById('clipList'),
    emptyState: document.getElementById('emptyState'),
    clearFeedBtn: document.getElementById('clearFeedBtn'),
    httpsWarning: document.getElementById('httpsWarning'),
    wakeLockBtn: document.getElementById('wakeLockBtn'),
    wakeLockIcon: document.getElementById('wakeLockIcon'),
    wakeLockLabel: document.getElementById('wakeLockLabel'),
    dropZone: document.getElementById('dropZone'),
    dropOverlay: document.getElementById('dropOverlay'),
    toast: document.getElementById('toast'),
  };

  let roomCode = '';
  let mySlot = 1;
  let peer = null;
  let reconnectTimer = null;
  let discoveryTimer = null;
  let wakeLockSentinel = null;
  let wantWakeLock = false;

  // Map<remoteSlot, { conn, deviceName }>
  const peers = new Map();
  // Map<clipId, { meta, chunks, receivedBytes, cardEl, progressFillEl, statusLabelEl }>
  const incomingTransfers = new Map();
  // Map<clipId, { type, text, blob, pngBlobPromise, objectUrl, fileName }>
  const clipStore = new Map();

  const myDeviceName = detectDeviceName();

  function detectDeviceName() {
    const ua = navigator.userAgent || '';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/SM-T|SM-X|Galaxy Tab/i.test(ua)) return 'Samsung Tab';
    if (/Samsung|SM-/i.test(ua)) return 'Samsung';
    if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android Phone' : 'Android Tab';
    if (/Macintosh/i.test(ua)) return 'Mac';
    if (/Windows/i.test(ua)) return 'Windows PC';
    return 'Device';
  }

  function generateRoomCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  }

  function sanitizeRoomCode(raw) {
    return (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }

  function formatRoomCode(code) {
    return code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
  }

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => els.toast.classList.add('hidden'), 2400);
  }

  function setStatus(state, text) {
    els.statusDot.dataset.state = state;
    els.statusText.textContent = text;
  }

  function refreshConnectionStatus() {
    const connectedNames = [];
    for (const info of peers.values()) {
      if (info.conn && info.conn.open) {
        connectedNames.push(info.deviceName || 'Peer');
      }
    }
    if (connectedNames.length > 0) {
      setStatus('connected', `Live with ${connectedNames.join(', ')}`);
    } else if (peer && !peer.disconnected && !peer.destroyed) {
      setStatus('ready', `Waiting for peer in ${formatRoomCode(roomCode)}…`);
    } else {
      setStatus('connecting', 'Reconnecting…');
    }
  }

  function peerIdForSlot(code, slot) {
    return `${PEER_PREFIX}${code}-${slot}`;
  }

  function parseSlotFromPeerId(id) {
    const prefix = `${PEER_PREFIX}${roomCode}-`;
    if (!id || !id.startsWith(prefix)) return null;
    const n = Number(id.slice(prefix.length));
    return Number.isInteger(n) ? n : null;
  }

  /* ---------------- Room Initialization & Pairing ---------------- */

  function initRoom() {
    if (!window.isSecureContext) {
      els.httpsWarning.classList.remove('hidden');
    }

    const params = new URLSearchParams(window.location.search);
    const urlRoom = sanitizeRoomCode(params.get('room'));
    const hashRoom = sanitizeRoomCode(window.location.hash.replace(/^#/, ''));
    const savedRoom = sanitizeRoomCode(localStorage.getItem(ROOM_STORAGE_KEY));

    roomCode =
      urlRoom.length === 6
        ? urlRoom
        : hashRoom.length === 6
          ? hashRoom
          : savedRoom.length === 6
            ? savedRoom
            : generateRoomCode();
    applyRoomCode(roomCode, false);

    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  function applyRoomCode(newCode, notify = true) {
    roomCode = newCode;
    localStorage.setItem(ROOM_STORAGE_KEY, roomCode);

    // Keep ?room=CODE in URL so iOS "Add to Home Screen" preserves pairing automatically
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('room', roomCode);
    window.history.replaceState({}, '', nextUrl.toString());

    const formatted = formatRoomCode(roomCode);
    els.roomCodeDisplay.textContent = formatted;
    els.modalRoomCode.textContent = formatted;
    renderQrCode(nextUrl.toString());

    if (notify) {
      showToast(`Switched to room ${formatted}`);
    }
    startPeerAtSlot(1);
  }

  function renderQrCode(url) {
    els.qrContainer.innerHTML = '';
    if (typeof window.qrcode !== 'function') {
      els.qrContainer.textContent = url;
      return;
    }
    const qr = window.qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    els.qrContainer.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true });
  }

  /* ---------------- WebRTC PeerJS Mesh (Deterministic Slots) ---------------- */

  function teardownPeer() {
    clearTimeout(reconnectTimer);
    clearInterval(discoveryTimer);
    for (const { conn } of peers.values()) {
      try { conn.close(); } catch (_) {}
    }
    peers.clear();
    if (peer) {
      try { peer.destroy(); } catch (_) {}
      peer = null;
    }
  }

  function startPeerAtSlot(slotToTry) {
    teardownPeer();
    mySlot = slotToTry;
    setStatus('connecting', 'Connecting P2P…');

    if (typeof window.Peer !== 'function') {
      setStatus('error', 'PeerJS failed to load (check internet)');
      return;
    }

    const desiredId = peerIdForSlot(roomCode, mySlot);
    const instance = new window.Peer(desiredId, {
      debug: 0,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun.cloudflare.com:3478' },
        ],
      },
    });
    peer = instance;

    instance.on('open', () => {
      if (peer !== instance) return;
      refreshConnectionStatus();
      discoverOtherSlots();
      clearInterval(discoveryTimer);
      discoveryTimer = setInterval(discoverOtherSlots, 4500);
    });

    instance.on('connection', (conn) => {
      if (peer !== instance) return;
      setupDataConnection(conn);
    });

    instance.on('disconnected', () => {
      if (peer !== instance) return;
      refreshConnectionStatus();
      try {
        instance.reconnect();
      } catch (_) {
        scheduleRestart();
      }
    });

    instance.on('error', (err) => {
      if (peer !== instance) return;
      if (err && err.type === 'unavailable-id') {
        // That slot is occupied by our other device! Claim the next slot and connect to it.
        if (mySlot < MAX_SLOTS) {
          startPeerAtSlot(mySlot + 1);
        } else {
          setStatus('error', 'Room full (max 3 live devices)');
        }
        return;
      }
      if (err && err.type === 'peer-unavailable') {
        // Normal when probing an empty slot in our room
        return;
      }
      refreshConnectionStatus();
      scheduleRestart();
    });
  }

  function scheduleRestart() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      if (!peer || peer.destroyed || peer.disconnected) {
        startPeerAtSlot(1);
      }
    }, 2500);
  }

  function discoverOtherSlots() {
    if (!peer || peer.disconnected || peer.destroyed) return;
    for (let slot = 1; slot <= MAX_SLOTS; slot++) {
      if (slot === mySlot) continue;
      const existing = peers.get(slot);
      if (existing && existing.conn && existing.conn.open) continue;

      // Higher slot initiates to lower slot, or if completely alone probe lower/higher gently
      if (mySlot > slot || peers.size === 0) {
        const targetId = peerIdForSlot(roomCode, slot);
        const conn = peer.connect(targetId, { reliable: true });
        setupDataConnection(conn);
      }
    }
  }

  function setupDataConnection(conn) {
    const remoteSlot = parseSlotFromPeerId(conn.peer);
    if (!remoteSlot) return;

    conn.on('open', () => {
      const prev = peers.get(remoteSlot);
      if (prev && prev.conn && prev.conn !== conn && prev.conn.open) {
        // Tie-breaker so we don't keep duplicate bidirectional channels
        if (mySlot < remoteSlot) {
          try { conn.close(); } catch (_) {}
          return;
        }
        try { prev.conn.close(); } catch (_) {}
      }

      peers.set(remoteSlot, { conn, deviceName: prev?.deviceName || 'Peer' });
      conn.send({ type: 'hello', deviceName: myDeviceName });
      refreshConnectionStatus();
    });

    conn.on('data', (msg) => handlePeerMessage(remoteSlot, conn, msg));

    const onClose = () => {
      const cur = peers.get(remoteSlot);
      if (cur && cur.conn === conn) {
        peers.delete(remoteSlot);
        refreshConnectionStatus();
      }
    };
    conn.on('close', onClose);
    conn.on('error', onClose);
  }

  function getOpenConnections() {
    const list = [];
    for (const { conn } of peers.values()) {
      if (conn && conn.open) list.push(conn);
    }
    return list;
  }

  /* ---------------- Sending & Receiving Clips ---------------- */

  function handlePeerMessage(remoteSlot, conn, msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') {
      const entry = peers.get(remoteSlot);
      if (entry) {
        entry.deviceName = msg.deviceName || 'Peer';
        refreshConnectionStatus();
      }
      return;
    }

    if (msg.type === 'clip-text') {
      addTextClipCard({
        id: msg.id,
        text: msg.text,
        sender: msg.sender || 'Peer',
        isSelf: false,
      });
      navigator.vibrate?.(25);
      return;
    }

    if (msg.type === 'clip-start') {
      const cardInfo = createIncomingProgressCard(msg);
      incomingTransfers.set(msg.id, {
        meta: msg,
        chunks: new Array(msg.totalChunks),
        receivedChunks: 0,
        receivedBytes: 0,
        ...cardInfo,
      });
      return;
    }

    if (msg.type === 'clip-chunk') {
      const transfer = incomingTransfers.get(msg.id);
      if (!transfer) return;
      const buf = msg.data instanceof ArrayBuffer
        ? msg.data
        : msg.data?.buffer instanceof ArrayBuffer
          ? msg.data.buffer.slice(msg.data.byteOffset, msg.data.byteOffset + msg.data.byteLength)
          : msg.data;

      transfer.chunks[msg.index] = buf;
      transfer.receivedChunks += 1;
      transfer.receivedBytes += buf?.byteLength || 0;

      const pct = Math.min(100, Math.round((transfer.receivedChunks / transfer.meta.totalChunks) * 100));
      transfer.progressFillEl.style.width = `${pct}%`;
      transfer.statusLabelEl.textContent = `Receiving from ${transfer.meta.sender}… ${pct}%`;
      return;
    }

    if (msg.type === 'clip-end') {
      const transfer = incomingTransfers.get(msg.id);
      if (!transfer) return;
      incomingTransfers.delete(msg.id);

      const blob = new Blob(transfer.chunks, { type: transfer.meta.mimeType || 'image/png' });
      finalizeImageClipCard({
        id: transfer.meta.id,
        blob,
        fileName: transfer.meta.fileName || 'clip.png',
        sender: transfer.meta.sender || 'Peer',
        isSelf: false,
        existingCardEl: transfer.cardEl,
      });
      navigator.vibrate?.(35);
    }
  }

  async function sendTextClip(rawText) {
    const text = (rawText || '').trim();
    if (!text) return;

    const id = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const openConns = getOpenConnections();
    for (const conn of openConns) {
      conn.send({
        type: 'clip-text',
        id,
        text,
        sender: myDeviceName,
      });
    }

    addTextClipCard({ id, text, sender: `${myDeviceName} (You)`, isSelf: true });
    if (openConns.length === 0) {
      showToast('Added locally — open room on other device to beam live');
    } else {
      showToast('Sent to paired device');
    }
  }

  async function waitForBufferDrain(conn) {
    const dc = conn.dataChannel;
    if (!dc) return;
    while (dc.readyState === 'open' && dc.bufferedAmount > MAX_BUFFER_BYTES) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  async function sendImageBlob(blob, fileName = 'photo.png') {
    if (!blob) return;
    const id = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const openConns = getOpenConnections();

    // Render locally right away
    finalizeImageClipCard({
      id,
      blob,
      fileName,
      sender: `${myDeviceName} (You)`,
      isSelf: true,
    });

    if (openConns.length === 0) {
      showToast('No peer awake yet — open room on your other device');
      return;
    }

    const buffer = await blob.arrayBuffer();
    const totalBytes = buffer.byteLength;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / CHUNK_SIZE));

    for (const conn of openConns) {
      conn.send({
        type: 'clip-start',
        id,
        mimeType: blob.type || 'image/png',
        fileName,
        totalBytes,
        totalChunks,
        sender: myDeviceName,
      });
    }

    for (let i = 0; i < totalChunks; i++) {
      const slice = buffer.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      for (const conn of openConns) {
        await waitForBufferDrain(conn);
        conn.send({
          type: 'clip-chunk',
          id,
          index: i,
          data: slice,
        });
      }
    }

    for (const conn of openConns) {
      conn.send({ type: 'clip-end', id });
    }
    showToast(`Beamed (${formatBytes(totalBytes)})`);
  }

  /* ---------------- Lossless Image -> PNG Clipboard Pipeline ---------------- */

  function ensurePngBlob(blob) {
    if (blob.type === 'image/png') {
      return Promise.resolve(blob);
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        canvas.toBlob((pngBlob) => {
          if (pngBlob) resolve(pngBlob);
          else reject(new Error('PNG conversion failed'));
        }, 'image/png');
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not decode image'));
      };
      img.src = url;
    });
  }

  async function copyClipToSystemClipboard(id, btnEl) {
    const item = clipStore.get(id);
    if (!item) return;

    try {
      if (item.type === 'text') {
        await navigator.clipboard.writeText(item.text);
      } else {
        if (!window.ClipboardItem || !navigator.clipboard?.write) {
          throw new Error('ClipboardItem API unavailable (use HTTPS)');
        }
        // Passing the pre-warmed PNG Promise directly preserves user-gesture activation on Safari & Android Chrome
        const clipItem = new ClipboardItem({ 'image/png': item.pngBlobPromise });
        await navigator.clipboard.write([clipItem]);
      }

      navigator.vibrate?.(25);
      const origHtml = btnEl.dataset.origLabel || btnEl.textContent;
      btnEl.dataset.origLabel = origHtml;
      btnEl.classList.add('copied');
      btnEl.textContent = item.type === 'image' ? '✓ Copied! Paste in Notes' : '✓ Copied Text!';
      setTimeout(() => {
        btnEl.classList.remove('copied');
        btnEl.textContent = origHtml;
      }, 2200);
    } catch (err) {
      showToast(
        window.isSecureContext
          ? 'Press & hold the image to Copy'
          : 'Open over HTTPS for 1-tap image copy (or press & hold image)'
      );
    }
  }

  async function pasteFromSystemClipboardAndSend() {
    if (!navigator.clipboard) {
      showToast('Tap the text box below and Paste');
      els.textInput.focus();
      return;
    }

    try {
      if (navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            const ext = imgType.split('/')[1] || 'png';
            await sendImageBlob(blob, `clipboard.${ext}`);
            return;
          }
        }
        for (const item of items) {
          if (item.types.includes('text/plain')) {
            const textBlob = await item.getType('text/plain');
            const text = await textBlob.text();
            if (text.trim()) {
              await sendTextClip(text);
              return;
            }
          }
        }
      }

      const fallbackText = await navigator.clipboard.readText();
      if (fallbackText && fallbackText.trim()) {
        await sendTextClip(fallbackText);
      } else {
        showToast('Clipboard looks empty');
      }
    } catch (_) {
      showToast('Tap inside the box below and hit Paste');
      els.textInput.focus();
    }
  }

  /* ---------------- Feed UI Rendering ---------------- */

  function revealFeed() {
    els.emptyState.classList.add('hidden');
    els.clearFeedBtn.classList.remove('hidden');
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function timeNowLabel() {
    return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function createIncomingProgressCard(meta) {
    revealFeed();
    const cardEl = document.createElement('article');
    cardEl.className = 'clip-card highlight-new';

    const metaRow = document.createElement('div');
    metaRow.className = 'clip-meta';
    const statusLabelEl = document.createElement('span');
    statusLabelEl.className = 'clip-badge';
    statusLabelEl.textContent = `Receiving from ${meta.sender}… 0%`;
    const sizeSpan = document.createElement('span');
    sizeSpan.textContent = formatBytes(meta.totalBytes || 0);
    metaRow.append(statusLabelEl, sizeSpan);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const progressFillEl = document.createElement('div');
    progressFillEl.className = 'progress-fill';
    track.appendChild(progressFillEl);

    cardEl.append(metaRow, track);
    els.clipList.prepend(cardEl);
    return { cardEl, progressFillEl, statusLabelEl };
  }

  function finalizeImageClipCard({ id, blob, fileName, sender, isSelf, existingCardEl }) {
    revealFeed();
    const objectUrl = URL.createObjectURL(blob);
    // Pre-warm lossless PNG right away so 1-tap copy on Samsung is instantaneous
    const pngBlobPromise = ensurePngBlob(blob).catch(() => blob);

    clipStore.set(id, {
      type: 'image',
      blob,
      pngBlobPromise,
      objectUrl,
      fileName,
    });

    const cardEl = existingCardEl || document.createElement('article');
    cardEl.className = `clip-card${isSelf ? '' : ' highlight-new'}`;
    cardEl.innerHTML = '';

    const metaRow = document.createElement('div');
    metaRow.className = 'clip-meta';
    const senderBadge = document.createElement('span');
    senderBadge.className = 'clip-badge';
    senderBadge.textContent = `🖼️ ${sender}`;
    const infoSpan = document.createElement('span');
    infoSpan.textContent = `${formatBytes(blob.size)} • ${timeNowLabel()}`;
    metaRow.append(senderBadge, infoSpan);

    const previewWrap = document.createElement('div');
    previewWrap.className = 'clip-preview-wrap';
    const img = document.createElement('img');
    img.className = 'clip-preview-img';
    img.src = objectUrl;
    img.alt = fileName;
    img.draggable = true; // Supports split-screen drag straight into Samsung Notes!
    previewWrap.appendChild(img);

    const actions = document.createElement('div');
    actions.className = 'clip-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-clip-btn';
    copyBtn.textContent = 'Copy Image to Clipboard';
    copyBtn.addEventListener('click', () => copyClipToSystemClipboard(id, copyBtn));

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'save-file-btn';
    saveBtn.textContent = 'Save';
    saveBtn.addEventListener('click', async () => {
      const shareFile = new File([blob], fileName, { type: blob.type || 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
        try {
          await navigator.share({ files: [shareFile], title: fileName });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = fileName;
      a.click();
    });

    actions.append(copyBtn, saveBtn);
    cardEl.append(metaRow, previewWrap, actions);

    if (!existingCardEl) {
      els.clipList.prepend(cardEl);
    }
  }

  function addTextClipCard({ id, text, sender, isSelf }) {
    revealFeed();
    clipStore.set(id, { type: 'text', text });

    const cardEl = document.createElement('article');
    cardEl.className = `clip-card${isSelf ? '' : ' highlight-new'}`;

    const metaRow = document.createElement('div');
    metaRow.className = 'clip-meta';
    const senderBadge = document.createElement('span');
    senderBadge.className = 'clip-badge';
    senderBadge.textContent = `📝 ${sender}`;
    const timeSpan = document.createElement('span');
    timeSpan.textContent = timeNowLabel();
    metaRow.append(senderBadge, timeSpan);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'clip-text-body';
    bodyEl.textContent = text;

    const actions = document.createElement('div');
    actions.className = 'clip-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-clip-btn';
    copyBtn.textContent = 'Copy Text';
    copyBtn.addEventListener('click', () => copyClipToSystemClipboard(id, copyBtn));
    actions.appendChild(copyBtn);

    cardEl.append(metaRow, bodyEl, actions);
    els.clipList.prepend(cardEl);
  }

  /* ---------------- Screen Wake Lock (Study Mode) ---------------- */

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      showToast('Screen Wake Lock not supported on this browser');
      return;
    }
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wantWakeLock = true;
      updateWakeLockUi(true);
      wakeLockSentinel.addEventListener('release', () => {
        if (!wantWakeLock) updateWakeLockUi(false);
      });
    } catch (_) {
      showToast('Could not keep screen awake');
    }
  }

  async function toggleWakeLock() {
    if (wantWakeLock && wakeLockSentinel) {
      wantWakeLock = false;
      try { await wakeLockSentinel.release(); } catch (_) {}
      wakeLockSentinel = null;
      updateWakeLockUi(false);
      showToast('Screen sleep restored');
    } else {
      await requestWakeLock();
      if (wantWakeLock) showToast('Study Mode: screen stays awake');
    }
  }

  function updateWakeLockUi(active) {
    els.wakeLockBtn.classList.toggle('active', active);
    els.wakeLockIcon.textContent = active ? '☀️' : '🌙';
    els.wakeLockLabel.textContent = active ? 'Awake: On' : 'Awake: Off';
  }

  /* ---------------- Event Listeners ---------------- */

  els.pasteSendBtn.addEventListener('click', pasteFromSystemClipboardAndSend);

  els.photoInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    for (const file of files) {
      await sendImageBlob(file, file.name);
    }
    els.photoInput.value = '';
  });

  els.textForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = els.textInput.value;
    if (!val.trim()) return;
    els.textInput.value = '';
    await sendTextClip(val);
  });

  // Global paste event (works even when tapping Paste inside the input box on iPhone!)
  window.addEventListener('paste', async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (imgItem) {
      e.preventDefault();
      const file = imgItem.getAsFile();
      if (file) await sendImageBlob(file, file.name || 'pasted.png');
      return;
    }
    // If pasting text outside an input field, beam immediately
    if (
      document.activeElement !== els.textInput &&
      document.activeElement !== els.joinRoomInput &&
      document.activeElement !== els.inlineJoinInput
    ) {
      const text = e.clipboardData?.getData('text/plain');
      if (text && text.trim()) {
        e.preventDefault();
        await sendTextClip(text);
      }
    }
  });

  // Drag & drop images onto the window
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      dragDepth++;
      els.dropOverlay.classList.remove('hidden');
    }
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.classList.add('hidden');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.add('hidden');
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith('image/'));
    for (const file of files) {
      await sendImageBlob(file, file.name);
    }
  });

  // Clear feed
  els.clearFeedBtn.addEventListener('click', () => {
    for (const item of clipStore.values()) {
      if (item.objectUrl) URL.revokeObjectURL(item.objectUrl);
    }
    clipStore.clear();
    els.clipList.innerHTML = '';
    els.clearFeedBtn.classList.add('hidden');
    els.emptyState.classList.remove('hidden');
  });

  // Pairing modal controls
  const openModal = () => els.pairModal.classList.remove('hidden');
  const closeModal = () => els.pairModal.classList.add('hidden');
  els.pairBtn.addEventListener('click', openModal);
  els.openPairEmptyBtn.addEventListener('click', openModal);
  els.closePairBtn.addEventListener('click', closeModal);
  els.pairModal.addEventListener('click', (e) => {
    if (e.target === els.pairModal) closeModal();
  });

  els.copyLinkBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showToast('Pair link copied');
    } catch (_) {
      showToast('Share the 6-character code above');
    }
  });

  els.joinRoomForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const cleaned = sanitizeRoomCode(els.joinRoomInput.value);
    if (cleaned.length !== 6) {
      showToast('Enter a 6-character room code');
      return;
    }
    els.joinRoomInput.value = '';
    applyRoomCode(cleaned, true);
    closeModal();
  });

  if (els.inlineJoinForm) {
    els.inlineJoinForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const cleaned = sanitizeRoomCode(els.inlineJoinInput.value);
      if (cleaned.length !== 6) {
        showToast('Enter a 6-character room code');
        return;
      }
      els.inlineJoinInput.value = '';
      els.inlineJoinInput.blur();
      applyRoomCode(cleaned, true);
    });
  }

  els.newRoomBtn.addEventListener('click', () => {
    applyRoomCode(generateRoomCode(), true);
  });

  els.wakeLockBtn.addEventListener('click', toggleWakeLock);

  // Instant recovery when unlocking iPhone or returning to Samsung floating window
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (wantWakeLock) requestWakeLock();
      if (!peer || peer.destroyed) {
        startPeerAtSlot(1);
      } else if (peer.disconnected) {
        try { peer.reconnect(); } catch (_) { startPeerAtSlot(1); }
      } else {
        discoverOtherSlots();
      }
    }
  });

  window.addEventListener('online', () => startPeerAtSlot(1));

  initRoom();
})();

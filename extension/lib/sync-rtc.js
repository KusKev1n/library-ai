// lib/sync-rtc.js — Двусторонняя P2P-синхронизация LibraryAI (ПК ↔ Телефон) через WebRTC DataChannel
// Сигналинг в 1 скан QR через бесплатный PeerJS WebSocket.
// Приоритет транспорта ICE: прямой Wi-Fi (host) → STUN (srflx) → TURN TCP/TLS (relay, пробивает VPN/NAT/файрвол).

const SIGNAL_WS_BASE = 'wss://0.peerjs.com/peerjs?key=peerjs';
const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' },
  {
    urls: [
      'turn:turn.evan-brass.net:3478?transport=udp',
      'turn:turn.evan-brass.net:3478?transport=tcp',
      'turns:turn.evan-brass.net:443?transport=tcp'
    ],
    username: 'user',
    credential: 'password'
  }
];
const CHUNK_SIZE = 16384;
const MAX_BUFFERED_AMOUNT = 256 * 1024;
const SIGNAL_ANSWER_TIMEOUT_MS = 8000;
const P2P_CONNECT_TIMEOUT_MS = 25000;

export function generatePairingCode(len = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => chars[b % chars.length]).join('');
}

function makePeerId(code, role) {
  return `libraryai_${code.toUpperCase().replace(/[^A-Z0-9]/g, '')}_${role}`;
}

function randomToken() {
  return Math.random().toString(36).slice(2, 12);
}

function makeSyncError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function resolveIceServers(customIceServers) {
  if (Array.isArray(customIceServers) && customIceServers.length > 0) {
    return [...customIceServers, ...DEFAULT_ICE_SERVERS];
  }
  return DEFAULT_ICE_SERVERS;
}

function serializeCandidate(cand) {
  if (!cand) return null;
  return typeof cand.toJSON === 'function' ? cand.toJSON() : cand;
}

async function addCandidateSafe(pc, cand) {
  if (!pc || pc.signalingState === 'closed') return;
  try {
    if (!cand || cand.candidate === '') {
      await pc.addIceCandidate(null);
    } else {
      await pc.addIceCandidate(new RTCIceCandidate(cand));
    }
  } catch (_) {}
}

async function reportSelectedPair(pc, onLog) {
  if (!pc || !onLog || typeof pc.getStats !== 'function') return;
  try {
    const stats = await pc.getStats();
    let selectedPair = null;
    const candidates = new Map();
    let selectedPairId = null;

    stats.forEach((report) => {
      if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
        candidates.set(report.id, report);
      } else if (report.type === 'transport' && report.selectedCandidatePairId) {
        selectedPairId = report.selectedCandidatePairId;
      }
    });

    if (selectedPairId && stats.has(selectedPairId)) {
      selectedPair = stats.get(selectedPairId);
    } else {
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && (report.nominated || report.selected) && report.state === 'succeeded') {
          selectedPair = report;
        }
      });
    }

    if (!selectedPair) return;
    const local = candidates.get(selectedPair.localCandidateId);
    const remote = candidates.get(selectedPair.remoteCandidateId);
    const lType = local?.candidateType || '?';
    const rType = remote?.candidateType || '?';
    const proto = (local?.relayProtocol || local?.protocol || '').toUpperCase();

    if (lType === 'relay' || rType === 'relay') {
      onLog(`Маршрут P2P: TURN-ретранслятор (${lType} ↔ ${rType}${proto ? ', ' + proto : ''}).`);
    } else if (lType === 'host' && rType === 'host') {
      onLog(`Маршрут P2P: прямой Wi-Fi (${lType} ↔ ${rType}${proto ? ', ' + proto : ''}).`, 'ok');
    } else {
      onLog(`Маршрут P2P: прямой через NAT/STUN (${lType} ↔ ${rType}${proto ? ', ' + proto : ''}).`, 'ok');
    }
  } catch (_) {}
}

/**
 * Протокол передачи больших JSON-сообщений (с обложками и картинками) поверх WebRTC DataChannel.
 * Сохраняет строгий порядок асинхронной обработки входящих сообщений (чтобы SYNC_DONE не обгонял запись последней книги).
 */
function attachFramedChannel(dc, onMessage, onProgress) {
  let incomingMeta = null;
  let incomingParts = [];
  let receivedLen = 0;
  let msgQueue = Promise.resolve();

  const enqueue = (parsed) => {
    msgQueue = msgQueue.then(() => onMessage?.(parsed)).catch(() => {});
  };

  dc.onmessage = (ev) => {
    const raw = ev.data;
    if (typeof raw !== 'string') return;
    if (raw.startsWith('META:')) {
      try {
        incomingMeta = JSON.parse(raw.slice(5));
      } catch (_) {
        incomingMeta = { len: 0 };
      }
      incomingParts = [];
      receivedLen = 0;
      return;
    }
    if (raw.startsWith('CHUNK:')) {
      const part = raw.slice(6);
      incomingParts.push(part);
      receivedLen += part.length;
      if (incomingMeta && onProgress) {
        onProgress('download', Math.min(100, Math.round((receivedLen / Math.max(1, incomingMeta.len)) * 100)));
      }
      return;
    }
    if (raw === 'END') {
      const joined = incomingParts.join('');
      incomingMeta = null;
      incomingParts = [];
      receivedLen = 0;
      try {
        enqueue(JSON.parse(joined));
      } catch (_) {}
      return;
    }
    try {
      enqueue(JSON.parse(raw));
    } catch (_) {}
  };

  async function sendJson(obj) {
    if (dc.readyState !== 'open') {
      throw new Error('Канал передачи данных закрыт.');
    }
    const str = JSON.stringify(obj);
    if (str.length <= CHUNK_SIZE) {
      dc.send(str);
      return;
    }
    dc.send('META:' + JSON.stringify({ len: str.length }));
    for (let i = 0; i < str.length; i += CHUNK_SIZE) {
      if (dc.readyState !== 'open') {
        throw new Error('Соединение разорвано во время передачи.');
      }
      while (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
        if (dc.readyState !== 'open') {
          throw new Error('Соединение разорвано во время передачи.');
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      dc.send('CHUNK:' + str.slice(i, i + CHUNK_SIZE));
      if (onProgress) {
        onProgress('upload', Math.min(100, Math.round(((i + CHUNK_SIZE) / str.length) * 100)));
      }
    }
    dc.send('END');
  }

  return { sendJson };
}

/**
 * Запускает хост синхронизации на ПК (расширение) и ждёт подключения телефона по 6-значному коду.
 */
export function startSyncHost(code, { onStatus, onLog, onPeerConnected, onMessage, onProgress, onError, iceServers } = {}) {
  const myId = makePeerId(code, 'pc');
  const resolvedIce = resolveIceServers(iceServers);
  let ws = null;
  let pc = null;
  let activeRemoteId = '';
  let activeConnId = '';
  let framed = null;
  let closed = false;
  let remoteDescSet = false;
  let hbTimer = null;
  let reconnectTimer = null;
  let connectTimer = null;
  const pendingByPeer = new Map();

  const cleanup = () => {
    closed = true;
    clearInterval(hbTimer);
    clearTimeout(reconnectTimer);
    clearTimeout(connectTimer);
    pendingByPeer.clear();
    try { pc?.close(); } catch (_) {}
    pc = null;
    try { ws?.close(); } catch (_) {}
    ws = null;
  };

  const queueIncomingCandidate = (srcId, connId, cand) => {
    if (!srcId) return;
    if (pendingByPeer.size > 20 && !pendingByPeer.has(srcId)) {
      const oldest = pendingByPeer.keys().next().value;
      pendingByPeer.delete(oldest);
    }
    if (!pendingByPeer.has(srcId)) pendingByPeer.set(srcId, []);
    const list = pendingByPeer.get(srcId);
    if (list.length < 100) {
      list.push({ connectionId: connId || '', candidate: cand });
    }
  };

  const connectWs = () => {
    if (closed) return;
    clearInterval(hbTimer);
    clearTimeout(reconnectTimer);
    let idTaken = false;
    const wsUrl = `${SIGNAL_WS_BASE}&id=${encodeURIComponent(myId)}&token=${randomToken()}`;
    onStatus?.('Подключение к серверу сопряжения...');
    const currentWs = new WebSocket(wsUrl);
    ws = currentWs;

    currentWs.onopen = () => {
      if (closed || ws !== currentWs) return;
      hbTimer = setInterval(() => {
        if (currentWs.readyState === WebSocket.OPEN) {
          currentWs.send(JSON.stringify({ type: 'HEARTBEAT' }));
        }
      }, 15000);
    };

    currentWs.onerror = () => {
      if (!closed && ws === currentWs) {
        onError?.(makeSyncError('SIGNAL_ERROR', 'Не удалось подключиться к сигнальному серверу. Используйте ручной экспорт/импорт .json.'));
      }
    };

    currentWs.onclose = () => {
      clearInterval(hbTimer);
      if (!closed && ws === currentWs) {
        if (!idTaken) {
          onStatus?.('Сигнальный сервер отключился, переподключение...');
        }
        reconnectTimer = setTimeout(connectWs, idTaken ? 4000 : 3000);
      }
    };

    currentWs.onmessage = async (ev) => {
      if (closed || ws !== currentWs) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }

      if (msg.type === 'OPEN') {
        onStatus?.('Ожидание сканирования QR на телефоне...');
        return;
      }

      if (msg.type === 'ID-TAKEN') {
        idTaken = true;
        onStatus?.('Код ещё занят предыдущей сессией, повтор через 4 сек... (или нажмите «Новый код»)');
        clearTimeout(reconnectTimer);
        try { currentWs.close(); } catch (_) {}
        return;
      }

      if (msg.type === 'ERROR') {
        onError?.(makeSyncError('SIGNAL_ERROR', msg.payload?.msg || 'Ошибка сигнального сервера. Попробуйте нажать «Новый код».'));
        return;
      }

      if (msg.type === 'OFFER' && msg.payload?.sdp) {
        const remoteId = msg.src;
        const connId = msg.payload.connectionId || '';
        onStatus?.('Телефон найден, устанавливаю соединение (Wi-Fi / TURN)...');
        onLog?.('Телефон найден, устанавливаю WebRTC-соединение...');

        clearTimeout(connectTimer);
        try { pc?.close(); } catch (_) {}

        activeRemoteId = remoteId;
        activeConnId = connId;
        remoteDescSet = false;

        // Забираем кандидатов, которые могли прийти чуть раньше самого OFFER
        const earlyList = pendingByPeer.get(remoteId) || [];
        pendingByPeer.delete(remoteId);
        const matchedEarly = earlyList
          .filter((item) => !item.connectionId || !connId || item.connectionId === connId)
          .map((item) => item.candidate);

        let answerSent = false;
        const outgoingCandidates = [];
        let opened = false;
        let failedReported = false;

        const currentPc = new RTCPeerConnection({
          iceServers: resolvedIce,
          iceCandidatePoolSize: 4
        });
        pc = currentPc;

        const reportP2pFail = (reason) => {
          if (failedReported || opened || closed || pc !== currentPc) return;
          failedReported = true;
          clearTimeout(connectTimer);
          onError?.(makeSyncError('P2P_FAILED', reason));
        };

        connectTimer = setTimeout(() => {
          reportP2pFail('Не удалось установить P2P-соединение за 25 сек (проверьте сеть, VPN или файрвол на ПК).');
        }, P2P_CONNECT_TIMEOUT_MS);

        const sendCandidate = (candObj) => {
          if (closed || pc !== currentPc || currentWs.readyState !== WebSocket.OPEN) return;
          currentWs.send(JSON.stringify({
            type: 'CANDIDATE',
            dst: remoteId,
            payload: {
              candidate: candObj,
              endOfCandidates: candObj === null,
              connectionId: connId,
              type: 'data'
            }
          }));
        };

        currentPc.onicecandidate = (e) => {
          if (closed || pc !== currentPc) return;
          const serialized = serializeCandidate(e.candidate);
          if (!answerSent) {
            outgoingCandidates.push(serialized);
          } else {
            sendCandidate(serialized);
          }
        };

        const checkFailState = () => {
          if (closed || pc !== currentPc) return;
          const iceSt = currentPc.iceConnectionState;
          const connSt = currentPc.connectionState;
          if (iceSt === 'failed' || connSt === 'failed') {
            reportP2pFail('Не удалось установить P2P-соединение (проверьте Wi-Fi, VPN или файрвол на ПК).');
          }
        };
        currentPc.oniceconnectionstatechange = checkFailState;
        currentPc.onconnectionstatechange = checkFailState;

        currentPc.ondatachannel = (e) => {
          if (closed || pc !== currentPc) return;
          const dc = e.channel;
          const handleOpen = () => {
            if (opened || closed || pc !== currentPc) return;
            opened = true;
            clearTimeout(connectTimer);
            framed = attachFramedChannel(dc, (data) => onMessage?.(data, framed), onProgress);
            onStatus?.('Соединение установлено ✓ Синхронизация...');
            reportSelectedPair(currentPc, onLog);
            onPeerConnected?.(framed);
          };
          dc.onopen = handleOpen;
          if (dc.readyState === 'open') handleOpen();
          dc.onclose = () => {
            if (!closed && pc === currentPc) onStatus?.('Телефон отключился.');
          };
        };

        try {
          await currentPc.setRemoteDescription(new RTCSessionDescription(msg.payload.sdp));
          if (closed || pc !== currentPc) return;
          remoteDescSet = true;

          // Применяем ранних кандидатов + тех, кто успел прийти во время await setRemoteDescription
          const midList = (pendingByPeer.get(remoteId) || [])
            .filter((item) => !item.connectionId || !connId || item.connectionId === connId)
            .map((item) => item.candidate);
          pendingByPeer.delete(remoteId);

          for (const cand of [...matchedEarly, ...midList]) {
            await addCandidateSafe(currentPc, cand);
          }

          const answer = await currentPc.createAnswer();
          if (closed || pc !== currentPc) return;
          await currentPc.setLocalDescription(answer);
          if (closed || pc !== currentPc) return;

          if (currentWs.readyState === WebSocket.OPEN) {
            currentWs.send(JSON.stringify({
              type: 'ANSWER',
              dst: remoteId,
              payload: { sdp: currentPc.localDescription, connectionId: connId, type: 'data' }
            }));
            answerSent = true;
            while (outgoingCandidates.length > 0) {
              sendCandidate(outgoingCandidates.shift());
            }
          }
        } catch (err) {
          reportP2pFail(`Ошибка WebRTC-рукопожатия: ${err?.message || err}`);
        }
        return;
      }

      if (msg.type === 'CANDIDATE' && msg.payload && ('candidate' in msg.payload || msg.payload.endOfCandidates)) {
        const cand = msg.payload.endOfCandidates ? null : msg.payload.candidate;
        const connId = msg.payload.connectionId || '';
        if (pc && activeRemoteId === msg.src && remoteDescSet && (!connId || !activeConnId || connId === activeConnId)) {
          await addCandidateSafe(pc, cand);
        } else {
          queueIncomingCandidate(msg.src, connId, cand);
        }
      }
    };
  };

  connectWs();

  return { close: cleanup };
}

/**
 * Подключается с телефона (PWA) к открытому хосту ПК по 6-значному коду.
 */
export function connectSyncClient(code, { onStatus, onAnswer, onConnected, onMessage, onProgress, onError, iceServers } = {}) {
  const myId = makePeerId(code, 'mob') + '_' + Math.random().toString(36).slice(2, 6);
  const dstId = makePeerId(code, 'pc');
  const connId = 'dc_' + Math.random().toString(36).slice(2, 10);
  const wsUrl = `${SIGNAL_WS_BASE}&id=${encodeURIComponent(myId)}&token=${randomToken()}`;
  const resolvedIce = resolveIceServers(iceServers);

  let ws = null;
  let pc = null;
  let framed = null;
  let closed = false;
  let answerReceived = false;
  let dcOpened = false;
  let errorReported = false;
  let remoteDescSet = false;
  let offerSent = false;
  let hbTimer = null;
  let answerTimer = null;
  let p2pTimer = null;
  const pendingCandidates = [];
  const outgoingCandidates = [];

  const clearTimers = () => {
    clearInterval(hbTimer);
    clearTimeout(answerTimer);
    clearTimeout(p2pTimer);
  };

  const cleanup = () => {
    closed = true;
    clearTimers();
    try { pc?.close(); } catch (_) {}
    pc = null;
    try { ws?.close(); } catch (_) {}
    ws = null;
  };

  const emitError = (err) => {
    if (closed || errorReported || dcOpened) return;
    errorReported = true;
    clearTimers();
    onError?.(err);
  };

  const sendCandidate = (candObj) => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({
      type: 'CANDIDATE',
      dst: dstId,
      payload: {
        candidate: candObj,
        endOfCandidates: candObj === null,
        connectionId: connId,
        type: 'data'
      }
    }));
  };

  onStatus?.('Поиск ПК по коду...');
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    if (closed) return;
    hbTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'HEARTBEAT' }));
      }
    }, 15000);
  };

  ws.onerror = () => {
    emitError(makeSyncError('SIGNAL_ERROR', 'Ошибка сети при подключении. Проверьте интернет или используйте импорт .json.'));
  };

  ws.onclose = () => {
    clearInterval(hbTimer);
    if (!closed && !dcOpened && !answerReceived) {
      emitError(makeSyncError('PC_OFFLINE', 'ПК с таким кодом не в сети. Убедитесь, что на ПК открыто окно «Синхронизация».'));
    }
  };

  ws.onmessage = async (ev) => {
    if (closed) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }

    if (msg.type === 'OPEN') {
      onStatus?.('Отправка запроса на ПК...');
      try {
        pc = new RTCPeerConnection({
          iceServers: resolvedIce,
          iceCandidatePoolSize: 4
        });
        const dc = pc.createDataChannel('libraryai');

        dc.onopen = () => {
          if (closed || dcOpened) return;
          dcOpened = true;
          clearTimers();
          // Сигнальный WebSocket больше не нужен после открытия DataChannel
          try { ws?.close(); } catch (_) {}
          framed = attachFramedChannel(dc, (data) => onMessage?.(data, framed), onProgress);
          onStatus?.('Подключено к ПК ✓ Синхронизация...');
          onConnected?.(framed);
        };
        dc.onclose = () => {
          if (!closed) onStatus?.('Соединение с ПК закрыто.');
        };

        pc.onicecandidate = (e) => {
          if (closed) return;
          const serialized = serializeCandidate(e.candidate);
          // Буферизуем кандидатов до отправки OFFER, чтобы локальный Wi-Fi кандидат не опередил OFFER на ПК
          if (!offerSent) {
            outgoingCandidates.push(serialized);
          } else {
            sendCandidate(serialized);
          }
        };

        const checkFailState = () => {
          if (closed || !pc || dcOpened) return;
          if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
            emitError(makeSyncError('P2P_FAILED', 'Не удалось установить P2P-соединение (проверьте Wi-Fi, VPN или файрвол на ПК).'));
          }
        };
        pc.oniceconnectionstatechange = checkFailState;
        pc.onconnectionstatechange = checkFailState;

        const offer = await pc.createOffer();
        if (closed || !pc) return;
        await pc.setLocalDescription(offer);
        if (closed || !pc || ws.readyState !== WebSocket.OPEN) return;

        ws.send(JSON.stringify({
          type: 'OFFER',
          dst: dstId,
          payload: { sdp: pc.localDescription, connectionId: connId, type: 'data', label: 'libraryai', serialization: 'raw' }
        }));
        offerSent = true;
        while (outgoingCandidates.length > 0) {
          sendCandidate(outgoingCandidates.shift());
        }

        answerTimer = setTimeout(() => {
          if (!answerReceived && !dcOpened) {
            emitError(makeSyncError('PC_OFFLINE', 'ПК с таким кодом не отвечает. Убедитесь, что на ПК открыто окно «Синхронизация».'));
          }
        }, SIGNAL_ANSWER_TIMEOUT_MS);
      } catch (err) {
        emitError(makeSyncError('P2P_FAILED', `Ошибка WebRTC: ${err?.message || err}`));
      }
      return;
    }

    if (msg.type === 'ANSWER' && msg.payload?.sdp && pc) {
      answerReceived = true;
      clearTimeout(answerTimer);
      onAnswer?.();
      onStatus?.('ПК ответил, открываю канал (Wi-Fi / TURN)...');

      p2pTimer = setTimeout(() => {
        if (!dcOpened) {
          emitError(makeSyncError('P2P_FAILED', 'ПК ответил, но P2P-канал не открылся (проверьте Wi-Fi, VPN или файрвол).'));
        }
      }, P2P_CONNECT_TIMEOUT_MS);

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.payload.sdp));
        if (closed || !pc) return;
        remoteDescSet = true;
        while (pendingCandidates.length > 0) {
          await addCandidateSafe(pc, pendingCandidates.shift());
        }
      } catch (err) {
        emitError(makeSyncError('P2P_FAILED', `Ошибка ответа ПК: ${err?.message || err}`));
      }
      return;
    }

    if (msg.type === 'CANDIDATE' && msg.payload && ('candidate' in msg.payload || msg.payload.endOfCandidates) && pc) {
      const cand = msg.payload.endOfCandidates ? null : msg.payload.candidate;
      if (!remoteDescSet) {
        pendingCandidates.push(cand);
      } else {
        await addCandidateSafe(pc, cand);
      }
      return;
    }

    if (msg.type === 'EXPIRE' || msg.type === 'LEAVE') {
      if (!answerReceived && !dcOpened) {
        emitError(makeSyncError('PC_OFFLINE', 'ПК с таким кодом не в сети. Убедитесь, что на ПК открыто окно «Синхронизация».'));
      }
      return;
    }

    if (msg.type === 'ERROR') {
      emitError(makeSyncError('PC_OFFLINE', msg.payload?.msg || 'ПК с таким кодом не найден. Убедитесь, что на ПК открыто окно «Синхронизация».'));
    }
  };

  return { close: cleanup };
}

/**
 * Объединяет запись книги с удалённого устройства с локальной (не теряет переводы с обеих сторон).
 */
export function mergeBookRecords(localRec, remoteRec) {
  if (!localRec) return remoteRec;
  if (!remoteRec) return localRec;

  const mergedChapters = { ...(localRec.chapters || {}) };
  for (const [k, v] of Object.entries(remoteRec.chapters || {})) {
    if (v && (!mergedChapters[k] || (remoteRec.updatedAt || 0) >= (localRec.updatedAt || 0))) {
      mergedChapters[k] = v;
    }
  }
  const mergedOriginals = { ...(remoteRec.originals || {}), ...(localRec.originals || {}) };
  const mergedImages = { ...(remoteRec.chapterImages || {}), ...(localRec.chapterImages || {}) };
  const chapterMeta = (localRec.chapterMeta?.length >= (remoteRec.chapterMeta?.length || 0))
    ? localRec.chapterMeta
    : remoteRec.chapterMeta;

  return {
    ...remoteRec,
    ...localRec,
    title: localRec.title || remoteRec.title,
    author: localRec.author || remoteRec.author || '',
    coverDataUrl: localRec.coverDataUrl || remoteRec.coverDataUrl || '',
    totalChapters: Math.max(localRec.totalChapters || 0, remoteRec.totalChapters || 0),
    chapterMeta,
    chapters: mergedChapters,
    originals: mergedOriginals,
    chapterImages: mergedImages,
    skippedChapters: (localRec.skippedChapters?.length ? localRec.skippedChapters : remoteRec.skippedChapters) || [],
    updatedAt: Math.max(localRec.updatedAt || 0, remoteRec.updatedAt || 0)
  };
}

// Background Service Worker

// Önce hafif mod (Fx API + GraphQL) denenir; başarısız olursa heavy (sekmeli)
// moda geçilir. X queryId'leri değişebildiğinden fallback korunur.
const USE_LIGHT_MODE = true;
const CHECK_ALARM = 'checkTweets';
const STARTUP_ALARM = 'startupCheck';
const KEEPER_ALARM = 'keeper';

// Arayüzden yönetilen dışlanacak hesaplar. Storage'da yoksa bu varsayılan
// liste kullanılır (ilk kurulumda @yusuf__tekin dışlanmış gelsin).
const DEFAULT_SKIP_AUTHORS = ['yusuf__tekin'];
function normalizeSkipAuthors(list) {
  return (Array.isArray(list) ? list : [])
    .map(u => normalizeUsername(u || ''))
    .filter(Boolean);
}

// checkInterval ayarını güvenli şekilde dakikaya çevir
async function getCheckIntervalMinutes() {
  try {
    const data = await chrome.storage.local.get(['checkInterval']);
    const n = Number(data.checkInterval);
    if (Number.isFinite(n) && n >= 1) return Math.min(n, 1440);
  } catch (_) {}
  return 60;
}

// Alarmı idempotent şekilde garanti et. Profil sıfırlansa veya service worker
// yeniden başlasa bile otomatik kontrolün kaybolmasını engeller.
async function ensureCheckAlarm(reason = '') {
  try {
    const interval = await getCheckIntervalMinutes();
    const existing = await chrome.alarms.get(CHECK_ALARM);
    if (!existing || Number(existing.periodInMinutes) !== interval) {
      await chrome.alarms.create(CHECK_ALARM, { periodInMinutes: interval });
      console.log(`[alarm] kuruldu/güncellendi (${reason}): her ${interval} dk`);
      // Ana alarm yoktu/yeniden kuruldu: büyük ihtimalle yeni tarayıcı oturumu.
      // Saatlik alarmı beklemeden 1 dk sonra bir kez kontrol et.
      const startupExisting = await chrome.alarms.get(STARTUP_ALARM);
      if (!startupExisting) {
        await chrome.alarms.create(STARTUP_ALARM, { delayInMinutes: 1 });
        console.log('[startup] ana alarm yeniden kuruldu, ısınma planlandı');
      }
    }
  } catch (e) {
    console.warn('[alarm] garanti edilemedi:', e?.message || e);
  }
}

// Kısa aralıklı bekçi alarmı. Chrome açılışında service worker'ı (ve dolayısıyla
// bu kodu) uyandıran tek güvenilir mekanizma bu; onStartup --load-extension
// ile yüklenen eklentilerde tetiklenmiyor.
async function ensureKeeperAlarm(reason = '') {
  try {
    const existing = await chrome.alarms.get(KEEPER_ALARM);
    if (!existing || Number(existing.periodInMinutes) !== 2) {
      await chrome.alarms.create(KEEPER_ALARM, { periodInMinutes: 2 });
      console.log(`[keeper] kuruldu/güncellendi (${reason})`);
    }
  } catch (e) {
    console.warn('[keeper] garanti edilemedi:', e?.message || e);
  }
}

// chrome.storage.session tarayıcı oturumu boyunca yaşar, tarayıcı kapanınca
// temizlenir. Bekçi alarmı sayesinde service worker açılıştan kısa süre sonra
// uyanır; bayrak yoksa yeni oturumdur -> 1 dk sonra tek seferlik kontrol kur.
async function ensureSessionStartup(reason = '') {
  try {
    const s = await chrome.storage.session.get(['startupWarmupDone']);
    if (s.startupWarmupDone) return;
    await chrome.storage.session.set({ startupWarmupDone: true });
    const existing = await chrome.alarms.get(STARTUP_ALARM);
    if (existing) return;
    await chrome.alarms.create(STARTUP_ALARM, { delayInMinutes: 1 });
    console.log(`[startup] yeni tarayıcı oturumu, ısınma planlandı (${reason})`);
  } catch (e) {
    console.warn('[startup] oturum kontrolü hatası:', e?.message || e);
  }
}

// Son kontrol intervalin 1.5 katından daha eskiyse (ör. gece boyunca kapalı
// kaldıysa) 1 dk sonrasına bir kerelik ısınma kontrolü kur. Böylece onStartup
// tetiklenmese bile tarayıcı açılışında kısa sürede ilk kontrol yapılır.
async function scheduleStartupCheckIfStale(reason = '') {
  try {
    const { lastCheck } = await chrome.storage.local.get(['lastCheck']);
    const interval = await getCheckIntervalMinutes();
    const ageMs = Date.now() - (Date.parse(lastCheck) || 0);
    if (lastCheck && ageMs < interval * 1.5 * 60000) return;
    const existing = await chrome.alarms.get(STARTUP_ALARM);
    if (existing) return;
    await chrome.alarms.create(STARTUP_ALARM, { delayInMinutes: 1 });
    console.log(`[startup] son kontrol eski (${Math.round(ageMs / 60000)} dk), ısınma planlandı (${reason})`);
  } catch (e) {
    console.warn('[startup] ısınma planlanamadı:', e?.message || e);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  console.log('Twitter Auto Retweet eklentisi yüklendi');
  ensureCheckAlarm('onInstalled');
  ensureKeeperAlarm('onInstalled');
  ensureSessionStartup('onInstalled');
  scheduleStartupCheckIfStale('onInstalled');
});

// Chromium/konteyner her açıldığında alarmın varlığını doğrula + ısınma planla
chrome.runtime.onStartup.addListener(() => {
  console.log('[startup] Chromium açıldı, alarm kontrol ediliyor');
  ensureCheckAlarm('onStartup');
  ensureKeeperAlarm('onStartup');
  ensureSessionStartup('onStartup');
  scheduleStartupCheckIfStale('onStartup');
});

// Service worker her uyandığında alarmları ve (gerekirse) ısınmayı garanti et
ensureCheckAlarm('service-worker-start');
ensureKeeperAlarm('service-worker-start');
ensureSessionStartup('service-worker-start');
scheduleStartupCheckIfStale('service-worker-start');

// Alarm tetiklendiğinde
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === CHECK_ALARM) {
    console.log('Otomatik kontrol başlatılıyor...');
    try {
      const result = await checkAndRetweet('auto');
      console.log('Otomatik kontrol tamamlandı:', result);
    } catch (error) {
      console.error('Otomatik kontrol hatası:', error);
    }
    return;
  }

  if (alarm.name === KEEPER_ALARM) {
    await ensureCheckAlarm('keeper');
    await ensureSessionStartup('keeper');
    return;
  }

  if (alarm.name === STARTUP_ALARM) {
    // Bu arada saatlik kontrol çalıştıysa gereksiz tekrarı önle
    try {
      const { lastCheck } = await chrome.storage.local.get(['lastCheck']);
      const interval = await getCheckIntervalMinutes();
      const ageMs = Date.now() - (Date.parse(lastCheck) || 0);
      if (lastCheck && ageMs < interval * 0.5 * 60000) {
        console.log('[startup] son kontrol yeni, ısınma atlandı');
        return;
      }
    } catch (_) {}

    console.log('[startup] ısınma kontrolü başlatılıyor...');
    try {
      const result = await checkAndRetweet('startup');
      console.log('[startup] ısınma kontrolü tamamlandı:', result);
    } catch (error) {
      console.error('[startup] ısınma kontrolü hatası:', error);
    }
  }
});

// Manuel kontrol için mesaj dinleyici
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'manualCheck') {
    checkAndRetweet('manual').then(result => {
      sendResponse(result);
    }).catch(error => {
      sendResponse({ success: false, message: 'Hata: ' + error.message });
    });
    return true; // Asenkron yanıt için
  }
  
  if (request.action === 'getStats') {
    chrome.storage.local.get(['retweetHistory', 'targetUsername', 'lastCheck', 'lastSuccess', 'tweetCount', 'retweetType', 'checkInterval', 'lastRun', 'runHistory', 'totalStats'], (data) => {
      sendResponse(data);
    });
    return true;
  }
  
  if (request.action === 'saveSettings') {
    const checkInterval = request.checkInterval || 60;
    const retweetType = request.retweetType || 'both';
    const cleanUsername = String(request.username || '').trim().replace(/@/g, '');
    
    chrome.storage.local.set({
      targetUsername: cleanUsername,
      tweetCount: request.tweetCount || 1,
      checkInterval: checkInterval,
      retweetType: retweetType
    }, () => {
      // Alarm'ı yeniden kur
      chrome.alarms.clear('checkTweets', () => {
        chrome.alarms.create('checkTweets', {
          periodInMinutes: checkInterval
        });
        console.log(`Alarm güncellendi: Her ${checkInterval} dakikada`);
      });
      
      sendResponse({ success: true });
    });
    return true;
  }
});

// ---- Hafif mod (fetch-based): sekme açmadan çalışır ----
// Okuma: ücretsiz FxTwitter public API (auth gerektirmez)
// Yazma: X web GraphQL CreateRetweet (loginli cookie'leri kullanır, ücretli API değil)
const X_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
// queryId'ler X tarafından periyodik döndürülür. Birincil + yedek liste dene, çalışanı cache'le.
const RETWEET_QUERY_IDS = [
  'LFho5rIi4xcKO90p9jwG7A',
  'ojPdsZsimiJrUGLR1sjUtA',
  'mbRO74GrOvSfRcJnlMapnQ'
];
const X_FEATURES = {
  creator_subscriptions_tweet_preview_api_enabled: true,
  tweetypie_unmention_optimization_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_composer_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  responsive_web_grok_show_grok_translated_post: false,
  responsive_web_grok_analysis_button_from_backend: false,
  creator_subscriptions_quote_tweet_preview_enabled: false,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: true,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_grok_imagine_annotation_enabled: false,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_elongated_highlights_enabled: false,
  responsive_web_free_article_data_collection_enabled: false,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  responsive_web_enhance_cards_enabled: false
};

function normalizeUsername(u) {
  return String(u || '').trim().replace(/@/g, '').toLowerCase();
}

function extractTweetIdFromUrl(url) {
  if (!url) return null;
  const m = String(url).match(/\/status\/(\d+)/);
  return m ? m[1] : null;
}

// Fx API bazen {type:'thread', thread:[status,...]} döner. Üst seviye id'siz
// kayıtları eleyip düz status listesine çevirir. Ücretli API yok, sadece şekil düzeltme.
function flattenFxResults(results) {
  const flat = [];
  for (const entry of (results || [])) {
    if (!entry) continue;
    if (Array.isArray(entry.thread) && entry.thread.length) {
      for (const inner of entry.thread) {
        if (inner && (inner.id || inner.tweetID)) {
          if (!inner.id && inner.tweetID) inner.id = String(inner.tweetID);
          flat.push(inner);
        }
      }
      continue;
    }
    if (entry.status && (entry.status.id || entry.status.tweetID)) {
      const s = entry.status;
      if (!s.id && s.tweetID) s.id = String(s.tweetID);
      flat.push(s);
      continue;
    }
    if (entry.id || entry.tweetID) {
      if (!entry.id && entry.tweetID) entry.id = String(entry.tweetID);
      // type:'status' ya da tipsiz düz kayıt
      flat.push(entry);
      continue;
    }
    // id'siz thread/tombstone gibi kayıtları sessizce atla (sayaç dışında)
  }
  return flat;
}

async function fetchTimelineViaFx(username, count = 10) {
  // Fx API bazı count değerlerinde aralıklı 404 döndürüyor. Aynı timeline'ı
  // farklı count değerleriyle birkaç kez dene; geçici 404 yüzünden heavy moda
  // düşülmesin. Boş (204/0 sonuç) geçerli bir yanıttır.
  const wanted = Math.min(Math.max(count, 1), 20);
  const attempts = [...new Set([wanted, 20, 10, Math.max(3, wanted - 1), 3])];
  let lastStatus = null;
  for (const n of attempts) {
    const url = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(username)}/statuses?count=${n}`;
    try {
      const res = await fetch(url, { method: 'GET' });
      if (res.status === 204) return [];
      if (!res.ok) { lastStatus = res.status; await new Promise(r => setTimeout(r, 400)); continue; }
      const data = await res.json();
      if (data.code !== 200) { lastStatus = data.code; await new Promise(r => setTimeout(r, 400)); continue; }
      const items = flattenFxResults(data.results || []);
      if (items.length) return items;
    } catch (e) {
      lastStatus = e?.message || 'network';
    }
    await new Promise(r => setTimeout(r, 400));
  }
  if (lastStatus === null) return [];
  throw new Error(`Fx API hata: HTTP ${lastStatus}`);
}

async function getXCookies() {
  const ct0 = await chrome.cookies.get({ url: 'https://x.com', name: 'ct0' });
  const authToken = await chrome.cookies.get({ url: 'https://x.com', name: 'auth_token' });
  if (!ct0?.value || !authToken?.value) {
    throw new Error('X oturumu bulunamadı. Önce x.com\'da giriş yapın (hafif mod cookie gerektirir).');
  }
  return { ct0: ct0.value, authToken: authToken.value };
}

async function retweetViaGraphQL(tweetId) {
  const { ct0 } = await getXCookies();
  const stored = await chrome.storage.local.get(['workingRetweetQueryId']);
  const queryIds = [
    ...(stored.workingRetweetQueryId ? [stored.workingRetweetQueryId] : []),
    ...RETWEET_QUERY_IDS
  ].filter((v, i, a) => a.indexOf(v) === i);

  let lastError = null;
  for (const qid of queryIds) {
    try {
      const res = await fetch(`https://x.com/i/api/graphql/${qid}/CreateRetweet`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'authorization': `Bearer ${X_BEARER}`,
          'content-type': 'application/json',
          'x-csrf-token': ct0,
          'x-twitter-active-user': 'yes',
          'x-twitter-auth-type': 'OAuth2Session',
          'x-twitter-client-language': 'tr'
        },
        body: JSON.stringify({
          variables: { tweet_id: tweetId, dark_request: false },
          features: X_FEATURES,
          queryId: qid
        })
      });

      if (res.status === 404) {
        // 404 her zaman queryId hatası değil; geçici X yanıtı da olabilir.
        // Tekrar yedek queryId'ler dene, başarısız olanı cache'leme.
        lastError = new Error(`CreateRetweet 404 (${qid})`);
        console.warn(`[hafif mod] ${qid} 404 döndü, yedek queryId deneniyor`);
        await new Promise(r => setTimeout(r, 800));
        continue;
      }
      if (res.status === 403 || res.status === 429) {
        const txt = await res.text().catch(() => '');
        throw new Error(`X isteği engellendi (HTTP ${res.status}). Rate-limit / bot koruması olabilir. ${txt.slice(0, 120)}`);
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`GraphQL HTTP ${res.status}: ${txt.slice(0, 200)}`);
      }
      const data = await res.json().catch(() => ({}));
      if (data.errors) {
        throw new Error(`GraphQL hata: ${JSON.stringify(data.errors).slice(0, 200)}`);
      }
      // Başarılı -> çalışan queryId'yi cache'le
      await chrome.storage.local.set({ workingRetweetQueryId: qid });
      return { ok: true, queryId: qid };
    } catch (e) {
      lastError = e;
      // 404 dışında auth/rate-limit hatasında diğer ID'yi denemenin anlamı yok
      if (!String(e.message).includes('404')) throw e;
    }
  }
  throw lastError || new Error('Retweet GraphQL çağrısı başarısız');
}

async function saveRetweetsToHistory(targetUsername, retweetedIds) {
  const stored = await chrome.storage.local.get(['retweetHistory']);
  const retweetHistory = stored.retweetHistory || [];
  const existing = new Set(retweetHistory.map(h => String(h.tweetId)));
  const ts = new Date().toISOString();
  retweetedIds.forEach(tweetId => {
    if (existing.has(String(tweetId))) return;
    existing.add(String(tweetId));
    retweetHistory.push({ tweetId, username: targetUsername, timestamp: ts });
  });
  if (retweetHistory.length > 200) retweetHistory.splice(0, retweetHistory.length - 200);
  await chrome.storage.local.set({
    retweetHistory,
    lastCheck: ts,
    lastSuccess: ts
  });
}

// Detaylı sayaç kaydı: her kontrolün özetini lastRun + runHistory + totalStats'e yazar
async function recordRun(run) {
  const stored = await chrome.storage.local.get(['runHistory', 'totalStats']);
  const runHistory = stored.runHistory || [];
  const totalStats = stored.totalStats || { totalChecks: 0, totalChecked: 0, totalRetweeted: 0 };

  const entry = {
    timestamp: new Date().toISOString(),
    trigger: run.trigger || 'manual',
    username: run.username || '',
    mode: run.mode || 'none',
    success: Boolean(run.success),
    checkedCount: run.checkedCount || 0,
    eligibleCount: run.eligibleCount || 0,
    retweetedCount: (run.retweetedIds || []).length,
    retweetedIds: run.retweetedIds || [],
    failedIds: run.failedIds || [],
    failedCount: (run.failedIds || []).length,
    skippedAlready: run.skippedAlready || 0,
    skippedReply: run.skippedReply || 0,
    skippedRepost: run.skippedRepost || 0,
    skippedAuthor: run.skippedAuthor || 0,
    skippedAd: run.skippedAd || 0,
    message: run.message || '',
    durationMs: run.durationMs || 0
  };

  runHistory.unshift(entry);
  if (runHistory.length > 20) runHistory.length = 20;

  totalStats.totalChecks += 1;
  totalStats.totalChecked += entry.checkedCount;
  totalStats.totalRetweeted += entry.retweetedCount;
  totalStats.lastCheck = entry.timestamp;
  if (entry.retweetedCount > 0) totalStats.lastSuccess = entry.timestamp;

  await chrome.storage.local.set({
    lastRun: entry,
    runHistory,
    totalStats,
    lastCheck: entry.timestamp,
    ...(entry.retweetedCount > 0 ? { lastSuccess: entry.timestamp } : {})
  });
  return entry;
}

async function checkAndRetweetLight(targetUsername, retweetHistory, tweetCount, retweetType, skipAuthors = []) {
  // 1) Hafif okuma: Fx API (sekme yok, DOM yok)
  // Öncelik kuralı için zaman çizelgesinin daha geniş bir dilimi taranır; aksi
  // halde tweetCount=1 iken en üstteki retweet bütçeyi tüketip hesabın kendi
  // tweetlerinin hiç görülmemesine yol açıyordu.
  const items = await fetchTimelineViaFx(targetUsername, Math.max(tweetCount * 10, 20));
  console.log(`[hafif mod] Fx API'den ${items.length} tweet alındı`);

  // Öncelik: 1) hesabın kendi tweetleri, 2) hesabın retweetleri.
  // Zaman çizelgesi karışık geldiği için sıralama tek geçişte yapılmaz; iki
  // kuyruğa ayrılır ve bütçe önce kendi tweetlerinden doldurulur.
  const ownQueue = [];
  const repostQueue = [];
  const seenIds = new Set();
  const skipSet = new Set(normalizeSkipAuthors(skipAuthors));
  let skippedAlready = 0, skippedReply = 0, skippedRepost = 0, skippedAuthor = 0, skippedDuplicate = 0;
  const targetLower = normalizeUsername(targetUsername);
  for (const item of items) {
    const rawId = item?.id ?? item?.tweetID;
    if (!rawId) continue;
    const itemId = String(rawId);
    if (seenIds.has(itemId)) {
      skippedDuplicate++;
      continue;
    }
    // Zaten retweet edilmiş mi?
    if (retweetHistory.some(h => String(h.tweetId) === itemId)) {
      console.log(`[hafif mod] ${itemId} zaten geçmişte var, atlanıyor`);
      skippedAlready++;
      continue;
    }
    // Filtrelenen hesapların tweetleri hiçbir modda retweet edilmez
    const authorLower = normalizeUsername(item.author?.screen_name || '');
    if (skipSet.has(authorLower)) {
      console.log(`[hafif mod] ${itemId} @${authorLower} (filtreli hesap), atlanıyor`);
      skippedAuthor++;
      continue;
    }

    // Reply mi? (Fx: replying_to veya replying_to_status doluysa reply)
    // Not: quote tweet'lerde replying_to=null olur, orijinal sayılır (bilerek).
    if (item.replying_to || item.replying_to_status) {
      console.log(`[hafif mod] ${itemId} reply, atlanıyor`);
      skippedReply++;
      continue;
    }
    // Orijinal mi / repost mu? (Fx: reposted_by varsa hedef kullanıcının retweet'i)
    // author boşsa sadece reposted_by'ya güven (yanlış elemeyi önler).
    const hasRepostedBy = Boolean(item.reposted_by);
    const authorMismatch = Boolean(authorLower) && authorLower !== targetLower;
    const isRepost = hasRepostedBy || authorMismatch;

    if (retweetType === 'original' && isRepost) {
      console.log(`[hafif mod] ${itemId} repost, atlanıyor (orijinal modu)`);
      skippedRepost++;
      continue;
    }
    if (retweetType === 'retweets' && !isRepost) {
      console.log(`[hafif mod] ${itemId} orijinal, atlanıyor (retweet modu)`);
      skippedRepost++;
      continue;
    }

    seenIds.add(itemId);
    if (isRepost) {
      repostQueue.push(itemId);
    } else {
      ownQueue.push(itemId);
    }
  }

  // "both" modunda kendi tweetleri her zaman retweetlerden önce gelir.
  // "original" sadece ownQueue, "retweets" sadece repostQueue kullanır.
  const eligible = (retweetType === 'retweets'
    ? repostQueue
    : retweetType === 'original'
      ? ownQueue
      : ownQueue.concat(repostQueue)
  ).slice(0, tweetCount);

  const stats = {
    checkedCount: items.length,
    eligibleCount: eligible.length,
    skippedDuplicate,
    skippedAlready,
    skippedReply,
    skippedRepost,
    skippedAuthor,
    skippedAd: 0 // hafif modda reklam dönmez
  };

  if (eligible.length === 0) {
    await chrome.storage.local.set({ lastCheck: new Date().toISOString() });
    return { success: false, message: `@${targetUsername} için retweet edilebilir yeni tweet yok (hafif mod, ${items.length} kontrol edildi).`, mode: 'light', retweetedIds: [], failedIds: [], ...stats };
  }

  // 2) Hafif yazma: GraphQL (tıklama yok, sekme yok)
  // Kısmi başarı desteklenir: biri patlarsa diğerleri devam eder, sebebi kaydedilir.
  const retweetedIds = [];
  const failedIds = [];
  for (const tweetId of eligible) {
    // Rate-limit dostu küçük gecikme
    await new Promise(r => setTimeout(r, 1200 + Math.random() * 800));
    let lastErr = null;
    try {
      await retweetViaGraphQL(tweetId);
      console.log(`[hafif mod] retweet OK: ${tweetId}`);
      retweetedIds.push(tweetId);
      continue;
    } catch (e) {
      lastErr = e;
    }

    // 344 = AuthorizationError; X'te geçici olabiliyor. Bir kez daha dene.
    const firstReason = String(lastErr?.message || lastErr || '');
    if (/344|AuthorizationError/i.test(firstReason)) {
      console.warn(`[hafif mod] ${tweetId} 344 aldı, 1 kez tekrar deneniyor...`);
      await new Promise(r => setTimeout(r, 2500 + Math.random() * 1500));
      try {
        await retweetViaGraphQL(tweetId);
        console.log(`[hafif mod] retweet OK (344 sonrası tekrar): ${tweetId}`);
        retweetedIds.push(tweetId);
        continue;
      } catch (e2) {
        lastErr = e2;
      }
    }

    const reason = String(lastErr?.message || lastErr || 'bilinmeyen hata').slice(0, 160);
    console.warn(`[hafif mod] retweet BAŞARISIZ ${tweetId}: ${reason}`);
    failedIds.push({ tweetId, reason });
    // Duplicate/already-retweeted ise history'e ekle ki tekrar denenmesin
    if (/already|duplicate|326|already retweeted/i.test(reason)) {
      try { await saveRetweetsToHistory(targetUsername, [tweetId]); } catch (_) {}
    }
  }

  if (retweetedIds.length > 0) {
    await saveRetweetsToHistory(targetUsername, retweetedIds);
  }
  const failNote = failedIds.length
    ? ` (${failedIds.length} başarısız: ${failedIds.map(f => f.tweetId).join(', ')})`
    : '';
  return {
    success: retweetedIds.length > 0,
    message: retweetedIds.length > 0
      ? `${retweetedIds.length} tweet retweet edildi (hafif mod, sekme açılmadı)!${failNote}`
      : `Hiç retweet gönderilemedi (hafif mod)${failNote}`,
    retweetedIds,
    failedIds,
    mode: 'light',
    ...stats
  };
}

async function checkAndRetweet(trigger = 'manual') {
  const startMs = Date.now();
  try {
    console.log('checkAndRetweet başladı');

    const data = await chrome.storage.local.get(['targetUsername', 'retweetHistory', 'tweetCount', 'retweetType', 'skipAuthors']);
    if (!data.targetUsername) {
      const fail = { success: false, message: 'Lütfen önce takip edilecek kullanıcı adını ayarlayın', mode: 'none', retweetedIds: [], checkedCount: 0, eligibleCount: 0, skippedAlready: 0, skippedReply: 0, skippedRepost: 0, skippedAuthor: 0, skippedAd: 0 };
      const entry = await recordRun({ ...fail, trigger, username: '', durationMs: Date.now() - startMs });
      return { ...fail, stats: entry };
    }
    const retweetHistory = data.retweetHistory || [];
    const tweetCount = data.tweetCount || 1;
    const retweetType = data.retweetType || 'both';

  let lightFallbackInfo = null;
    if (USE_LIGHT_MODE) {
    try {
      const lightResult = await checkAndRetweetLight(data.targetUsername, retweetHistory, tweetCount, retweetType, data.skipAuthors ?? DEFAULT_SKIP_AUTHORS);
      console.log('Hafif mod sonucu:', lightResult);
      // Başarılı retweet varsa bitir. "Uygun yok" sonucu KESİN DEĞİL:
      // Fx şekli/thread/quote yüzünden yanlış eleme olabilir, heavy ile ikinci görüş al.
      if (lightResult.success && (lightResult.retweetedIds || []).length > 0) {
        const entry = await recordRun({ ...lightResult, trigger, username: data.targetUsername, durationMs: Date.now() - startMs });
        return { ...lightResult, stats: entry };
      }
      console.log(`Hafif modda uygun bulunamadı (${lightResult.checkedCount} incelendi), heavy ile doğrulanacak...`);
      // lightResult'ı sakla: heavy de bulamazsa sebebi açıklamak için kullanacağız
      lightFallbackInfo = lightResult;
    } catch (lightError) {
      console.warn('Hafif mod başarısız, klasik moda düşülüyor:', lightError.message);
      // Eğer cookie yoksa kullanıcıya net söyle ama yine de heavy dene
    }
    } else {
      console.log('Hafif mod kapalı (USE_LIGHT_MODE=false), direkt heavy çalışıyor...');
    }

    console.log('Klasik moda geçiliyor (heavy)...');
    const heavyResult = await checkAndRetweetHeavy(trigger, startMs);
    // Her iki mod da boşsa kullanıcıya birleşik bilgi ver (neden bulunamadığı anlaşılsın)
    if (!heavyResult.success && lightFallbackInfo) {
      heavyResult.message += ` [Hafif mod da ${lightFallbackInfo.checkedCount} tweet bakıp ${lightFallbackInfo.eligibleCount} uygun bulmuştu]`;
    }
    return heavyResult;
  } catch (error) {
    console.error('checkAndRetweet hatası:', error);
    const entry = await recordRun({ success: false, message: error.message, mode: 'none', trigger, username: '', durationMs: Date.now() - startMs });
    return { success: false, message: error.message, stats: entry };
  }
}

async function waitForPageComplete(tabId, timeoutMs = 15000) {
  await new Promise((resolve) => {
    let completed = false;
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete' && !completed) {
        completed = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(() => {
      if (!completed) {
        completed = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }, timeoutMs);
  });
}

async function countArticles(tabId) {
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId },
      // X'in 2026 arayüzünde tweet kartları düz <article> olarak render ediliyor;
      // data-testid="tweet" / role="article" artık yok. Eski seçicileri de koru.
      func: () => document.querySelectorAll('article[data-testid="tweet"], article[data-testid="cellInnerDiv"], article[role="article"], [data-testid="tweet"], article').length
    });
    return r[0]?.result || 0;
  } catch (e) {
    return 0;
  }
}

async function waitForArticles(tabId, tries = 14, delayMs = 1500) {
  for (let i = 0; i < tries; i++) {
    await new Promise(r => setTimeout(r, delayMs));
    const n = await countArticles(tabId);
    console.log(`Tweet kontrolü ${i + 1}/${tries}: ${n} tweet bulundu`);
    if (n > 0) {
      console.log('✓ Tweetler yüklendi!');
      return true;
    }
  }
  return false;
}

async function scrollLoadTweets(tabId, budget) {
  try {
    const needCount = Math.min(Math.max(budget * 3, 10), 30);
    for (let s = 0; s < 5; s++) {
      const n = await countArticles(tabId);
      console.log(`Scroll kontrol ${s + 1}/5: ${n}/${needCount} tweet`);
      if (n >= needCount) break;
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => { window.scrollBy(0, window.innerHeight * 2); }
      });
      await new Promise(r => setTimeout(r, 1500));
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => { window.scrollTo(0, 0); }
    }).catch(() => {});
  } catch (e) {
    console.log('Scroll hatası (devam ediliyor):', e.message);
  }
  await new Promise(r => setTimeout(r, 1000));
}

// X Temmuz 2026 redesign: Posts ve Reposts ayrı sekmede. Reposts sekmesini
// önce sayfa içindeki sekmeye tıklayarak açmayı dene, olmazsa /reposts URL'ine git.
async function openRepostsTab(tabId, username, profileUrl) {
  try {
    const clickRes = await chrome.scripting.executeScript({
      target: { tabId },
      func: (uname) => {
        const u = String(uname || '').toLowerCase();
        const links = [...document.querySelectorAll('a[href]')];
        const hrefs = [...new Set(
          links.map(a => a.getAttribute('href')).filter(h => h && h.toLowerCase().includes('/' + u + '/'))
        )].slice(0, 20);
        let cand = links.find(a => {
          const h = String(a.getAttribute('href') || '').toLowerCase();
          const t = String(a.textContent || a.getAttribute('aria-label') || '').toLowerCase();
          return h.includes('/reposts') || /repost|yeniden (yayınla|yayın|gönderi)|yeniden paylaş/.test(t);
        });
        if (!cand) {
          const tabs = [...document.querySelectorAll('[role="tab"], [data-testid="tab"]')];
          cand = tabs.find(el => /repost|yeniden/i.test(
            String(el.textContent || '') + ' ' + String(el.getAttribute('aria-label') || '')
          ));
        }
        if (cand) { cand.click(); return { clicked: true }; }
        return { clicked: false, hrefs };
      },
      args: [username]
    });
    const cr = clickRes[0]?.result || {};
    if (cr.clicked) {
      console.log('Reposts sekmesine tıklandı');
      if (await waitForArticles(tabId, 6, 1500)) return { ok: true, via: 'click' };
      console.log('Tıklama sonrası tweet gelmedi, /reposts URL deneniyor...');
    } else {
      console.log('Reposts sekme linki bulunamadı, /reposts URL deneniyor...', (cr.hrefs || []).join(','));
    }
  } catch (e) {
    console.log('Reposts sekme tıklama hatası:', e.message);
  }
  for (const path of ['/reposts', '/retweets']) {
    try {
      await chrome.tabs.update(tabId, { url: `${profileUrl}${path}` });
      await waitForPageComplete(tabId);
      if (await waitForArticles(tabId, 8, 1200)) return { ok: true, via: 'url', path };
    } catch (e) {
      console.warn(`Reposts URL denemesi başarısız (${path}):`, e.message);
    }
  }
  return { ok: false, via: 'url', hint: 'Reposts sekmesi açılamadı (/reposts ve /retweets boş geldi). X arayüzü değişmiş olabilir.' };
}

// X, arka planda (active:false) açılan sekmelerde zaman çizelgesini render
// etmiyor; DOM'da hiç article oluşmuyor ve tüm retweet kontrolleri boş dönüyor.
// Bu yüzden kontrol sekmesini görünür/aktif yapıp pencereyi öne alıyoruz.
async function ensureTabVisible(tab) {
  if (!tab?.id) return;
  try {
    await chrome.tabs.update(tab.id, { active: true });
  } catch (e) {
    console.warn(`Sekme aktifleştirilemedi (${tab.id}):`, e?.message || e);
  }
  try {
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  } catch (e) {
    console.warn(`Pencere öne alınamadı (${tab.windowId}):`, e?.message || e);
  }
  await new Promise(r => setTimeout(r, 600));
}

async function processProfileTab(targetTab, profileUrl, username, tabKey, history, budget, retweetType, skipAuthors = []) {
  const tabLabel = tabKey === 'reposts' ? 'Reposts' : 'Posts';
  console.log(`--- Sekme işleniyor: ${tabLabel} (bütçe: ${budget}) ---`);
  await ensureTabVisible(targetTab);
  await chrome.tabs.update(targetTab.id, { url: profileUrl });
  await waitForPageComplete(targetTab.id);
  let loaded = await waitForArticles(targetTab.id);
  if (!loaded) {
    // X bazen ilk yüklemede boş kabuk bırakıyor; bir kez yenileyip tekrar dene.
    console.warn(`[${tabLabel}] tweet yüklenemedi, sayfa yenilenip tekrar denenecek...`);
    try {
      await chrome.tabs.reload(targetTab.id);
      await waitForPageComplete(targetTab.id, 20000);
      await new Promise(r => setTimeout(r, 1500));
      loaded = await waitForArticles(targetTab.id, 8, 1500);
    } catch (e) {
      console.warn(`[${tabLabel}] yenileme hatası:`, e?.message || e);
    }
  }
  if (tabKey === 'reposts') {
    let opened = await openRepostsTab(targetTab.id, username, profileUrl);
    if (!opened.ok) {
      // Restart sonrası X bazen profili yarım render ediyor; sayfayı tamamen
      // yenileyip bir kez daha dene.
      console.warn(`[${tabLabel}] ilk deneme başarısız, sayfa yenilenip tekrar denenecek...`);
      try {
        await chrome.tabs.reload(targetTab.id);
        await waitForPageComplete(targetTab.id, 20000);
        await new Promise(r => setTimeout(r, 2000));
        await waitForArticles(targetTab.id, 6, 1500);
      } catch (e) {
        console.warn('Yenileme sonrası bekleme hatası:', e.message);
      }
      opened = await openRepostsTab(targetTab.id, username, profileUrl);
    }
    if (!opened.ok) {
      return { success: false, message: `@${username} (${tabLabel} sekmesi): ${opened.hint || 'açılamadı.'}`, retweetedIds: [], failedIds: [], tabKey, stats: { checkedCount: 0, eligibleCount: 0, skippedAlready: 0, skippedReply: 0, skippedRepost: 0, skippedAuthor: 0, skippedAd: 0 } };
    }
  } else if (!loaded) {
    console.warn(`⚠ ${tabLabel} sekmesinde tweet yüklenemedi, yine de devam...`);
  }
  await scrollLoadTweets(targetTab.id, budget);
  console.log('Script çalıştırılıyor...');
  const results = await chrome.scripting.executeScript({
    target: { tabId: targetTab.id },
    func: findAndRetweetLatest,
    args: [username, history, budget, retweetType, tabKey, skipAuthors]
  });
  const result = results[0].result;
  result.tabKey = tabKey;
  console.log(`${tabLabel} sonucu:`, result);
  return result;
}

async function checkAndRetweetHeavy(trigger = 'manual', startMs = Date.now()) {
  let createdTabId = null;
  try {
    console.log('checkAndRetweet başladı');
    
    // Ayarları al
    const data = await chrome.storage.local.get(['targetUsername', 'retweetHistory', 'tweetCount', 'retweetType', 'skipAuthors']);
    const skipAuthors = data.skipAuthors ?? DEFAULT_SKIP_AUTHORS;
    console.log('Ayarlar alındı:', { username: data.targetUsername, tweetCount: data.tweetCount, retweetType: data.retweetType });
    
    if (!data.targetUsername) {
      console.log('Kullanıcı adı ayarlanmamış');
      return { success: false, message: 'Lütfen önce takip edilecek kullanıcı adını ayarlayın' };
    }
    
    const retweetHistory = data.retweetHistory || [];
    const tweetCount = data.tweetCount || 1;
    const retweetType = data.retweetType || 'both';
    
    console.log(`Retweet geçmişinde ${retweetHistory.length} kayıt var`);
    
    // Twitter/X sekmesi bul
    const tabs = await chrome.tabs.query({ url: ['https://twitter.com/*', 'https://x.com/*'] });
    console.log(`${tabs.length} adet Twitter/X sekmesi bulundu`);
    
    const profileUrl = `https://x.com/${data.targetUsername}`;
    let targetTab;
    
    if (tabs.length > 0) {
      targetTab = tabs[0];
      console.log(`Mevcut sekme kullanılıyor: ${targetTab.id}`);
      await ensureTabVisible(targetTab);
    } else {
      // Yeni sekme aç. active:true olmalı; X hidden sekmelerde timeline render etmiyor.
      console.log('Yeni Twitter sekmesi açılıyor...');
      targetTab = await chrome.tabs.create({ 
        url: profileUrl,
        active: true 
      });
      createdTabId = targetTab.id ?? null; // sadece kendi açtığımız sekmeyi kapat
      console.log(`Yeni sekme oluşturuldu: ${targetTab.id}`);
      await ensureTabVisible(targetTab);
    }
    
    // X Temmuz 2026 sonrası: Posts ve Reposts ayrı sekmede. Ayar tipine göre
    // gezilecek sekmeler belirlenir, tweet bütçesi sekmeler arası paylaşılır.
    const jobs = retweetType === 'original' ? ['posts']
      : retweetType === 'retweets' ? ['reposts']
      : ['posts', 'reposts'];
    console.log(`Gezilecek sekmeler: ${jobs.join(', ')} (tip: ${retweetType})`);
    const tabName = (k) => k === 'reposts' ? 'Reposts' : 'Posts';

    const merged = {
      retweetedIds: [], failedIds: [],
      checkedCount: 0, eligibleCount: 0,
      skippedAlready: 0, skippedReply: 0, skippedRepost: 0, skippedAd: 0,
      messages: []
    };

    for (const tabKey of jobs) {
      const remaining = tweetCount - merged.retweetedIds.length;
      if (remaining <= 0) break;
      const runHistory = retweetHistory.concat(merged.retweetedIds.map(id => ({ tweetId: id })));
      let r;
      try {
        r = await processProfileTab(targetTab, profileUrl, data.targetUsername, tabKey, runHistory, remaining, retweetType, skipAuthors);
      } catch (e) {
        console.warn(`${tabKey} sekme hatası:`, e.message);
        r = { success: false, message: `hata: ${e.message}`, retweetedIds: [], failedIds: [], stats: { checkedCount: 0, eligibleCount: 0, skippedAlready: 0, skippedReply: 0, skippedRepost: 0, skippedAuthor: 0, skippedAd: 0 } };
      }
      const st = r.stats || {};
      merged.checkedCount += st.checkedCount || 0;
      merged.eligibleCount += st.eligibleCount ?? (r.retweetedIds || []).length;
      merged.skippedAlready += st.skippedAlready || 0;
      merged.skippedReply += st.skippedReply || 0;
      merged.skippedRepost += st.skippedRepost || 0;
      merged.skippedAuthor += st.skippedAuthor || 0;
      merged.skippedAd += st.skippedAd || 0;
      merged.retweetedIds.push(...(r.retweetedIds || []));
      for (const f of (r.failedIds || [])) {
        merged.failedIds.push(typeof f === 'string'
          ? { tweetId: f, reason: `[${tabName(tabKey)}]` }
          : { tweetId: f.tweetId, reason: (`[${tabName(tabKey)}] ${f.reason || ''}`).trim() });
      }
      if (r.message) merged.messages.push(`[${tabName(tabKey)}] ${r.message}`);
    }

    const result = {
      success: merged.retweetedIds.length > 0,
      message: merged.messages.join(' | ') || 'Sekmelerden sonuç alınamadı',
      retweetedIds: merged.retweetedIds,
      failedIds: merged.failedIds,
      stats: {
        checkedCount: merged.checkedCount,
        eligibleCount: merged.eligibleCount,
        skippedAlready: merged.skippedAlready,
        skippedReply: merged.skippedReply,
        skippedRepost: merged.skippedRepost,
        skippedAuthor: merged.skippedAuthor,
        skippedAd: merged.skippedAd
      }
    };
    console.log('Birleşik sonuç:', result);
    const pageStats = result.stats || {};
    const baseStats = {
      username: data.targetUsername,
      trigger,
      mode: 'heavy',
      checkedCount: pageStats.checkedCount || 0,
      eligibleCount: pageStats.eligibleCount ?? (result.retweetedIds || []).length,
      retweetedIds: result.retweetedIds || [],
      failedIds: result.failedIds || [],
      skippedAlready: pageStats.skippedAlready || 0,
      skippedReply: pageStats.skippedReply || 0,
      skippedRepost: pageStats.skippedRepost || 0,
      skippedAuthor: pageStats.skippedAuthor || 0,
      skippedAd: pageStats.skippedAd || 0,
      durationMs: Date.now() - startMs
    };
    
    if (result.success && result.retweetedIds && result.retweetedIds.length > 0) {
      console.log(`${result.retweetedIds.length} tweet retweet edildi`);
      
      // Geçmişi taze okuyup birleştir: hafif mod/heavy aynı anda yazarsa
      // eski kopyanın yeni kayıtları ezmesini (race) engeller.
      await saveRetweetsToHistory(data.targetUsername, result.retweetedIds);
      
      console.log('Geçmiş kaydedildi');
      const entry = await recordRun({ ...baseStats, success: true, message: result.message });
      return { ...result, mode: 'heavy', ...baseStats, success: true, stats: entry };
    } else {
      console.log('Retweet edilecek yeni tweet bulunamadı');
      
      await chrome.storage.local.set({
        lastCheck: new Date().toISOString()
      });
      const entry = await recordRun({ ...baseStats, success: false, message: result.message });
      return { ...result, mode: 'heavy', ...baseStats, success: false, stats: entry };
    }
    
  } catch (error) {
    console.error('checkAndRetweet hatası:', error);
    console.error('Hata detayı:', error.stack);
    const entry = await recordRun({ success: false, message: error.message, mode: 'heavy', trigger, username: '', durationMs: Date.now() - startMs });
    return { success: false, message: error.message, stats: entry };
  } finally {
    if (createdTabId !== null) {
      let cleanupRecord;
      try {
        await chrome.tabs.remove(createdTabId);
        cleanupRecord = {
          tabId: createdTabId,
          success: true,
          timestamp: new Date().toISOString()
        };
        console.log(`Kontrol sekmesi kapatıldı: ${createdTabId}`);
      } catch (error) {
        const reason = String(error?.message || error).slice(0, 160);
        cleanupRecord = {
          tabId: createdTabId,
          success: false,
          error: reason,
          timestamp: new Date().toISOString()
        };
        console.warn(`Kontrol sekmesi kapatılamadı (${createdTabId}):`, reason);
      }
      try {
        await chrome.storage.local.set({ lastTabCleanup: cleanupRecord });
      } catch (error) {
        console.warn(`Sekme kapatma sonucu kaydedilemedi (${createdTabId}):`, error.message);
      }
    }
  }
}

// Sayfa içinde çalışacak fonksiyon
function findAndRetweetLatest(targetUsername, retweetHistory, tweetCount, retweetType = 'both', tabKey = 'posts', skipAuthors = []) {
  return new Promise((resolve) => {
    try {
      const norm = (u) => String(u || '').trim().replace(/@/g, '').toLowerCase();
      const targetLower = norm(targetUsername);
      const skipSet = new Set((Array.isArray(skipAuthors) ? skipAuthors : []).map(norm).filter(Boolean));
      const extractId = (url) => {
        if (!url) return null;
        const m = String(url).match(/\/status\/(\d+)/);
        return m ? m[1] : null;
      };
      // Önce doğru sayfada olup olmadığını kontrol et
      const currentUrl = window.location.href;

      if (!currentUrl.toLowerCase().includes(targetLower)) {
        // Kullanıcı profiline git
        window.location.href = `https://x.com/${targetUsername}`;
        setTimeout(() => {
          resolve({ success: false, message: 'Profil sayfasına yönlendiriliyor...' });
        }, 1000);
        return;
      }
      
      // Tweet'leri bul. X 2026 arayüzünde kartlar düz <article> ve data-testid
      // olmadan render ediliyor; eski seçicilere ek olarak düz <article> tara.
      // Reposts sekmesinde her kart bir dış (social context) + bir iç article
      // içeriyor; iç article'ı kullanıp ID ile tekilleştiriyoruz.
      let articles = [...document.querySelectorAll('article')]
        .filter(a => !a.querySelector('article'))
        .filter(a => a.querySelector('a[href*="/status/"]'));
      if (articles.length === 0) {
        articles = [...document.querySelectorAll('article[data-testid="tweet"], article[data-testid="cellInnerDiv"], article[role="article"], [data-testid="tweet"]')];
      }
      
      if (articles.length === 0) {
        resolve({ success: false, message: 'Tweet bulunamadı. Sayfa yükleniyor olabilir.', stats: { checkedCount: 0, eligibleCount: 0, skippedAlready: 0, skippedReply: 0, skippedRepost: 0, skippedAuthor: 0, skippedAd: 0 } });
        return;
      }
      
      console.log(`Toplam ${articles.length} tweet bulundu`);
      
      // X testid'leri dönem dönem değiştiriyor (retweet -> repost, sonra tamamen
      // kaldırıldı). Önce bilinen testid'ler, sonra aria-label ile buton tara.
      const findRetweetButton = (root) => {
        const sels = [
          '[data-testid="retweet"]',
          '[data-testid="repost"]',
          '[data-testid="retweetButton"]',
          '[data-testid="repostButton"]'
        ];
        for (const s of sels) {
          const el = root.querySelector(s);
          if (el) return el;
        }
        const btns = root.querySelectorAll('button[aria-label], div[role="button"][aria-label], [role="button"][aria-label]');
        for (const b of btns) {
          const l = (b.getAttribute('aria-label') || '').toLowerCase();
          if (l.includes('repost') || l.includes('retweet') ||
              l.includes('yeniden gönder') || l.includes('yeniden paylaş') ||
              l.includes('tekrar paylaş')) return b;
        }
        return null;
      };
      // "Yeniden gönderildi" / "Undo repost" -> bu hesap tarafından zaten repost edilmiş.
      const isRepostedLabel = (label) => {
        const l = String(label || '').toLowerCase();
        return l.includes('yeniden gönderildi') || l.includes('yeniden paylaşıldı') ||
               l.includes('geri al') || l.includes('undo') ||
               l.includes('reposted');
      };

      // Uygun tweetleri bul
      const eligibleTweets = [];
      const seenIds = new Set();
      let skippedAd = 0, skippedAlready = 0, skippedReply = 0, skippedRepost = 0, skippedAuthor = 0;
      
      for (const article of articles) {
        // Ana tweet linkini bul: zaman damgalı linki tercih et (quote içindeki
        // gömülü linki değil, tweetin kendi linkini almak için).
        const allLinks = article.querySelectorAll('a[href*="/status/"]');
        if (!allLinks || allLinks.length === 0) {
          console.log('Tweet linki bulunamadı, atlanıyor');
          continue;
        }
        let tweetLink = allLinks[0];
        for (const a of allLinks) {
          if (a.querySelector('time')) { tweetLink = a; break; }
        }

        const href = tweetLink.href;

        // Tweet ID'sini al (/photo/1, ?s=xx gibi ekleri regex ile temizle)
        const currentTweetId = extractId(href);
        if (!currentTweetId) {
          console.log('Tweet ID alınamadı, atlanıyor');
          continue;
        }
        // Aynı tweet (dış/iç wrapper veya quote) birden fazla kez taranmasın
        if (seenIds.has(currentTweetId)) continue;
        seenIds.add(currentTweetId);

        // Linkteki kullanıcı adı: repost'ta orijinal yazara işaret eder
        let usernameFromLink = '';
        try { usernameFromLink = norm(href.split('/')[3] || ''); } catch (e) { usernameFromLink = ''; }

        // Filtrelenen hesapların tweetleri hiçbir modda retweet edilmez
        if (skipSet.has(usernameFromLink)) {
          console.log(`Tweet ${currentTweetId} @${usernameFromLink} (filtreli hesap), atlanıyor`);
          skippedAuthor++;
          continue;
        }

        
        // Promoted/Reklam tweet kontrolü - sadece güvenilir göstergelere bak
        // NOT: 'Ad', 'finans', 'bahis' gibi genel kelimeler bilinçli olarak kontrol edilmiyor
        // (normal tweet'lerde geçebileceği için yanlış eleme yapıyordu)
        const promotedIndicator = article.querySelector('[data-testid="promotedIndicator"]');
        const promotedSvg = article.querySelector('svg[aria-label="Promoted"], svg[aria-label="Sponsored"], svg[aria-label="Sponsorlu"], svg[aria-label="Reklam"]');
        let hasPromotedLabel = false;
        // Sadece tek kelimelik "Ad" / "Promoted" / "Sponsored" etiketlerini ara, substring değil
        const spans = article.querySelectorAll('span');
        for (const span of spans) {
          const t = span.textContent.trim();
          if (t === 'Ad' || t === 'Promoted' || t === 'Sponsored' || t === 'Sponsorlu' || t === 'Reklam') {
            hasPromotedLabel = true;
            break;
          }
        }
        const isPromoted = promotedIndicator !== null || promotedSvg !== null || hasPromotedLabel;
        
        if (isPromoted) {
          console.log(`Tweet ${currentTweetId} bir reklam (promoted), atlanıyor`);
          skippedAd++;
          continue;
        }
        
        // Bu tweet daha önce retweet edilmiş mi kontrol et
        const alreadyRetweeted = (retweetHistory || []).some(item => String(item.tweetId) === currentTweetId);
        if (alreadyRetweeted) {
          console.log(`Tweet ${currentTweetId} zaten retweet edilmiş, atlanıyor`);
          skippedAlready++;
          continue;
        }

        // Geçmişte yoksa bile X'te repost butonu "Yeniden gönderildi" diyorsa atla
        const preButton = findRetweetButton(article);
        if (preButton && isRepostedLabel(preButton.getAttribute('aria-label'))) {
          console.log(`Tweet ${currentTweetId} X tarafında zaten repost edilmiş, atlanıyor`);
          skippedAlready++;
          continue;
        }

        // Reply mi kontrol et (Türkçe + İngilizce, büyük/küçük harf duyarsız)
        // article.textContent tüm kartı kapsar; olası varyasyonları geniş tuttuk.
        const articleTextLower = article.textContent.toLowerCase();
        const isReply = articleTextLower.includes('replying to') ||
                       articleTextLower.includes('yanıt olarak') ||
                       articleTextLower.includes('yanit olarak') ||
                       articleTextLower.includes('yanıtlanan') ||
                       articleTextLower.includes('kime yanıt');
        
        if (isReply) {
          console.log(`Tweet ${currentTweetId} bir reply, atlanıyor`);
          skippedReply++;
          continue;
        }

        // Orijinal tweet mi, yoksa hedef kullanıcının retweet'i mi?
        // Birincil sinyal: linkteki kullanıcı adı (en güvenilir).
        // Yedek sinyal: socialContext yazısı (DOM değişirse diye).
        const socialContextEl = article.querySelector('[data-testid="socialContext"]');
        const socialText = socialContextEl ? socialContextEl.textContent.toLowerCase() : '';
        const socialSaysRepost = socialText.includes('repost') ||
                               socialText.includes('reposted') ||
                               socialText.includes('retweet') ||
                               socialText.includes('yeniden gönder') ||
                               socialText.includes('tekrar paylaştı') ||
                               socialText.includes('yeniden yayın');
        const linkSaysRepost = Boolean(usernameFromLink) && usernameFromLink !== targetLower;
        // socialContext yoksa linke güven; varsa ikisinden biri yetiyor.
        // Hiç sinyal yoksa (boş kart) orijinal kabul et - yanlış elemeyi önler.
        const isRepostByUser = linkSaysRepost || socialSaysRepost;

        if (retweetType === 'original' && isRepostByUser) {
          console.log(`Tweet ${currentTweetId} hedef kullanıcının retweet'i, atlanıyor (sadece orijinal modu)`);
          skippedRepost++;
          continue;
        }

        if (retweetType === 'retweets' && !isRepostByUser) {
          console.log(`Tweet ${currentTweetId} orijinal tweet, atlanıyor (sadece retweet modu)`);
          skippedRepost++;
          continue;
        }
        
        // Reply değilse ve hedef kullanıcının tweeti ise ekle
        eligibleTweets.push({
          element: article,
          tweetId: currentTweetId
        });
        console.log(`Uygun tweet bulundu: ${currentTweetId}`);
        
        // Yeterli tweet bulunduysa dur
        if (eligibleTweets.length >= tweetCount) {
          break;
        }
      }
      
      console.log(`Toplam ${eligibleTweets.length} uygun tweet bulundu`);
      
      if (eligibleTweets.length === 0) {
        const tabNote = tabKey === 'reposts' ? 'Reposts sekmesinde ' : 'Posts sekmesinde ';
        const skipParts = [`kayıt ${skippedAlready}`, `reply ${skippedReply}`, `repost ${skippedRepost}`, `reklam ${skippedAd}`];
        if (skippedAuthor) skipParts.push(`filtreli hesap ${skippedAuthor}`);
        resolve({
          success: false,
          message: `@${targetUsername} için retweet edilebilir tweet bulunamadı. ${tabNote}${articles.length} tweet kontrol edildi (atlanan: ${skipParts.join(', ')}).`,
          stats: { checkedCount: articles.length, eligibleCount: 0, skippedAlready, skippedReply, skippedRepost, skippedAuthor, skippedAd }
        });
        return;
      }
      
      // Tweetleri sırayla retweet et (kısmi başarı raporlanır)
      let retweetedCount = 0;
      const retweetedIds = [];
      const failedIds = [];

      function retweetNext(index) {
        if (index >= eligibleTweets.length) {
          // Tüm tweetler işlendi
          const failNote = failedIds.length
            ? ` (${failedIds.length} başarısız: ${failedIds.map(f => f.tweetId).join(', ')})`
            : '';
          const ok = retweetedIds.length > 0;
          resolve({
            success: ok,
            message: ok
              ? `${retweetedCount} tweet başarıyla retweet edildi!${failNote}`
              : `Hiç retweet gönderilemedi.${failNote}`,
            retweetedIds: retweetedIds,
            failedIds: failedIds,
            stats: { checkedCount: articles.length, eligibleCount: eligibleTweets.length, skippedAlready, skippedReply, skippedRepost, skippedAuthor, skippedAd }
          });
          return;
        }

        const tweet = eligibleTweets[index];
        // Zaten retweetlenmiş mi? (yeşil buton = aria-pressed true / label'da Undo)
        const retweetButton = findRetweetButton(tweet.element);

        if (!retweetButton) {
          // Teşhis için karttaki testid'leri sebebe ekle (popup'ta görünsün)
          let tidNote = 'kartta testid yok';
          try {
            const tids = [];
            tweet.element.querySelectorAll('[data-testid]').forEach(el => {
              const t = el.getAttribute('data-testid');
              if (t && !tids.includes(t)) tids.push(t);
            });
            if (tids.length) tidNote = 'kart: ' + tids.slice(0, 12).join(',');
          } catch (e) {}
          console.log(`Tweet ${tweet.tweetId} için retweet butonu bulunamadı (${tidNote})`);
          failedIds.push({ tweetId: tweet.tweetId, reason: 'buton yok [' + tidNote + ']' });
          // Bu tweet için retweet butonu bulunamadı, bir sonrakine geç
          setTimeout(() => retweetNext(index + 1), 500);
          return;
        }

        // İnsan benzeri gecikme ile retweet et
        setTimeout(() => {
          // Tıklamadan önce "zaten repost" sinyalini yakala
          const pressed = retweetButton.getAttribute('aria-pressed') === 'true';
          const btnLabel = retweetButton.getAttribute('aria-label') || '';
          if (pressed || isRepostedLabel(btnLabel)) {
            console.log(`Tweet ${tweet.tweetId} zaten retweetlenmiş görünüyor, atlanıyor`);
            failedIds.push({ tweetId: tweet.tweetId, reason: 'X tarafında zaten retweetli' });
            setTimeout(() => retweetNext(index + 1), 500);
            return;
          }
          retweetButton.click();
          console.log(`Retweet butonu tıklandı: ${tweet.tweetId}`);

          // Onay menüsünü bekle ve "Yeniden Paylaş" öğesine tıkla.
          // Menü artık [role="menu"] / [role="menuitem"] olarak render ediliyor;
          // eski data-testid'ler yedek olarak korunuyor.
          let attempts = 0;
          const pickConfirm = () => {
            attempts++;
            const legacyConfirm = document.querySelector('[data-testid="retweetConfirm"]')
              || document.querySelector('[data-testid="repostConfirm"]')
              || document.querySelector('[data-testid="retweetConfirmButton"]');
            if (legacyConfirm) {
              legacyConfirm.click();
              return true;
            }
            const undoLegacy = document.querySelector('[data-testid="unretweetConfirm"]')
              || document.querySelector('[data-testid="unrepostConfirm"]');
            const menus = [...document.querySelectorAll('[role="menu"]')]
              .filter(m => m.getClientRects().length > 0);
            let actionItem = null;
            let undoItem = null;
            for (const menu of menus) {
              for (const it of menu.querySelectorAll('[role="menuitem"]')) {
                const t = (it.innerText || it.textContent || '').trim().toLowerCase();
                if (!t) continue;
                if (/geri al|undo|repostu kaldır|yeniden göndermeyi geri al/.test(t)) undoItem = it;
                else if (/yeniden paylaş|yeniden gönder|repost|retweet/.test(t)) actionItem = it;
              }
            }
            if (actionItem && !undoItem) {
              actionItem.click();
              return true;
            }
            if (undoItem || undoLegacy) return false;
            return null; // henüz menü yok, tekrar dene
          };

          const waitMenu = () => {
            const res = pickConfirm();
            if (res === true) {
              retweetedCount++;
              retweetedIds.push(tweet.tweetId);
              console.log(`Tweet retweet edildi: ${tweet.tweetId}`);
              setTimeout(() => retweetNext(index + 1), 1500 + Math.random() * 1000);
              return;
            }
            if (res === false) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27 }));
              const reason = 'X tarafında zaten retweetli (Undo menüsü)';
              console.log(`Tweet ${tweet.tweetId} atlanıyor: ${reason}`);
              failedIds.push({ tweetId: tweet.tweetId, reason });
              setTimeout(() => retweetNext(index + 1), 500);
              return;
            }
            if (attempts >= 12) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27 }));
              const reason = 'onay menüsü açılmadı (rate-limit/oturum olabilir)';
              console.log(`Retweet onayı bulunamadı: ${tweet.tweetId} - ${reason}`);
              failedIds.push({ tweetId: tweet.tweetId, reason });
              setTimeout(() => retweetNext(index + 1), 500);
              return;
            }
            setTimeout(waitMenu, 250);
          };
          setTimeout(waitMenu, 400 + Math.random() * 300);

        }, 300 + Math.random() * 700);
      }
      
      // İlk tweet'ten başla
      retweetNext(0);
      
    } catch (error) {
      console.error('Hata oluştu:', error);
      resolve({ success: false, message: 'Hata: ' + error.message });
    }
  });
}

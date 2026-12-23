// content.js (Chrome/Chromium)
//
// Работает в контексте открытой вкладки vk.ru/vk.com. Читает текущий
// трек прямо из плеера страницы (общий для всех разделов VK) и
// передаёт его background.js через runtime.sendMessage — сам fetch
// выполняется уже в background.js, в контексте расширения, чтобы не
// упираться в Content-Security-Policy самой страницы VK (она
// запрещает fetch со страницы на 127.0.0.1).
//
// Разметка VK больше не содержит data-testid, а CSS-классы хешированы
// и меняются при каждой сборке, поэтому опираемся на устойчивые вещи:
// aria-label, alt и вид ссылок (/audio..., /artist/...).
//
// Источники данных, по убыванию полноты:
//   1. раскрытый плеер: название, исполнители, ссылка на трек, обложка;
//   2. свёрнутая полоска в шапке "Исполнитель — Название" (без обложки
//      и ссылки);
//   3. navigator.mediaSession — только как запасной источник обложки,
//      если плеер свёрнут.
//
// Отправляем данные каждый опрос (раз в 5 сек), даже если трек не
// изменился — это чисто локальный запрос на 127.0.0.1. Дедупликация
// перед реальной отправкой в Discord происходит на стороне Python.

(function () {
  "use strict";

  const POLL_INTERVAL_MS = 5000;

  const PROGRESS_SELECTOR = '[role="slider"][aria-label^="Прогресс воспроизведения"]';
  const TRACK_LINK_SELECTOR = 'a[href^="/audio"]';
  const ARTIST_LINK_SELECTOR = 'a[href^="/artist/"]';
  const COVER_SELECTOR = 'img[alt="Обложка аудиозаписи"]';
  const BAR_SELECTOR = '[aria-label="Аудиоплеер"]';
  const BAR_SEPARATOR_RE = /\s[—–]\s/;

  // Discord отклоняет large_image длиннее 300 символов. VK иногда
  // кладёт в один URL сразу несколько вариантов размера через запятую
  // (например "_280x1280,1440x1440,1500x1500"), из-за чего ссылка
  // вылезает за лимит — обрезаем до одного варианта размера вместо
  // того чтобы совсем отказываться от обложки.
  const MAX_IMAGE_URL_LENGTH = 300;
  const MULTI_SIZE_RE = /(_\d+x\d+)(?:,\d+x\d+)+/;

  let pendingKey = null; // не даём двум запросам на один и тот же трек лететь одновременно

  function shortenCoverUrl(url) {
    if (url.length <= MAX_IMAGE_URL_LENGTH) return url;
    return url.replace(MULTI_SIZE_RE, "$1");
  }

  // Блок раскрытого плеера: поднимаемся от слайдера прогресса до
  // ближайшего предка, в котором уже есть ссылка на трек.
  function findPlayerBlock() {
    let node = document.querySelector(PROGRESS_SELECTOR);
    for (let i = 0; node && i < 15; i++, node = node.parentElement) {
      if (node.querySelector(TRACK_LINK_SELECTOR)) return node;
    }
    return null;
  }

  // Свёрнутая полоска в шапке: "Исполнитель — Название".
  function readBar() {
    const bar = document.querySelector(BAR_SELECTOR);
    if (!bar) return null;
    const text = bar.textContent.replace(/\s+/g, " ").trim();
    const match = BAR_SEPARATOR_RE.exec(text);
    if (!match) return null;
    const artist = text.slice(0, match.index).trim();
    const title = text.slice(match.index + match[0].length).trim();
    if (!artist || !title) return null;
    return { artist, title };
  }

  // Обложка из Media Session: используется только когда раскрытого
  // плеера нет, и только если название совпадает с тем, что в шапке.
  function readMediaSessionCover(title) {
    try {
      const meta = navigator.mediaSession && navigator.mediaSession.metadata;
      if (!meta || (meta.title || "").trim() !== title) return null;
      let best = null;
      let bestArea = -1;
      for (const art of Array.from(meta.artwork || [])) {
        if (!art.src) continue;
        const size = /(\d+)x(\d+)/.exec(art.sizes || "");
        const area = size ? Number(size[1]) * Number(size[2]) : 0;
        if (area > bestArea) {
          best = art.src;
          bestArea = area;
        }
      }
      return best;
    } catch (e) {
      return null;
    }
  }

  function extractTrack() {
    let title = null;
    let artist = null;
    let trackUrl = null;
    let coverSrc = null;

    const block = findPlayerBlock();
    if (block) {
      const titleEl = block.querySelector(TRACK_LINK_SELECTOR);
      title = titleEl.textContent.trim();
      // .href у <a> уже возвращает готовую абсолютную ссылку на трек.
      trackUrl = titleEl.href || null;

      const names = [];
      for (const el of block.querySelectorAll(ARTIST_LINK_SELECTOR)) {
        const name = el.textContent.trim();
        if (name && !names.includes(name)) names.push(name);
      }
      artist = names.join(", ");

      const coverEl = block.querySelector(COVER_SELECTOR);
      coverSrc = coverEl && coverEl.src ? coverEl.src : null;
    }

    if (!title || !artist) {
      const bar = readBar();
      if (bar && (!title || bar.title === title)) {
        title = bar.title;
        artist = artist || bar.artist;
      }
    }

    if (!title || !artist) return null;

    if (!coverSrc) coverSrc = readMediaSessionCover(title);

    let cover = null;
    let coverStatus = "missing";
    let coverLength = 0;

    if (coverSrc) {
      const shortened = shortenCoverUrl(coverSrc);
      coverLength = shortened.length;
      if (coverLength > MAX_IMAGE_URL_LENGTH) {
        coverStatus = "too_long";
      } else {
        cover = shortened;
        coverStatus = "ok";
      }
    }

    return { title, artist, cover, coverStatus, coverLength, trackUrl };
  }

  function send(track) {
    const key = track.artist + "_" + track.title;
    if (key === pendingKey) return; // на этот же трек уже есть незавершённая попытка

    pendingKey = key;
    chrome.runtime
      .sendMessage({ type: "vkrpc-track", track })
      .catch(() => {
        // локальный сервер сейчас не запущен — не страшно, повторим
        // на следующем опросе через 5 секунд
      })
      .finally(() => {
        if (pendingKey === key) pendingKey = null;
      });
  }

  setInterval(() => {
    const track = extractTrack();
    if (track) send(track);
  }, POLL_INTERVAL_MS);
})();

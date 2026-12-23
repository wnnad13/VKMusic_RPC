"""
cover_url.py

Discord отклоняет ссылки на картинки длиннее примерно 256 символов
(ошибка "Unknown error"), а VK отдаёт часть обложек, например в
«ВК Миксе», ссылками на 300+ символов. Укоротить такую ссылку нельзя:
её параметры подписаны, и без них картинка не открывается. Поэтому
длинные ссылки заменяются короткими с перенаправлением.

Стороннему сервису передаётся только адрес самой обложки.
"""

import urllib.parse
import urllib.request

from logger import log

MAX_URL_LENGTH = 250
TIMEOUT_SECONDS = 4

SERVICES = (
    "https://is.gd/create.php?format=simple&url=",
    "https://clck.ru/--?url=",
)

_cache = {}  # длинная ссылка -> короткая, чтобы не запрашивать повторно


def fit_cover_url(url):
    """Возвращает ссылку, которую примет Discord, или None, если
    сократить длинную не удалось."""
    if len(url) <= MAX_URL_LENGTH:
        return url
    if url in _cache:
        return _cache[url]

    errors = []
    for api in SERVICES:
        try:
            request = urllib.request.Request(
                api + urllib.parse.quote(url, safe=""),
                headers={"User-Agent": "Mozilla/5.0"},
            )
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                short = response.read(1000).decode("utf-8", "replace").strip()
            if short.startswith("https://") and len(short) <= MAX_URL_LENGTH:
                _cache[url] = short
                return short
            errors.append(f"неожиданный ответ: {short[:80]}")
        except Exception as exc:
            errors.append(str(exc))
    log(f"Не удалось сократить ссылку на обложку: {'; '.join(errors)}")
    return None

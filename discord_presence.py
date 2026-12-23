"""
discord_presence.py

Тонкая обёртка над pypresence.Presence, чтобы main.py не занимался
деталями подключения к Discord и переподключением при обрыве связи
(например, если Discord перезапустили или закрыли во время работы
скрипта). Любая ошибка при отправке обновления (в том числе от самого
Discord — например, если он отклонил картинку) поднимается как
PresenceUpdateError, а не как случайное исключение pypresence, чтобы
main.py мог поймать её одним понятным типом и не падать целиком.
"""

import time

from pypresence import Presence
from pypresence.exceptions import ServerError


class PresenceUpdateError(Exception):
    """Не удалось отправить обновление в Discord даже после
    переподключения. Не критично — можно пропустить этот цикл."""


class DiscordPresence:
    def __init__(self, client_id):
        self.client_id = client_id
        self.rpc = None

    @staticmethod
    def _dispose(rpc):
        """Закрывает соединение и его event loop. Незакрытое соединение
        продолжает жить в Discord со своим последним треком, и вместо
        текущей песни может показываться старая."""
        if rpc is None:
            return
        try:
            rpc.close()
            return
        except Exception:
            pass  # соединение уже мертво — освобождаем то, что осталось
        for release in (
            lambda: rpc.loop.close(),
            lambda: rpc.sock_writer._call_connection_lost(None),
        ):
            try:
                release()
            except Exception:
                pass

    def connect(self, retries=5, delay=3):
        """Подключается к локальному клиенту Discord, повторяя попытку,
        если Discord ещё не запущен или пайп не готов."""
        # Старое соединение закрываем до создания нового: pypresence
        # переиспользует общий event loop, пока тот не закрыт.
        old, self.rpc = self.rpc, None
        self._dispose(old)

        last_exc = None
        for attempt in range(1, retries + 1):
            rpc = None
            try:
                rpc = Presence(client_id=self.client_id)
                rpc.connect()
            except Exception as exc:
                last_exc = exc
                self._dispose(rpc)
                time.sleep(delay)
            else:
                self.rpc = rpc
                return
        raise ConnectionError(
            f"Не удалось подключиться к Discord после {retries} попыток: {last_exc}"
        )

    def wait_connect(self, should_stop=lambda: False, interval=5, on_first_fail=None):
        """Ждёт запуска Discord сколько потребуется (он может быть запущен
        вручную сильно позже старта скрипта). Возвращает True при успешном
        подключении и False, если ожидание прервано через should_stop().
        on_first_fail(exc) вызывается один раз при первой неудаче."""
        first_fail = True
        while not should_stop():
            try:
                self.connect(retries=1, delay=0)
                return True
            except ConnectionError as exc:
                if first_fail:
                    first_fail = False
                    if on_first_fail:
                        on_first_fail(exc)
            for _ in range(int(interval * 2)):
                if should_stop():
                    return False
                time.sleep(0.5)
        return False

    def update(self, **kwargs):
        first_exc = "нет соединения"
        if self.rpc is not None:
            try:
                self.rpc.update(**kwargs)
                return
            except ServerError as exc:
                # Discord ответил отказом: связь исправна, ему не
                # понравились данные. Переподключение тут не поможет.
                raise PresenceUpdateError(f"Discord отклонил обновление: {exc}") from exc
            except Exception as exc:
                first_exc = exc

        # Возможно, Discord закрылся/перезапустился — пробуем
        # переподключиться и повторить обновление. Ретраи здесь
        # короче, чем при первом запуске (connect() по умолчанию):
        # это может вызываться часто в фоновом цикле, и незачем
        # блокировать его на 15 секунд при каждой проверке.
        try:
            self.connect(retries=2, delay=1)
            self.rpc.update(**kwargs)
        except Exception as second_exc:
            raise PresenceUpdateError(
                f"Не удалось отправить обновление: {second_exc} "
                f"(первая попытка: {first_exc})"
            ) from second_exc
